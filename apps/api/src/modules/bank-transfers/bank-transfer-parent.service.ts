import { createHash, randomUUID } from "node:crypto";

import { Injectable, Logger, Optional } from "@nestjs/common";

import { Prisma, type PrismaClient, withTenant } from "@school-kit/db";
import {
  BANK_TRANSFER_LIMITS,
  ConflictError,
  GoneError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  type BankTransferDestinationDto,
  type ParentBankTransferCheckoutDto,
  type ParentBankTransferClaimDto,
  type ParentBankTransferTargetDto,
  type PortalPaymentOptionDto,
  type PortalPaymentOptionsDto,
  type SubmitBankTransferClaimInput,
  type SupersededBankTransferCheckoutDto,
  type BankTransferUnavailableReason,
} from "@school-kit/types";

import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { sniffPrivateFile } from "../../common/storage/private-file.js";
import { StorageService } from "../../common/storage/storage.service.js";
import { EventNotifierService } from "../notifications/event-notifier.service.js";
import { allocateSchedule, targetedPayments } from "../payments/installment-progress.js";
import { assertAvailable, evaluateAvailability, SCHOOL_TRANSFER_SELECT } from "./bank-transfer-availability.js";
import { destinationFingerprint, newReferenceCode, submissionHash } from "./bank-transfer-destination.js";
import { canResubmitClaim, toParentClaimDto, type ClaimRow } from "./bank-transfer-mappers.js";
import { ProofScanService } from "./proof-scan.service.js";

const AUDIT_CHECKOUT = "bank-transfer.checkout.create";
const AUDIT_SUBMIT = "bank-transfer.claim.submit";
const AUDIT_PROOF_BLOCKED = "bank-transfer.proof.blocked";
const KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;

interface RequestContext {
  ipAddress: string | null;
}
export interface ProofUpload {
  buffer: Buffer;
}

/**
 * WHO is paying: a signed-in guardian, or the holder of one public payment link.
 * Everything below works on this, so the two surfaces cannot drift apart.
 */
export interface PayerScope {
  schoolId: string;
  guardianId: string | null;
  publicLinkId: string | null;
  /** "g:<guardianId>" or "l:<linkId>": the idempotency namespace. */
  submitterRef: string;
  /** For an instalment link: the only instalment this payer may target. */
  lockedInstallmentId?: string | null;
  /** May this payer act on this invoice? Throws 404 (or 410 for a dead link). */
  authorizeInvoice(db: PrismaClient, studentId: string, invoiceId: string): Promise<void>;
  /** May this payer act on a row (checkout / claim) of this student, made via this link? */
  authorizeRow(db: PrismaClient, row: { studentId: string; publicLinkId: string | null }): Promise<void>;
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

export interface PayerPage {
  available: boolean;
  unavailableReason: BankTransferUnavailableReason | null;
  invoiceState: "PAYABLE" | "PAID" | "CLOSED";
  targets: ParentBankTransferTargetDto[];
  openCheckout: ParentBankTransferCheckoutDto | null;
  supersededCheckout: SupersededBankTransferCheckoutDto | null;
  claims: ParentBankTransferClaimDto[];
}

// The payer's side of Direct Bank Transfer. Everything here is a STATEMENT, not
// a posting: no method in this file touches an invoice, a payment or a balance.
// Money only moves in BankTransferStaffService.approve, after a finance officer
// has checked the school's own bank statement.
@Injectable()
export class BankTransferParentService {
  private readonly logger = new Logger(BankTransferParentService.name);

  constructor(
    private readonly features: FeatureSwitchesService,
    private readonly storage: StorageService,
    private readonly scanner: ProofScanService,
    @Optional() private readonly events?: EventNotifierService,
  ) {}

  // ─── Scopes ───────────────────────────────────────────────────────────────

