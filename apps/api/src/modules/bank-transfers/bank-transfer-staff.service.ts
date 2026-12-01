import { Injectable, Logger, Optional } from "@nestjs/common";

import { Prisma, type PrismaClient, withTenant } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type ApproveBankTransferClaimInput,
  type ApproveBankTransferClaimResultDto,
  type BankTransferProofUrlDto,
  type BankTransferRejectReason,
  type ListBankTransferClaimsInput,
  type PaginatedStaffBankTransferClaimsDto,
  type RejectBankTransferClaimInput,
  type StaffBankTransferClaimDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { StorageService } from "../../common/storage/storage.service.js";
import { EventNotifierService } from "../notifications/event-notifier.service.js";
import { installmentOutstanding } from "../payments/installment-progress.js";
import { PaymentsService } from "../payments/payments.service.js";
import { ProofScanService } from "./proof-scan.service.js";
import {
  completeDestination,
  destinationFingerprint,
  normalizeBankTransactionId,
} from "./bank-transfer-destination.js";
import type { ClaimRow } from "./bank-transfer-mappers.js";

const AUDIT_APPROVE = "bank-transfer.claim.approve";
const AUDIT_REJECT = "bank-transfer.claim.reject";
const AUDIT_PROOF_VIEW = "bank-transfer.proof.view";
const PROOF_URL_TTL_SECONDS = 5 * 60;
const MAX_CREDIT_FUTURE_MS = 10 * 60_000;

interface RequestContext {
  ipAddress: string | null;
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

// The finance officer's side of Direct Bank Transfer.
//
// Roles: owner / admin / bursar, re-checked against the database on EVERY call
// (CLAUDE.md "never trust the JWT subject alone for mutations"), on top of the
// payment.read / payment.record permission the controller requires.
@Injectable()
export class BankTransferStaffService {
  private readonly logger = new Logger(BankTransferStaffService.name);

  constructor(
    private readonly payments: PaymentsService,
    private readonly storage: StorageService,
    private readonly scanner: ProofScanService,
    @Optional() private readonly events?: EventNotifierService,
  ) {}

  // ─── Reads ────────────────────────────────────────────────────────────────

  async list(authCtx: AuthContext, query: ListBankTransferClaimsInput): Promise<PaginatedStaffBankTransferClaimsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const where = {
        schoolId: authCtx.schoolId,
        ...(query.status ? { status: query.status } : {}),
        ...(query.invoiceId ? { invoiceId: query.invoiceId } : {}),
        ...(query.studentId ? { studentId: query.studentId } : {}),
      };
      const [total, rows] = await Promise.all([
        db.bankTransferClaim.count({ where }),
        db.bankTransferClaim.findMany({
          where,
          // Oldest pending first is what a queue wants; decided rows newest first.
          orderBy: query.status === "PENDING" ? { createdAt: "asc" } : { createdAt: "desc" },
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
      ]);
      return { data: await this.hydrate(db, authCtx.schoolId, rows as ClaimRow[]), total, page: query.page, limit: query.limit };
    });
  }

