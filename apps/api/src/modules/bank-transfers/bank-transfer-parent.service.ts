import { createHash, randomUUID } from "node:crypto";

import { Injectable, Logger, Optional } from "@nestjs/common";

import { Prisma, type PrismaClient, withTenant } from "@school-kit/db";
import {
  BANK_TRANSFER_LIMITS,
  ConflictError,
  GoneError,
  NotFoundError,
  ValidationError,
  type ParentBankTransferAvailabilityDto,
  type ParentBankTransferCheckoutDto,
  type ParentBankTransferClaimDto,
  type ParentBankTransferTargetDto,
  type SubmitBankTransferClaimInput,
} from "@school-kit/types";

import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context.js";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { sniffPrivateFile } from "../../common/storage/private-file.js";
import { StorageService } from "../../common/storage/storage.service.js";
import { EventNotifierService } from "../notifications/event-notifier.service.js";
import { allocateSchedule, targetedPayments } from "../payments/installment-progress.js";
import { assertAvailable, evaluateAvailability, SCHOOL_TRANSFER_SELECT } from "./bank-transfer-availability.js";
import {
  destinationFingerprint,
  newReferenceCode,
  submissionHash,
} from "./bank-transfer-destination.js";
import { canResubmitClaim, toParentClaimDto, type ClaimRow } from "./bank-transfer-mappers.js";

const AUDIT_CHECKOUT = "bank-transfer.checkout.create";
const AUDIT_SUBMIT = "bank-transfer.claim.submit";
const KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;

interface RequestContext {
  ipAddress: string | null;
}
export interface ProofUpload {
  buffer: Buffer;
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

// The parent's side of Direct Bank Transfer. Everything here is a STATEMENT, not
// a posting: no method in this file touches an invoice, a payment or a balance.
// Money only moves in BankTransferStaffService.approve, after a finance officer
// has checked the school's own bank statement.
@Injectable()
export class BankTransferParentService {
  private readonly logger = new Logger(BankTransferParentService.name);

  constructor(
    private readonly features: FeatureSwitchesService,
    private readonly storage: StorageService,
    @Optional() private readonly events?: EventNotifierService,
  ) {}

  // ─── Availability ─────────────────────────────────────────────────────────