  guardianScope(schoolId: string, guardianId: string): PayerScope {
    // 404, not withGuardian's 403: a parent must not be able to tell a
    // student/invoice/claim that exists but is not theirs from one that does not.
    const linked = async (db: PrismaClient, studentId: string) => {
      const link = await db.studentGuardian.findFirst({ where: { guardianId, studentId }, select: { guardianId: true } });
      if (!link) throw new NotFoundError("Not found.");
    };
    return {
      schoolId,
      guardianId,
      publicLinkId: null,
      submitterRef: `g:${guardianId}`,
      authorizeInvoice: (db, studentId) => linked(db, studentId),
      authorizeRow: (db, row) => linked(db, row.studentId),
    };
  }

  // ─── Page / availability ──────────────────────────────────────────────────

  async pageFor(scope: PayerScope, studentId: string, invoiceId: string): Promise<PayerPage> {
    return withTenant(scope.schoolId, async (db) => {
      await scope.authorizeInvoice(db, studentId, invoiceId);
      const invoice = await this.loadInvoice(db, scope.schoolId, studentId, invoiceId);
      const school = await db.school.findUniqueOrThrow({ where: { id: scope.schoolId }, select: SCHOOL_TRANSFER_SELECT });
      const a = evaluateAvailability(this.features, school);
      const claims = await this.claimsFor(db, scope, invoiceId);
      const invoiceState = invoiceStateOf(invoice);
      if (a.reason || !a.destination) {
        return { available: false, unavailableReason: a.reason, invoiceState, targets: scope.publicLinkId ? await this.targets(db, scope, invoice) : [], openCheckout: null, supersededCheckout: null, claims };
      }
      const fp = destinationFingerprint(a.destination);
      const targets = await this.targets(db, scope, invoice);
      const mine = this.submitterWhere(scope);
      const live = await db.bankTransferCheckout.findMany({
        where: { schoolId: scope.schoolId, invoiceId, ...mine, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" },
        take: 20,
        include: { claims: { select: { status: true } } },
      });
      const fresh = live.find((c) => !isSuperseded(c, fp));
      const stale = live.find((c) => isSuperseded(c, fp) && c.claims.length === 0);
      return {
        available: true,
        unavailableReason: null,
        invoiceState,
        targets,
        openCheckout: fresh ? this.toCheckoutDto(fresh, fp, payableFor(targets, fresh.installmentId)) : null,
        supersededCheckout: stale
          ? { id: stale.id, installmentId: stale.installmentId, referenceCode: stale.referenceCode, expectedKobo: stale.expectedKobo, expiresAt: stale.expiresAt.toISOString() }
          : null,
        claims,
      };
    });
  }

  // ─── Payment options (v1.2) ───────────────────────────────────────────────

  /**
   * Every invoice of this child with money still owing — current term AND arrears of earlier terms and
   * sessions — with the instalment targets and the methods THE SERVER allows. Independent of any public link.
   */
  async paymentOptionsFor(scope: PayerScope, studentId: string): Promise<PortalPaymentOptionsDto> {
    return withTenant(scope.schoolId, async (db) => {
      await scope.authorizeInvoice(db, studentId, "");
      const school = await db.school.findUniqueOrThrow({
        where: { id: scope.schoolId },
        select: { ...SCHOOL_TRANSFER_SELECT, paystackPaymentsEnabled: true, paystackSubaccountCode: true },
      });
      const availability = evaluateAvailability(this.features, school);
      const paystackOn = school.paystackPaymentsEnabled && !!school.paystackSubaccountCode;
      const currentTerm = await db.term.findFirst({ where: { isCurrent: true }, select: { id: true } });
      const invoices = (
        await db.invoice.findMany({
          where: { schoolId: scope.schoolId, studentId, status: { notIn: ["DRAFT", "CANCELLED", "REFUNDED", "PAID"] } },
          select: { id: true, termId: true, status: true, totalDue: true, totalPaid: true, dueDate: true, sequence: true },
          orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }],
        })
      ).filter((i) => i.totalDue > i.totalPaid);
      const terms = invoices.length
        ? await db.term.findMany({
            where: { id: { in: [...new Set(invoices.map((i) => i.termId))] } },
            select: { id: true, name: true, academicYear: { select: { label: true } } },
          })
        : [];
      const termById = new Map(terms.map((t) => [t.id, t]));
      const pending = invoices.length
        ? await db.bankTransferClaim.groupBy({
            by: ["invoiceId"],
            where: { schoolId: scope.schoolId, status: "PENDING", invoiceId: { in: invoices.map((i) => i.id) } },
            _count: { _all: true },
          })
        : [];
      const pendingBy = new Map(pending.map((p) => [p.invoiceId, p._count._all]));
      const out: PortalPaymentOptionDto[] = [];
      for (const inv of invoices) {
        const targets = (await this.targets(db, scope, inv)).filter((t) => t.payableKobo > 0);
        if (targets.length === 0) continue;
        const term = termById.get(inv.termId);
        out.push({
          invoiceId: inv.id,
          termName: term?.name ?? "",
          academicYearLabel: term?.academicYear.label ?? "",
          isCurrentTerm: currentTerm?.id === inv.termId,
          supplementary: inv.sequence > 0,
          status: inv.status,
          totalDueKobo: inv.totalDue,
          balanceKobo: inv.totalDue - inv.totalPaid,
          dueDate: inv.dueDate ? inv.dueDate.toISOString().slice(0, 10) : null,
          targets,
          methods: {
            paystack: { available: paystackOn, unavailableReason: paystackOn ? null : "PAYSTACK_NOT_ENABLED" },
            bankTransfer: { available: availability.reason === null, unavailableReason: availability.reason },
          },
          pendingBankTransferClaims: pendingBy.get(inv.id) ?? 0,
        });
      }
      return { studentId, invoices: out };
    });
  }