  async detail(authCtx: AuthContext, claimId: string): Promise<StaffBankTransferClaimDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
      if (!row || row.schoolId !== authCtx.schoolId) throw new NotFoundError("Claim not found.");
      return (await this.hydrate(db, authCtx.schoolId, [row as ClaimRow]))[0]!;
    });
  }

  async proofUrl(authCtx: AuthContext, claimId: string, reqCtx: RequestContext): Promise<BankTransferProofUrlDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const row = await withTenant(authCtx.schoolId, async (db) => {
      const claim = await db.bankTransferClaim.findUnique({
        where: { id: claimId },
        select: { id: true, schoolId: true, proofExt: true, proofMime: true, proofStatus: true },
      });
      if (!claim || claim.schoolId !== authCtx.schoolId || !claim.proofExt || !claim.proofMime) {
        throw new NotFoundError("No proof was uploaded for this claim.");
      }
      if (claim.proofStatus !== "CLEAN") {
        throw new ConflictError("PROOF_QUARANTINED", "This proof is being held until it has been scanned. Decide from the bank statement, or re-scan it.");
      }
      // The view itself is audited: a proof can show a payer's account details.
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT_PROOF_VIEW,
          entityType: "bank_transfer_claim",
          entityId: claim.id,
          ipAddress: reqCtx.ipAddress,
          metadata: {},
        },
      });
      return claim;
    });
    const url = await this.storage.signUrl(
      authCtx.schoolId,
      { kind: "bank-transfer-proof", claimId, ext: row.proofExt as "jpg" | "png" | "pdf" },
      PROOF_URL_TTL_SECONDS,
    );
    return { url, mime: row.proofMime!, expiresAt: new Date(Date.now() + PROOF_URL_TTL_SECONDS * 1000).toISOString() };
  }

  /** The proof's bytes for a safe, audited download (the controller sets the headers). */
  async proofDownload(
    authCtx: AuthContext,
    claimId: string,
    reqCtx: RequestContext,
  ): Promise<{ buffer: Buffer; mime: string; ext: "jpg" | "png" | "pdf"; claimId: string }> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const claim = await withTenant(authCtx.schoolId, async (db) => {
      const row = await db.bankTransferClaim.findUnique({
        where: { id: claimId },
        select: { id: true, schoolId: true, proofExt: true, proofMime: true, proofStatus: true },
      });
      if (!row || row.schoolId !== authCtx.schoolId || !row.proofExt || !row.proofMime) {
        throw new NotFoundError("No proof was uploaded for this claim.");
      }
      if (row.proofStatus !== "CLEAN") {
        throw new ConflictError("PROOF_QUARANTINED", "This proof is being held until it has been scanned. Decide from the bank statement, or re-scan it.");
      }
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT_PROOF_VIEW,
          entityType: "bank_transfer_claim",
          entityId: row.id,
          ipAddress: reqCtx.ipAddress,
          metadata: { via: "download" },
        },
      });
      return row;
    });
    const ext = claim.proofExt as "jpg" | "png" | "pdf";
    const buffer = await this.storage.get(authCtx.schoolId, { kind: "bank-transfer-proof", claimId, ext });
    return { buffer, mime: claim.proofMime!, ext, claimId };
  }

  /** Re-scan a held proof: CLEAN opens it; a flagged file is deleted and its claim keeps the statement-only decision path. */
  async rescanProof(authCtx: AuthContext, claimId: string, reqCtx: RequestContext): Promise<{ proofStatus: "CLEAN" | "QUARANTINED" | null; removed: boolean }> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const claim = await withTenant(authCtx.schoolId, (db) =>
      db.bankTransferClaim.findUnique({ where: { id: claimId }, select: { id: true, schoolId: true, proofExt: true, proofStatus: true } }),
    );
    if (!claim || claim.schoolId !== authCtx.schoolId || !claim.proofExt) throw new NotFoundError("No proof was uploaded for this claim.");
    const ext = claim.proofExt as "jpg" | "png" | "pdf";
    const buffer = await this.storage.get(authCtx.schoolId, { kind: "bank-transfer-proof", claimId, ext });
    const verdict = await this.scanner.scan(buffer, ext);
    const removed = verdict.verdict === "MALICIOUS";
    if (removed) await this.storage.delete(authCtx.schoolId, { kind: "bank-transfer-proof", claimId, ext }).catch(() => undefined);
    const status = verdict.verdict === "CLEAN" ? "CLEAN" : verdict.verdict === "ERROR" ? "QUARANTINED" : null;
    await withTenant(authCtx.schoolId, async (db) => {
      await db.bankTransferClaim.update({
        where: { id: claimId },
        data: removed ? { proofExt: null, proofMime: null, proofBytes: null, proofStatus: null } : { proofStatus: status },
      });
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "bank-transfer.proof.rescan",
          entityType: "bank_transfer_claim",
          entityId: claimId,
          ipAddress: reqCtx.ipAddress,
          metadata: { verdict: verdict.verdict, removed },
        },
      });
    });
    return { proofStatus: status, removed };
  }

  // ─── Approve ──────────────────────────────────────────────────────────────

  async approve(
    authCtx: AuthContext,
    claimId: string,
    input: ApproveBankTransferClaimInput,
    reqCtx: RequestContext,
  ): Promise<ApproveBankTransferClaimResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const norm = normalizeBankTransactionId(input.bankTransactionId);
    const creditedAt = new Date(input.bankCreditedAt);
    if (creditedAt.getTime() > Date.now() + MAX_CREDIT_FUTURE_MS) {
      throw new ValidationError("INVALID_CREDIT_TIME", "The bank credit time cannot be in the future.");
    }

    let outcome: { paymentId: string; replayed: boolean; applied: number; unapplied: number; invoiceStatus: string };
    try {
      outcome = await withTenant(authCtx.schoolId, async (db) => {
        // Lock order is always claim → invoice, so concurrent approvals of two
        // claims on one invoice serialise on the invoice without deadlocking.
        await db.$queryRaw`SELECT id FROM bank_transfer_claims WHERE school_id = ${authCtx.schoolId} AND id = ${claimId} FOR UPDATE`;
        const claim = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
        if (!claim || claim.schoolId !== authCtx.schoolId) throw new NotFoundError("Claim not found.");

        if (claim.status === "APPROVED") {
          // Idempotent replay: the SAME confirmation returns the original result.
          const same =
            claim.verifiedKobo === input.verifiedAmountKobo &&
            claim.bankTxnNorm === norm &&
            claim.bankCreditedAt?.getTime() === creditedAt.getTime();
          if (!same || !claim.paymentId) {
            throw new ConflictError("BANK_TRANSFER_CLAIM_NOT_PENDING", "This claim has already been decided.");
          }
          const payment = await db.invoice.findUniqueOrThrow({ where: { id: claim.invoiceId }, select: { status: true } });
          return {
            paymentId: claim.paymentId,
            replayed: true,
            applied: claim.appliedKobo ?? 0,
            unapplied: (claim.verifiedKobo ?? 0) - (claim.appliedKobo ?? 0),
            invoiceStatus: payment.status,
          };
        }
        if (claim.status !== "PENDING") {
          throw new ConflictError("BANK_TRANSFER_CLAIM_NOT_PENDING", "This claim has already been decided.");
        }

        // Where was the parent told to pay, versus where the school says now?
        const [checkout, school] = await Promise.all([
          db.bankTransferCheckout.findUniqueOrThrow({ where: { id: claim.checkoutId } }),
          db.school.findUniqueOrThrow({
            where: { id: authCtx.schoolId },
            select: { bankName: true, bankAccountName: true, bankAccountNumber: true },
          }),
        ]);
        const current = completeDestination(school);
        const destinationChanged = !current || destinationFingerprint(current) !== checkout.destinationFingerprint || checkout.supersededAt !== null;
        if (destinationChanged && !input.acknowledgeDestinationChange) {
          throw new ConflictError(
            "BANK_TRANSFER_DESTINATION_CHANGED",
            "The school's bank details changed after this parent was shown them. Confirm the credit reached the account on the statement, then approve with the change acknowledged.",
          );
        }

        // The same bank transaction can post once per school — across invoices
        // and against manual BANK_TRANSFER payments recorded by hand.
        const dupClaim = await db.bankTransferClaim.findFirst({
          where: { schoolId: authCtx.schoolId, status: "APPROVED", bankTxnNorm: norm },
          select: { id: true },
        });
        const dupManual = await db.$queryRaw<{ id: string }[]>`
          SELECT id FROM payments
          WHERE school_id = ${authCtx.schoolId} AND method = 'BANK_TRANSFER' AND status = 'SUCCESS'
            AND reference IS NOT NULL AND upper(regexp_replace(reference, '[[:space:]]+', '', 'g')) = ${norm}
          LIMIT 1`;
        if (dupClaim || dupManual.length > 0) {
          throw new ConflictError("DUPLICATE_BANK_TRANSACTION", "This bank transaction has already been posted.");
        }

        const posted = await this.payments.postVerifiedBankTransfer(db as PrismaClient, {
          schoolId: authCtx.schoolId,
          invoiceId: claim.invoiceId,
          installmentId: claim.installmentId,
          amount: input.verifiedAmountKobo,
          reference: input.bankTransactionId.trim(),
          paidAt: creditedAt,
          recordedBy: authCtx.userId,
          idempotencyKey: `btc:${claim.id}`,
          claimId: claim.id,
          confirmUnapplied: input.confirmUnapplied,
          ipAddress: reqCtx.ipAddress,
        });

        await db.bankTransferClaim.update({
          where: { id: claim.id },
          data: {
            status: "APPROVED",
            decidedAt: new Date(),
            decidedBy: authCtx.userId,
            verifiedKobo: input.verifiedAmountKobo,
            appliedKobo: posted.allocated,
            bankTxnId: input.bankTransactionId.trim(),
            bankTxnNorm: norm,
            bankCreditedAt: creditedAt,
            paymentId: posted.payment.id,
            decisionNote: input.note ?? null,
          },
        });
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: AUDIT_APPROVE,
            entityType: "bank_transfer_claim",
            entityId: claim.id,
            ipAddress: reqCtx.ipAddress,
            metadata: {
              paymentId: posted.payment.id,
              invoiceId: claim.invoiceId,
              installmentId: claim.installmentId,
              claimedKobo: claim.claimedKobo,
              verifiedKobo: input.verifiedAmountKobo,
              appliedKobo: posted.allocated,
              unappliedKobo: posted.unapplied,
              // An officer changing the figure the parent gave is a decision
              // worth finding later without diffing two numbers.
              amountCorrected: claim.claimedKobo !== input.verifiedAmountKobo,
              destinationChanged,
              destinationChangeAcknowledged: destinationChanged && input.acknowledgeDestinationChange,
              confirmedUnapplied: posted.unapplied > 0,
              bankTransactionId: norm,
            },
          },
        });
        return {
          paymentId: posted.payment.id,
          replayed: false,
          applied: posted.allocated,
          unapplied: posted.unapplied,
          invoiceStatus: posted.invoiceStatus,
        };
      });
    } catch (e) {
      // The partial unique index on (school, normalised bank transaction id) is
      // the backstop for two approvals racing past the lookup above.
      if (isUniqueViolation(e)) {
        throw new ConflictError("DUPLICATE_BANK_TRANSACTION", "This bank transaction has already been posted.");
      }
      throw e;
    }

    // After the commit, and never able to undo it: the receipt and the
    // family's notification. A failure here leaves the posting intact and the
    // receipt retryable (POST …/receipt/retry), exactly like a manual payment.
    const receipt = outcome.applied > 0 ? await this.payments.tryIssueReceipt(authCtx.schoolId, outcome.paymentId) : null;
    if (!outcome.replayed && outcome.applied > 0) {
      try {
        await this.events?.paymentRecorded({ schoolId: authCtx.schoolId, paymentId: outcome.paymentId });
      } catch (err) {
        this.logger.warn(`Notification for bank transfer payment ${outcome.paymentId} failed; the posting stands. ${String(err)}`);
      }
    }
    const claim = await this.detail(authCtx, claimId);
    return {
      claim,
      paymentId: outcome.paymentId,
      verifiedKobo: input.verifiedAmountKobo,
      appliedKobo: outcome.applied,
      unappliedKobo: outcome.unapplied,
      invoiceStatus: outcome.invoiceStatus,
      receiptIssued: claim.decision?.receiptIssued ?? receipt !== null,
      receiptNumber: claim.decision?.receiptNumber ?? receipt?.receiptNumber ?? null,
      replayed: outcome.replayed,
    };
  }

  // ─── Reject ───────────────────────────────────────────────────────────────

  async reject(
    authCtx: AuthContext,
    claimId: string,
    input: RejectBankTransferClaimInput,
    reqCtx: RequestContext,
  ): Promise<StaffBankTransferClaimDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const guardianId = await withTenant(authCtx.schoolId, async (db) => {
      await db.$queryRaw`SELECT id FROM bank_transfer_claims WHERE school_id = ${authCtx.schoolId} AND id = ${claimId} FOR UPDATE`;
      const claim = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
      if (!claim || claim.schoolId !== authCtx.schoolId) throw new NotFoundError("Claim not found.");
      if (claim.status !== "PENDING") {
        throw new ConflictError("BANK_TRANSFER_CLAIM_NOT_PENDING", "This claim has already been decided.");
      }
      await db.bankTransferClaim.update({
        where: { id: claim.id },
        data: {
          status: "REJECTED",
          decidedAt: new Date(),
          decidedBy: authCtx.userId,
          rejectReason: input.reasonCode,
          rejectNote: input.note ?? null,
          allowResubmission: input.allowResubmission,
        },
      });
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT_REJECT,
          entityType: "bank_transfer_claim",
          entityId: claim.id,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            invoiceId: claim.invoiceId,
            reasonCode: input.reasonCode,
            allowResubmission: input.allowResubmission,
            claimedKobo: claim.claimedKobo,
          },
        },
      });
      return claim.guardianId;
    });
    try {
      if (guardianId) await this.events?.bankTransferRejected({ schoolId: authCtx.schoolId, guardianId, claimId });
    } catch (err) {
      this.logger.warn(`Rejection notification for claim ${claimId} failed; the decision stands. ${String(err)}`);
    }
    return this.detail(authCtx, claimId);
  }

  // ─── Receipt retry ────────────────────────────────────────────────────────

  async retryReceipt(
    authCtx: AuthContext,
    claimId: string,
  ): Promise<{ receiptIssued: boolean; receiptNumber: string | null }> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const claim = await withTenant(authCtx.schoolId, (db) =>
      db.bankTransferClaim.findUnique({ where: { id: claimId }, select: { schoolId: true, status: true, paymentId: true, appliedKobo: true } }),
    );
    if (!claim || claim.schoolId !== authCtx.schoolId) throw new NotFoundError("Claim not found.");
    if (claim.status !== "APPROVED" || !claim.paymentId) {
      throw new ConflictError("BANK_TRANSFER_CLAIM_NOT_PENDING", "Only an approved claim has a receipt.");
    }
    if (!claim.appliedKobo) {
      throw new ConflictError("RECEIPT_NOT_AVAILABLE", "These funds were received and are awaiting invoice allocation.");
    }
    // Idempotent: issueReceiptFor re-checks under a row lock and returns the
    // existing receipt when there is one, so a repeat never numbers a second.
    const issued = await this.payments.tryIssueReceipt(authCtx.schoolId, claim.paymentId);
    return { receiptIssued: issued !== null, receiptNumber: issued?.receiptNumber ?? null };
  }

  // ─── Hydration ────────────────────────────────────────────────────────────

  private async hydrate(db: PrismaClient, schoolId: string, rows: ClaimRow[]): Promise<StaffBankTransferClaimDto[]> {
    if (rows.length === 0) return [];
    const [checkouts, students, guardians, invoices, payments, school] = await Promise.all([
      db.bankTransferCheckout.findMany({ where: { schoolId, id: { in: [...new Set(rows.map((r) => r.checkoutId))] } } }),
      db.student.findMany({
        where: { schoolId, id: { in: [...new Set(rows.map((r) => r.studentId))] } },
        select: { id: true, firstName: true, lastName: true, admissionNumber: true },
      }),
      db.guardian.findMany({
        where: { schoolId, id: { in: [...new Set(rows.map((r) => r.guardianId).filter((id): id is string => !!id))] } },
        select: { id: true, firstName: true, lastName: true },
      }),
      db.invoice.findMany({
        where: { schoolId, id: { in: [...new Set(rows.map((r) => r.invoiceId))] } },
        select: { id: true, status: true, totalDue: true, totalPaid: true },
      }),
      db.payment.findMany({
        where: { schoolId, id: { in: rows.map((r) => r.paymentId).filter((id): id is string => !!id) } },
        select: { id: true, receiptNumber: true, receiptUrl: true, status: true },
      }),
      db.school.findUniqueOrThrow({
        where: { id: schoolId },
        select: { bankName: true, bankAccountName: true, bankAccountNumber: true },
      }),
    ]);
    const current = completeDestination(school);
    const currentFp = current ? destinationFingerprint(current) : null;
    const byId = <T extends { id: string }>(list: T[]) => new Map(list.map((x) => [x.id, x]));
    const checkoutMap = byId(checkouts);
    const studentMap = byId(students);
    const guardianMap = byId(guardians);
    const invoiceMap = byId(invoices);
    const paymentMap = byId(payments);

    const out: StaffBankTransferClaimDto[] = [];
    for (const row of rows) {
      const checkout = checkoutMap.get(row.checkoutId)!;
      const student = studentMap.get(row.studentId);
      const guardian = row.guardianId ? guardianMap.get(row.guardianId) : undefined;
      const invoice = invoiceMap.get(row.invoiceId);
      const invoiceBalance = invoice ? Math.max(0, invoice.totalDue - invoice.totalPaid) : 0;
      const target =
        row.installmentId && invoice
          ? ((await installmentOutstanding(db, schoolId, row.invoiceId, row.installmentId, invoice.totalPaid)) ?? 0)
          : invoiceBalance;
      const payment = row.paymentId ? paymentMap.get(row.paymentId) : undefined;

      // Possible duplicate: the parent's own reference matches another claim's
      // approved bank id or an existing manual bank-transfer payment.
      let possibleDuplicate = false;
      if (row.status === "PENDING" && row.bankReference) {
        const norm = normalizeBankTransactionId(row.bankReference);
        const hit = await db.$queryRaw<{ id: string }[]>`
          SELECT id FROM bank_transfer_claims
            WHERE school_id = ${schoolId} AND status = 'APPROVED' AND bank_txn_norm = ${norm}
          UNION ALL
          SELECT id FROM payments
            WHERE school_id = ${schoolId} AND method = 'BANK_TRANSFER' AND status = 'SUCCESS'
              AND reference IS NOT NULL AND upper(regexp_replace(reference, '[[:space:]]+', '', 'g')) = ${norm}
          LIMIT 1`;
        possibleDuplicate = hit.length > 0;
      }

      out.push({
        id: row.id,
        status: row.status as StaffBankTransferClaimDto["status"],
        invoiceId: row.invoiceId,
        installmentId: row.installmentId,
        studentId: row.studentId,
        studentName: student ? `${student.firstName} ${student.lastName}` : "",
        admissionNumber: student?.admissionNumber ?? "",
        guardianName: guardian ? `${guardian.firstName} ${guardian.lastName}` : "",
        referenceCode: checkout.referenceCode,
        claimedKobo: row.claimedKobo,
        payerName: row.payerName,
        transferredAt: row.transferredAt.toISOString(),
        bankReference: row.bankReference,
        hasProof: row.proofExt !== null,
        proofMime: row.proofMime,
        proofStatus: row.proofStatus as StaffBankTransferClaimDto["proofStatus"],
        viaPublicLink: row.publicLinkId !== null,
        paidToPreviousAccount: row.paidToPreviousAccount,
        destination: { bankName: checkout.bankName, accountName: checkout.accountName, accountNumber: checkout.accountNumber },
        destinationChanged: currentFp !== checkout.destinationFingerprint || checkout.supersededAt !== null,
        invoiceStatus: invoice?.status ?? "UNKNOWN",
        invoiceBalanceKobo: invoiceBalance,
        targetBalanceKobo: target,
        possibleDuplicate,
        submittedAt: row.createdAt.toISOString(),
        resubmissionOf: row.resubmissionOf,
        decision: row.decidedAt
          ? {
              decidedAt: row.decidedAt.toISOString(),
              decidedBy: row.decidedBy ?? "",
              verifiedKobo: row.verifiedKobo,
              appliedKobo: row.appliedKobo,
              unappliedKobo: row.verifiedKobo !== null && row.appliedKobo !== null ? row.verifiedKobo - row.appliedKobo : null,
              bankTransactionId: row.bankTxnId,
              bankCreditedAt: row.bankCreditedAt ? row.bankCreditedAt.toISOString() : null,
              paymentId: row.paymentId,
              paymentStatus: payment?.status ?? null,
              receiptNumber: payment?.receiptNumber ?? null,
              receiptIssued: !!payment?.receiptNumber && !!payment?.receiptUrl,
              rejectReasonCode: row.status === "REJECTED" ? (row.rejectReason as BankTransferRejectReason | null) : null,
              rejectNote: row.status === "REJECTED" ? row.rejectNote : null,
            }
          : null,
      });
    }
    return out;
  }
}