  async availability(
    ctx: GuardianAuthContext,
    studentId: string,
    invoiceId: string,
  ): Promise<ParentBankTransferAvailabilityDto> {
    return withTenant(ctx.schoolId, async (db) => {
      await this.assertLinked(db, ctx.guardianId, studentId);
      const invoice = await this.loadInvoice(db, ctx.schoolId, studentId, invoiceId);
      const school = await db.school.findUniqueOrThrow({ where: { id: ctx.schoolId }, select: SCHOOL_TRANSFER_SELECT });
      const a = evaluateAvailability(this.features, school);
      const claims = await this.claimsFor(db, ctx.schoolId, invoiceId);
      if (a.reason || !a.destination) {
        return { available: false, unavailableReason: a.reason, invoiceId, targets: [], openCheckout: null, claims };
      }
      const targets = await this.targets(db, ctx.schoolId, invoice);
      const open = await db.bankTransferCheckout.findFirst({
        where: { schoolId: ctx.schoolId, invoiceId, guardianId: ctx.guardianId, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" },
      });
      const openCheckout = open
        ? this.toCheckoutDto(open, destinationFingerprint(a.destination), this.payableFor(targets, open.installmentId))
        : null;
      return { available: true, unavailableReason: null, invoiceId, targets, openCheckout, claims };
    });
  }

  // ─── Checkout ─────────────────────────────────────────────────────────────

  async createCheckout(
    ctx: GuardianAuthContext,
    studentId: string,
    invoiceId: string,
    installmentId: string | null,
    reqCtx: RequestContext,
  ): Promise<ParentBankTransferCheckoutDto> {
    return withTenant(ctx.schoolId, async (db) => {
      await this.assertLinked(db, ctx.guardianId, studentId);
      const invoice = await this.loadInvoice(db, ctx.schoolId, studentId, invoiceId);
      const school = await db.school.findUniqueOrThrow({ where: { id: ctx.schoolId }, select: SCHOOL_TRANSFER_SELECT });
      const destination = assertAvailable(evaluateAvailability(this.features, school));
      const fingerprint = destinationFingerprint(destination);

      if (invoice.status === "CANCELLED" || invoice.status === "REFUNDED") {
        throw new ConflictError("INVOICE_NOT_PAYABLE", `Invoice cannot accept payments in status ${invoice.status}.`);
      }
      const targets = await this.targets(db, ctx.schoolId, invoice);
      const target = targets.find((t) => t.installmentId === installmentId);
      if (!target) throw new NotFoundError("Instalment not found.");
      if (target.payableKobo <= 0) throw new ConflictError("INVOICE_ALREADY_PAID", "Nothing is outstanding on this invoice.");

      // The same open checkout is returned until it expires or the school's
      // bank details change — a double-tap or a reload never mints a second
      // reference the parent might quote.
      const existing = await db.bankTransferCheckout.findFirst({
        where: {
          schoolId: ctx.schoolId,
          invoiceId,
          guardianId: ctx.guardianId,
          installmentId,
          destinationFingerprint: fingerprint,
          // A checkout quoted for a different amount, or one that already led
          // to a confirmed payment, is history: the parent gets a fresh one.
          expectedKobo: target.payableKobo,
          expiresAt: { gt: new Date() },
          claims: { none: { status: "APPROVED" } },
        },
        orderBy: { createdAt: "desc" },
      });
      if (existing) return this.toCheckoutDto(existing, fingerprint, target.payableKobo);

      let referenceCode = newReferenceCode();
      while (await db.bankTransferCheckout.findUnique({ where: { schoolId_referenceCode: { schoolId: ctx.schoolId, referenceCode } } })) {
        referenceCode = newReferenceCode();
      }
      const created = await db.bankTransferCheckout.create({
        data: {
          schoolId: ctx.schoolId,
          invoiceId,
          installmentId,
          studentId,
          guardianId: ctx.guardianId,
          expectedKobo: target.payableKobo,
          referenceCode,
          bankName: destination.bankName,
          accountName: destination.accountName,
          accountNumber: destination.accountNumber,
          destinationFingerprint: fingerprint,
          expiresAt: new Date(Date.now() + BANK_TRANSFER_LIMITS.checkoutValidityHours * 3_600_000),
        },
      });
      await db.auditLog.create({
        data: {
          schoolId: ctx.schoolId,
          userId: ctx.guardianId,
          action: AUDIT_CHECKOUT,
          entityType: "bank_transfer_checkout",
          entityId: created.id,
          ipAddress: reqCtx.ipAddress,
          metadata: { invoiceId, installmentId, expectedKobo: target.payableKobo },
        },
      });
      return this.toCheckoutDto(created, fingerprint, target.payableKobo);
    });
  }

  // ─── Claims ───────────────────────────────────────────────────────────────

  async submitClaim(
    ctx: GuardianAuthContext,
    checkoutId: string,
    input: SubmitBankTransferClaimInput,
    proof: ProofUpload | undefined,
    idempotencyKey: string | undefined,
    reqCtx: RequestContext,
  ): Promise<{ claim: ParentBankTransferClaimDto; replayed: boolean }> {
    return this.submit(ctx, { checkoutId, resubmissionOf: null }, input, proof, idempotencyKey, reqCtx);
  }

  async resubmit(
    ctx: GuardianAuthContext,
    claimId: string,
    input: SubmitBankTransferClaimInput,
    proof: ProofUpload | undefined,
    idempotencyKey: string | undefined,
    reqCtx: RequestContext,
  ): Promise<{ claim: ParentBankTransferClaimDto; replayed: boolean }> {
    const previous = await withTenant(ctx.schoolId, async (db) => {
      const row = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
      if (!row) throw new NotFoundError("Claim not found.");
      await this.assertLinked(db, ctx.guardianId, row.studentId);
      return row;
    });
    return this.submit(ctx, { checkoutId: previous.checkoutId, resubmissionOf: previous.id }, input, proof, idempotencyKey, reqCtx);
  }

  async getClaim(ctx: GuardianAuthContext, claimId: string): Promise<ParentBankTransferClaimDto> {
    return withTenant(ctx.schoolId, async (db) => {
      const row = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
      if (!row) throw new NotFoundError("Claim not found.");
      await this.assertLinked(db, ctx.guardianId, row.studentId);
      return (await this.toDtos(db, ctx.schoolId, [row as ClaimRow]))[0]!;
    });
  }

  // ─── internals ────────────────────────────────────────────────────────────

  private async submit(
    ctx: GuardianAuthContext,
    target: { checkoutId: string; resubmissionOf: string | null },
    input: SubmitBankTransferClaimInput,
    proof: ProofUpload | undefined,
    idempotencyKey: string | undefined,
    reqCtx: RequestContext,
  ): Promise<{ claim: ParentBankTransferClaimDto; replayed: boolean }> {
    if (!idempotencyKey || !KEY_RE.test(idempotencyKey)) {
      throw new ValidationError("IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header (1-100 letters, digits, - or _).");
    }
    const transferredAt = new Date(input.transferredAt);
    const now = Date.now();
    if (
      transferredAt.getTime() > now + BANK_TRANSFER_LIMITS.transferredAtMaxFutureMinutes * 60_000 ||
      transferredAt.getTime() < now - BANK_TRANSFER_LIMITS.transferredAtMaxAgeDays * 86_400_000
    ) {
      throw new ValidationError("INVALID_TRANSFER_DATE", "The transfer time must be within the last 90 days and not in the future.");
    }

    // The file is judged by its bytes. The browser's type and the file's name
    // are the uploader's claim and are never consulted. WebP is a valid private
    // file elsewhere in SchoolKit but not an accepted proof here.
    let sniffed: { ext: "jpg" | "png" | "pdf"; mime: string } | null = null;
    let proofSha: string | null = null;
    if (proof) {
      if (proof.buffer.length === 0) throw new ValidationError("INVALID_PROOF_FILE", "The proof file is empty.");
      if (proof.buffer.length > BANK_TRANSFER_LIMITS.proofMaxBytes) {
        throw new ValidationError("FILE_TOO_LARGE", "The proof file is larger than 5 MB.");
      }
      const kind = sniffPrivateFile(proof.buffer);
      if (!kind || kind.ext === "webp") {
        throw new ValidationError("INVALID_PROOF_FILE", "Upload a PNG or JPEG image, or a PDF.");
      }
      sniffed = { ext: kind.ext, mime: kind.mime };
      proofSha = createHash("sha256").update(proof.buffer).digest("hex");
    }
    const bankReference = input.bankReference?.trim() || null;
    const hash = submissionHash({
      checkoutId: target.checkoutId,
      amountKobo: input.amountKobo,
      payerName: input.payerName,
      transferredAt: input.transferredAt,
      bankReference,
      proofSha256: proofSha,
      resubmissionOf: target.resubmissionOf,
    });

    // Cheap early answer for an ordinary retry, before any file is written.
    const early = await this.findByKey(ctx, idempotencyKey);
    if (early) return this.replayed(ctx, early, hash);

    const claimId = randomUUID();
    let stored = false;
    try {
      if (proof && sniffed) {
        await this.storage.put(ctx.schoolId, { kind: "bank-transfer-proof", claimId, ext: sniffed.ext }, proof.buffer, sniffed.mime);
        stored = true;
      }
      const row = await withTenant(ctx.schoolId, async (db) => {
        const checkout = await db.bankTransferCheckout.findUnique({ where: { id: target.checkoutId } });
        if (!checkout) throw new NotFoundError("Checkout not found.");
        await this.assertLinked(db, ctx.guardianId, checkout.studentId);
        if (!target.resubmissionOf && checkout.guardianId !== ctx.guardianId) throw new NotFoundError("Checkout not found.");

        const school = await db.school.findUniqueOrThrow({ where: { id: ctx.schoolId }, select: SCHOOL_TRANSFER_SELECT });
        assertAvailable(evaluateAvailability(this.features, school));

        let chain = 0;
        if (target.resubmissionOf) {
          const previous = await db.bankTransferClaim.findUnique({ where: { id: target.resubmissionOf } });
          if (!previous || previous.checkoutId !== checkout.id) throw new NotFoundError("Claim not found.");
          const length = await this.chainLength(db, previous as ClaimRow);
          const resubmitted = (await db.bankTransferClaim.count({ where: { resubmissionOf: previous.id } })) > 0;
          if (!canResubmitClaim(previous, length, resubmitted)) {
            throw new ConflictError("BANK_TRANSFER_NOT_RESUBMITTABLE", "This claim cannot be resubmitted.");
          }
          chain = length;
        } else if (checkout.expiresAt.getTime() <= Date.now()) {
          // An expired checkout cannot take NEW claims; the parent starts a
          // fresh one (a fresh destination snapshot and reference).
          throw new GoneError("BANK_TRANSFER_CHECKOUT_EXPIRED", "This payment request has expired. Start a new one.");
        }
        const pending = await db.bankTransferClaim.findFirst({
          where: { checkoutId: checkout.id, status: "PENDING" },
          select: { id: true },
        });
        if (pending) {
          throw new ConflictError("BANK_TRANSFER_CLAIM_ALREADY_PENDING", "A claim for this payment is already waiting for the school to check it.");
        }

        const created = await db.bankTransferClaim.create({
          data: {
            id: claimId,
            schoolId: ctx.schoolId,
            checkoutId: checkout.id,
            invoiceId: checkout.invoiceId,
            installmentId: checkout.installmentId,
            studentId: checkout.studentId,
            guardianId: ctx.guardianId,
            status: "PENDING",
            claimedKobo: input.amountKobo,
            payerName: input.payerName,
            transferredAt,
            bankReference,
            proofExt: sniffed?.ext ?? null,
            proofMime: sniffed?.mime ?? null,
            proofBytes: proof?.buffer.length ?? null,
            submissionKey: idempotencyKey,
            submissionHash: hash,
            resubmissionOf: target.resubmissionOf,
          },
        });
        await db.auditLog.create({
          data: {
            schoolId: ctx.schoolId,
            userId: ctx.guardianId,
            action: AUDIT_SUBMIT,
            entityType: "bank_transfer_claim",
            entityId: created.id,
            ipAddress: reqCtx.ipAddress,
            // Never the proof, the payer's name or the reference text.
            metadata: {
              invoiceId: created.invoiceId,
              installmentId: created.installmentId,
              claimedKobo: created.claimedKobo,
              hasProof: stored,
              resubmissionOf: target.resubmissionOf,
              resubmissionNumber: target.resubmissionOf ? chain : 0,
            },
          },
        });
        return created as ClaimRow;
      });
      void this.events?.bankTransferSubmitted({ schoolId: ctx.schoolId, claimId: row.id });
      const dto = await withTenant(ctx.schoolId, async (db) => (await this.toDtos(db, ctx.schoolId, [row]))[0]!);
      return { claim: dto, replayed: false };
    } catch (e) {
      if (stored && proof && sniffed) {
        await this.storage
          .delete(ctx.schoolId, { kind: "bank-transfer-proof", claimId, ext: sniffed.ext })
          .catch(() => undefined);
      }
      if (isUniqueViolation(e)) {
        // Lost a race: either the same key (a concurrent retry) or the
        // one-pending-per-checkout index. Re-read by key to decide which.
        const winner = await this.findByKey(ctx, idempotencyKey);
        if (winner) return this.replayed(ctx, winner, hash);
        throw new ConflictError("BANK_TRANSFER_CLAIM_ALREADY_PENDING", "A claim for this payment is already waiting for the school to check it.");
      }
      throw e;
    }
  }

  private async findByKey(ctx: GuardianAuthContext, key: string): Promise<ClaimRow | null> {
    return withTenant(ctx.schoolId, (db) =>
      db.bankTransferClaim.findUnique({
        where: { schoolId_guardianId_submissionKey: { schoolId: ctx.schoolId, guardianId: ctx.guardianId, submissionKey: key } },
      }) as Promise<ClaimRow | null>,
    );
  }

  private async replayed(
    ctx: GuardianAuthContext,
    row: ClaimRow & { submissionHash?: string },
    hash: string,
  ): Promise<{ claim: ParentBankTransferClaimDto; replayed: boolean }> {
    const stored = await withTenant(ctx.schoolId, (db) =>
      db.bankTransferClaim.findUniqueOrThrow({ where: { id: row.id }, select: { submissionHash: true } }),
    );
    if (stored.submissionHash !== hash) {
      throw new ConflictError(
        "BANK_TRANSFER_DUPLICATE_SUBMISSION",
        "This form was already used for a different submission. Start a new one.",
      );
    }
    const dto = await withTenant(ctx.schoolId, async (db) => (await this.toDtos(db, ctx.schoolId, [row]))[0]!);
    return { claim: dto, replayed: true };
  }

  private async assertLinked(db: PrismaClient, guardianId: string, studentId: string): Promise<void> {
    // 404, not withGuardian's 403: a parent must not be able to tell a
    // student/invoice/claim that exists but is not theirs from one that does not.
    const link = await db.studentGuardian.findFirst({ where: { guardianId, studentId }, select: { guardianId: true } });
    if (!link) throw new NotFoundError("Not found.");
  }

  private async loadInvoice(db: PrismaClient, schoolId: string, studentId: string, invoiceId: string) {
    const invoice = await db.invoice.findFirst({
      where: { id: invoiceId, schoolId, studentId },
      select: { id: true, status: true, totalDue: true, totalPaid: true },
    });
    if (!invoice) throw new NotFoundError("Invoice not found.");
    return invoice;
  }

  private async targets(
    db: PrismaClient,
    schoolId: string,
    invoice: { id: string; status: string; totalDue: number; totalPaid: number },
  ): Promise<ParentBankTransferTargetDto[]> {
    const closed = invoice.status === "CANCELLED" || invoice.status === "REFUNDED";
    const balance = closed ? 0 : Math.max(0, invoice.totalDue - invoice.totalPaid);
    const out: ParentBankTransferTargetDto[] = [{ installmentId: null, label: "Whole invoice", payableKobo: balance }];
    const plan = await db.paymentPlan.findUnique({
      where: { schoolId_invoiceId: { schoolId, invoiceId: invoice.id } },
      select: { installments: { orderBy: [{ dueDate: "asc" }, { id: "asc" }], select: { id: true, amount: true, dueDate: true } } },
    });
    if (plan && plan.installments.length > 0) {
      const payments = await db.payment.findMany({
        ...targetedPayments,
        where: { ...targetedPayments.where, schoolId, invoiceId: invoice.id },
      });
      const schedule = allocateSchedule(plan.installments, invoice.totalPaid, payments);
      schedule.forEach((item, index) => {
        out.push({
          installmentId: item.id,
          label: `Instalment ${index + 1} (due ${item.dueDate.toISOString().slice(0, 10)})`,
          payableKobo: closed ? 0 : Math.min(item.outstanding, balance),
        });
      });
    }
    return out;
  }

  private payableFor(targets: ParentBankTransferTargetDto[], installmentId: string | null): number {
    return targets.find((t) => t.installmentId === installmentId)?.payableKobo ?? 0;
  }

  private toCheckoutDto(
    c: {
      id: string;
      invoiceId: string;
      installmentId: string | null;
      expectedKobo: number;
      referenceCode: string;
      bankName: string;
      accountName: string;
      accountNumber: string;
      destinationFingerprint: string;
      expiresAt: Date;
    },
    currentFingerprint: string,
    currentPayableKobo: number,
  ): ParentBankTransferCheckoutDto {
    return {
      id: c.id,
      invoiceId: c.invoiceId,
      installmentId: c.installmentId,
      expectedKobo: c.expectedKobo,
      destination: { bankName: c.bankName, accountName: c.accountName, accountNumber: c.accountNumber },
      referenceCode: c.referenceCode,
      expiresAt: c.expiresAt.toISOString(),
      destinationChangedSinceIssued: c.destinationFingerprint !== currentFingerprint,
      amountChangedSinceIssued: c.expectedKobo !== currentPayableKobo,
      currentPayableKobo,
    };
  }

  private async claimsFor(db: PrismaClient, schoolId: string, invoiceId: string): Promise<ParentBankTransferClaimDto[]> {
    const rows = await db.bankTransferClaim.findMany({
      where: { schoolId, invoiceId },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return this.toDtos(db, schoolId, rows as ClaimRow[]);
  }

  private async chainLength(db: PrismaClient, claim: ClaimRow): Promise<number> {
    let length = 0;
    let cursor: string | null = claim.resubmissionOf;
    while (cursor && length < 10) {
      length += 1;
      const parent: { resubmissionOf: string | null } | null = await db.bankTransferClaim.findUnique({
        where: { id: cursor },
        select: { resubmissionOf: true },
      });
      cursor = parent?.resubmissionOf ?? null;
    }
    return length + 1; // this claim itself is the (length+1)th attempt
  }

  private async toDtos(db: PrismaClient, schoolId: string, rows: ClaimRow[]): Promise<ParentBankTransferClaimDto[]> {
    const paymentIds = rows.map((r) => r.paymentId).filter((id): id is string => !!id);
    const payments = paymentIds.length
      ? await db.payment.findMany({ where: { schoolId, id: { in: paymentIds } }, select: { id: true, receiptNumber: true, receiptUrl: true } })
      : [];
    const receipts = new Map(payments.map((p) => [p.id, !!p.receiptNumber && !!p.receiptUrl]));
    const resubmitted = rows.length
      ? await db.bankTransferClaim.findMany({
          where: { schoolId, resubmissionOf: { in: rows.map((r) => r.id) } },
          select: { resubmissionOf: true },
        })
      : [];
    const hasChild = new Set(resubmitted.map((r) => r.resubmissionOf));
    const out: ParentBankTransferClaimDto[] = [];
    for (const row of rows) {
      const can =
        row.status === "REJECTED"
          ? canResubmitClaim(row, await this.chainLength(db, row), hasChild.has(row.id))
          : false;
      out.push(toParentClaimDto(row, row.paymentId ? (receipts.get(row.paymentId) ?? false) : false, can));
    }
    return out;
  }
}