  // ─── Checkout ─────────────────────────────────────────────────────────────

  async createCheckoutFor(
    scope: PayerScope,
    studentId: string,
    invoiceId: string,
    installmentId: string | null,
    reqCtx: RequestContext,
  ): Promise<ParentBankTransferCheckoutDto> {
    return withTenant(scope.schoolId, async (db) => {
      await scope.authorizeInvoice(db, studentId, invoiceId);
      const invoice = await this.loadInvoice(db, scope.schoolId, studentId, invoiceId);
      const school = await db.school.findUniqueOrThrow({ where: { id: scope.schoolId }, select: SCHOOL_TRANSFER_SELECT });
      const destination = assertAvailable(evaluateAvailability(this.features, school));
      const fingerprint = destinationFingerprint(destination);

      if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED") {
        throw new ConflictError("INVOICE_NOT_PAYABLE", `Invoice cannot accept payments in status ${invoice.status}.`);
      }
      const targets = await this.targets(db, scope, invoice);
      const target = targets.find((t) => t.installmentId === installmentId);
      if (!target) throw new NotFoundError("Instalment not found.");
      if (target.payableKobo <= 0) throw new ConflictError("INVOICE_ALREADY_PAID", "Nothing is outstanding on this invoice.");

      // The same open checkout is returned until it expires, is superseded by a
      // bank change, or the payable amount moves — a double-tap or a reload never
      // mints a second reference the payer might quote.
      const existing = await db.bankTransferCheckout.findFirst({
        where: {
          schoolId: scope.schoolId,
          invoiceId,
          ...this.submitterWhere(scope),
          installmentId,
          destinationFingerprint: fingerprint,
          supersededAt: null,
          expectedKobo: target.payableKobo,
          expiresAt: { gt: new Date() },
          claims: { none: { status: "APPROVED" } },
        },
        orderBy: { createdAt: "desc" },
      });
      if (existing) return this.toCheckoutDto(existing, fingerprint, target.payableKobo);

      let referenceCode = newReferenceCode();
      while (await db.bankTransferCheckout.findUnique({ where: { schoolId_referenceCode: { schoolId: scope.schoolId, referenceCode } } })) {
        referenceCode = newReferenceCode();
      }
      const created = await db.bankTransferCheckout.create({
        data: {
          schoolId: scope.schoolId,
          invoiceId,
          installmentId,
          studentId,
          guardianId: scope.guardianId,
          publicLinkId: scope.publicLinkId,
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
          schoolId: scope.schoolId,
          userId: scope.guardianId,
          action: AUDIT_CHECKOUT,
          entityType: "bank_transfer_checkout",
          entityId: created.id,
          ipAddress: reqCtx.ipAddress,
          metadata: { invoiceId, installmentId, expectedKobo: target.payableKobo, publicLinkId: scope.publicLinkId },
        },
      });
      return this.toCheckoutDto(created, fingerprint, target.payableKobo);
    });
  }

  // ─── Claims ───────────────────────────────────────────────────────────────

  submitClaimFor(
    scope: PayerScope,
    checkoutId: string,
    input: SubmitBankTransferClaimInput,
    proof: ProofUpload | undefined,
    idempotencyKey: string | undefined,
    reqCtx: RequestContext,
  ) {
    return this.submit(scope, { checkoutId, resubmissionOf: null }, input, proof, idempotencyKey, reqCtx);
  }

  async resubmitFor(
    scope: PayerScope,
    claimId: string,
    input: SubmitBankTransferClaimInput,
    proof: ProofUpload | undefined,
    idempotencyKey: string | undefined,
    reqCtx: RequestContext,
  ) {
    const previous = await withTenant(scope.schoolId, async (db) => {
      const row = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
      if (!row) throw new NotFoundError("Claim not found.");
      await scope.authorizeRow(db, row);
      return row;
    });
    return this.submit(scope, { checkoutId: previous.checkoutId, resubmissionOf: previous.id }, input, proof, idempotencyKey, reqCtx);
  }

  async getClaimFor(scope: PayerScope, claimId: string): Promise<ParentBankTransferClaimDto> {
    return withTenant(scope.schoolId, async (db) => {
      const row = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
      if (!row) throw new NotFoundError("Claim not found.");
      await scope.authorizeRow(db, row);
      return (await this.toDtos(db, scope.schoolId, [row as ClaimRow]))[0]!;
    });
  }

  // ─── internals ────────────────────────────────────────────────────────────

  private async submit(
    scope: PayerScope,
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
    let proofStatus: "CLEAN" | "QUARANTINED" | null = null;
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
      const verdict = await this.scanner.scan(proof.buffer, kind.ext);
      if (verdict.verdict === "MALICIOUS") {
        await this.auditBlockedProof(scope, target.checkoutId, verdict.reason, kind.ext, proof.buffer.length, reqCtx);
        throw new ValidationError("INVALID_PROOF_FILE", "This file could not be accepted. Upload the original screenshot, photo or PDF from your bank.", { reason: "SCAN" });
      }
      proofStatus = verdict.verdict === "CLEAN" ? "CLEAN" : "QUARANTINED";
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
    const early = await this.findByKey(scope, idempotencyKey);
    if (early) return this.replayed(scope, early, hash);

    const claimId = randomUUID();
    let stored = false;
    try {
      if (proof && sniffed) {
        await this.storage.put(scope.schoolId, { kind: "bank-transfer-proof", claimId, ext: sniffed.ext }, proof.buffer, sniffed.mime);
        stored = true;
      }
      const row = await withTenant(scope.schoolId, async (db) => {
        const checkout = await db.bankTransferCheckout.findUnique({ where: { id: target.checkoutId } });
        if (!checkout) throw new NotFoundError("Checkout not found.");
        await scope.authorizeRow(db, checkout);
        // A fresh claim belongs to the payer who made the checkout; a
        // resubmission may come from any guardian of the same child.
        if (!target.resubmissionOf && (checkout.guardianId ?? null) !== scope.guardianId) throw new NotFoundError("Checkout not found.");
        if (!target.resubmissionOf && (checkout.publicLinkId ?? null) !== scope.publicLinkId) throw new NotFoundError("Checkout not found.");

        // C6: the submit hole — this transaction loaded only the checkout and
        // never the invoice, so a claim could be submitted against an invoice
        // the school had already cancelled (or never issued). A FRESH claim
        // against a DRAFT/CANCELLED/REFUNDED invoice is refused outright: the
        // parent must not be told their money is "being checked" for a dead
        // invoice. A RESUBMISSION is different — the parent already paid and
        // is chasing a decision on that payment, so it is accepted and flagged
        // (invoiceStatus/invoiceWithdrawn on the DTO) for staff to re-point or
        // refund. Cancel-time checkout expiry is the first line of defence;
        // this check is the second, for checkouts that were live when the
        // invoice died. (REFUNDED joins DRAFT/CANCELLED here even though the
        // spec names only the first two: a refunded invoice is equally dead,
        // and createCheckoutFor already refuses it.)
        const invoice = await db.invoice.findFirst({
          where: { id: checkout.invoiceId, schoolId: scope.schoolId },
          select: { status: true },
        });
        const invoiceDead = invoice?.status === "DRAFT" || invoice?.status === "CANCELLED" || invoice?.status === "REFUNDED";
        if (!target.resubmissionOf && invoiceDead) {
          throw new ConflictError(
            "BANK_TRANSFER_INVOICE_CANCELLED",
            "This invoice has been withdrawn. Do not pay against it — contact the school about a replacement invoice or a refund.",
          );
        }

        const school = await db.school.findUniqueOrThrow({ where: { id: scope.schoolId }, select: SCHOOL_TRANSFER_SELECT });
        const destination = assertAvailable(evaluateAvailability(this.features, school));

        if (scope.publicLinkId) {
          const recent = await db.bankTransferClaim.count({
            where: { publicLinkId: scope.publicLinkId, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
          });
          if (recent >= BANK_TRANSFER_LIMITS.publicLinkClaimsPer24h) {
            throw new RateLimitError("PUBLIC_LINK_LIMIT", "Too many payment claims were sent through this link today. Contact the school.");
          }
        }

        // A checkout the school's bank change replaced: the payer may only
        // claim against it by saying they already paid the old account.
        const superseded = isSuperseded(checkout, destinationFingerprint(destination));
        if (superseded && input.paidToPreviousAccount !== "true") {
          throw new ConflictError(
            "BANK_TRANSFER_DESTINATION_CHANGED",
            "The school's bank details changed after this payment request was issued. If you have not paid yet, start a new one; if you already paid the old account, say so.",
          );
        }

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
          // An expired checkout cannot take NEW claims; the payer starts a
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
            schoolId: scope.schoolId,
            checkoutId: checkout.id,
            invoiceId: checkout.invoiceId,
            installmentId: checkout.installmentId,
            studentId: checkout.studentId,
            guardianId: scope.guardianId,
            publicLinkId: scope.publicLinkId,
            submitterRef: scope.submitterRef,
            status: "PENDING",
            claimedKobo: input.amountKobo,
            payerName: input.payerName,
            transferredAt,
            bankReference,
            proofExt: sniffed?.ext ?? null,
            proofMime: sniffed?.mime ?? null,
            proofBytes: proof?.buffer.length ?? null,
            proofStatus,
            paidToPreviousAccount: superseded,
            submissionKey: idempotencyKey,
            submissionHash: hash,
            resubmissionOf: target.resubmissionOf,
          },
        });
        await db.auditLog.create({
          data: {
            schoolId: scope.schoolId,
            userId: scope.guardianId,
            action: AUDIT_SUBMIT,
            entityType: "bank_transfer_claim",
            entityId: created.id,
            ipAddress: reqCtx.ipAddress,
            // Never the proof, the payer's name or the reference text.
            metadata: {
              invoiceId: created.invoiceId,
              invoiceStatus: invoice?.status ?? null,
              installmentId: created.installmentId,
              claimedKobo: created.claimedKobo,
              hasProof: stored,
              proofStatus,
              publicLinkId: scope.publicLinkId,
              paidToPreviousAccount: superseded,
              resubmissionOf: target.resubmissionOf,
              resubmissionNumber: target.resubmissionOf ? chain : 0,
            },
          },
        });
        return created as ClaimRow;
      });
      void this.events?.bankTransferSubmitted({ schoolId: scope.schoolId, claimId: row.id });
      const dto = await withTenant(scope.schoolId, async (db) => (await this.toDtos(db, scope.schoolId, [row]))[0]!);
      return { claim: dto, replayed: false };
    } catch (e) {
      if (stored && proof && sniffed) {
        await this.storage
          .delete(scope.schoolId, { kind: "bank-transfer-proof", claimId, ext: sniffed.ext })
          .catch(() => undefined);
      }
      if (isUniqueViolation(e)) {
        // Lost a race: either the same key (a concurrent retry) or the
        // one-pending-per-checkout index. Re-read by key to decide which.
        const winner = await this.findByKey(scope, idempotencyKey);
        if (winner) return this.replayed(scope, winner, hash);
        throw new ConflictError("BANK_TRANSFER_CLAIM_ALREADY_PENDING", "A claim for this payment is already waiting for the school to check it.");
      }
      throw e;
    }
  }

  private async auditBlockedProof(
    scope: PayerScope,
    checkoutId: string,
    reason: string,
    ext: string,
    bytes: number,
    reqCtx: RequestContext,
  ): Promise<void> {
    try {
      await withTenant(scope.schoolId, (db) =>
        db.auditLog.create({
          data: {
            schoolId: scope.schoolId,
            userId: scope.guardianId,
            action: AUDIT_PROOF_BLOCKED,
            entityType: "bank_transfer_checkout",
            entityId: checkoutId,
            ipAddress: reqCtx.ipAddress,
            // The reason class and shape only — never the bytes.
            metadata: { reason, ext, bytes, publicLinkId: scope.publicLinkId },
          },
        }),
      );
    } catch (err) {
      this.logger.warn(`Could not audit a blocked proof upload: ${String(err)}`);
    }
  }

  private submitterWhere(scope: PayerScope) {
    return scope.guardianId ? { guardianId: scope.guardianId } : { publicLinkId: scope.publicLinkId };
  }

  private async findByKey(scope: PayerScope, key: string): Promise<ClaimRow | null> {
    return withTenant(scope.schoolId, (db) =>
      db.bankTransferClaim.findUnique({
        where: { schoolId_submitterRef_submissionKey: { schoolId: scope.schoolId, submitterRef: scope.submitterRef, submissionKey: key } },
      }) as Promise<ClaimRow | null>,
    );
  }

  private async replayed(
    scope: PayerScope,
    row: ClaimRow,
    hash: string,
  ): Promise<{ claim: ParentBankTransferClaimDto; replayed: boolean }> {
    const stored = await withTenant(scope.schoolId, (db) =>
      db.bankTransferClaim.findUniqueOrThrow({ where: { id: row.id }, select: { submissionHash: true } }),
    );
    if (stored.submissionHash !== hash) {
      throw new ConflictError(
        "BANK_TRANSFER_DUPLICATE_SUBMISSION",
        "This form was already used for a different submission. Start a new one.",
      );
    }
    const dto = await withTenant(scope.schoolId, async (db) => (await this.toDtos(db, scope.schoolId, [row]))[0]!);
    return { claim: dto, replayed: true };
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
    scope: PayerScope,
    invoice: { id: string; status: string; totalDue: number; totalPaid: number },
  ): Promise<ParentBankTransferTargetDto[]> {
    const closed = invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED";
    const balance = closed ? 0 : Math.max(0, invoice.totalDue - invoice.totalPaid);
    const out: ParentBankTransferTargetDto[] = [{ installmentId: null, label: "Whole invoice", payableKobo: balance }];
    const plan = await db.paymentPlan.findUnique({
      where: { schoolId_invoiceId: { schoolId: scope.schoolId, invoiceId: invoice.id } },
      select: { installments: { orderBy: [{ dueDate: "asc" }, { id: "asc" }], select: { id: true, amount: true, dueDate: true } } },
    });
    if (plan && plan.installments.length > 0) {
      const payments = await db.payment.findMany({
        ...targetedPayments,
        where: { ...targetedPayments.where, schoolId: scope.schoolId, invoiceId: invoice.id },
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
    // A link issued for one instalment only ever offers that instalment.
    return typeof scope.lockedInstallmentId === "string"
      ? out.filter((t) => t.installmentId === scope.lockedInstallmentId)
      : out;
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
      supersededAt: Date | null;
      expiresAt: Date;
    },
    currentFingerprint: string,
    currentPayableKobo: number,
  ): ParentBankTransferCheckoutDto {
    const superseded = isSuperseded(c, currentFingerprint);
    const destination: BankTransferDestinationDto | null = superseded
      ? null
      : { bankName: c.bankName, accountName: c.accountName, accountNumber: c.accountNumber };
    return {
      id: c.id,
      invoiceId: c.invoiceId,
      installmentId: c.installmentId,
      expectedKobo: c.expectedKobo,
      destination,
      referenceCode: c.referenceCode,
      expiresAt: c.expiresAt.toISOString(),
      destinationChangedSinceIssued: superseded,
      superseded,
      amountChangedSinceIssued: c.expectedKobo !== currentPayableKobo,
      currentPayableKobo,
    };
  }

  private async claimsFor(db: PrismaClient, scope: PayerScope, invoiceId: string): Promise<ParentBankTransferClaimDto[]> {
    const rows = await db.bankTransferClaim.findMany({
      where: { schoolId: scope.schoolId, invoiceId, ...(scope.publicLinkId ? { publicLinkId: scope.publicLinkId } : {}) },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return this.toDtos(db, scope.schoolId, rows as ClaimRow[]);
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

  async toDtos(db: PrismaClient, schoolId: string, rows: ClaimRow[]): Promise<ParentBankTransferClaimDto[]> {
    const paymentIds = rows.map((r) => r.paymentId).filter((id): id is string => !!id);
    const payments = paymentIds.length
      ? await db.payment.findMany({ where: { schoolId, id: { in: paymentIds } }, select: { id: true, receiptNumber: true, receiptUrl: true, status: true } })
      : [];
    // A reversed (refunded) payment has no downloadable receipt.
    const receipts = new Map(payments.map((p) => [p.id, !!p.receiptNumber && !!p.receiptUrl && p.status === "SUCCESS"]));
    const resubmitted = rows.length
      ? await db.bankTransferClaim.findMany({
          where: { schoolId, resubmissionOf: { in: rows.map((r) => r.id) } },
          select: { resubmissionOf: true },
        })
      : [];
    const hasChild = new Set(resubmitted.map((r) => r.resubmissionOf));
    // C6: the invoice status each claim is against, read once for the batch.
    // A claim whose invoice row is gone (unreachable behind the FK, but never
    // trust it) is shown as CANCELLED — flagged, never silently live.
    const invoiceIds = [...new Set(rows.map((r) => r.invoiceId))];
    const invoices = invoiceIds.length
      ? await db.invoice.findMany({ where: { schoolId, id: { in: invoiceIds } }, select: { id: true, status: true } })
      : [];
    const invoiceStatusById = new Map(invoices.map((i) => [i.id, i.status]));
    const out: ParentBankTransferClaimDto[] = [];
    for (const row of rows) {
      const can =
        row.status === "REJECTED"
          ? canResubmitClaim(row, await this.chainLength(db, row), hasChild.has(row.id))
          : false;
      out.push(toParentClaimDto(row, row.paymentId ? (receipts.get(row.paymentId) ?? false) : false, can, invoiceStatusById.get(row.invoiceId) ?? "CANCELLED"));
    }
    return out;
  }
}

function payableFor(targets: ParentBankTransferTargetDto[], installmentId: string | null): number {
  return targets.find((t) => t.installmentId === installmentId)?.payableKobo ?? 0;
}

function isSuperseded(c: { destinationFingerprint: string; supersededAt: Date | null }, currentFingerprint: string): boolean {
  // Either explicitly marked (permanent: A→B→A never revives it) or, as a
  // backstop for a change that bypassed the marker, the fingerprints differ.
  return c.supersededAt !== null || c.destinationFingerprint !== currentFingerprint;
}

function invoiceStateOf(invoice: { status: string; totalDue: number; totalPaid: number }): "PAYABLE" | "PAID" | "CLOSED" {
  if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED") return "CLOSED";
  return invoice.totalPaid >= invoice.totalDue || invoice.status === "PAID" ? "PAID" : "PAYABLE";
}
