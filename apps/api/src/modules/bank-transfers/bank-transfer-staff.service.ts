import { Injectable, Logger, Optional } from "@nestjs/common";

import { Prisma, type PrismaClient, withTenant } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type ApproveBankTransferClaimResultDto,
  type ApproveBankTransferClaimV12Input,
  type BankTransferDecisionEvidenceDto,
  type BankTransferPendingCountsDto,
  type BankTransferPendingSummaryDto,
  type BankTransferDuplicateRecordDto,
  type BankTransferDuplicateReviewInput,
  type BankTransferDuplicateReviewResultDto,
  type BankTransferProofUrlDto,
  type BankTransferRejectReason,
  type BankTransferUnappliedDisposition,
  type ListBankTransferClaimsInput,
  type PaginatedStaffBankTransferClaimsDto,
  type RejectBankTransferClaimInput,
  type RepointBankTransferClaimInput,
  type RepointBankTransferClaimResultDto,
  type StaffBankTransferClaimDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { StorageService } from "../../common/storage/storage.service.js";
import { EventNotifierService } from "../notifications/event-notifier.service.js";
import { installmentOutstanding } from "../payments/installment-progress.js";
import { PaymentsService } from "../payments/payments.service.js";
import { UnappliedFundsService } from "../payments/unapplied-funds.service.js";
import { ProofScanService } from "./proof-scan.service.js";
import {
  classifyIdentifier,
  completeDestination,
  destinationFingerprint,
  normalizeBankTransactionId,
  type IdentifierKind,
} from "./bank-transfer-destination.js";
import type { ClaimRow } from "./bank-transfer-mappers.js";
import { pendingClaimsSummary, pendingCountsByInvoice } from "./pending-claims.js";

const AUDIT_APPROVE = "bank-transfer.claim.approve";
const AUDIT_REJECT = "bank-transfer.claim.reject";
const AUDIT_PROOF_VIEW = "bank-transfer.proof.view";
const PROOF_URL_TTL_SECONDS = 5 * 60;
const MAX_CREDIT_FUTURE_MS = 10 * 60_000;
// "Near in time" for the evidence-based duplicate review: any same-amount credit within 24 h, or the same
// payer paying the same amount within 72 h. Equal monthly instalments from one parent are NOT flagged.
const DUPLICATE_WINDOW_MS = 24 * 3_600_000;
const SAME_PAYER_WINDOW_MS = 72 * 3_600_000;

interface ResolvedIdentifier {
  raw: string | null;
  norm: string | null;
  kind: IdentifierKind;
  source: "STATEMENT" | "PARENT_REFERENCE" | null;
}

/** What identifies the credit: the statement id the officer typed, the parent's own reference, or nothing. */
function resolveIdentifier(
  input: { bankTransactionId?: string | undefined; useParentReference?: boolean | undefined },
  parentReference: string | null,
): ResolvedIdentifier {
  const raw = input.bankTransactionId?.trim() || (input.useParentReference ? parentReference?.trim() || null : null);
  if (!raw) return { raw: null, norm: null, kind: "NONE", source: null };
  const { kind, norm } = classifyIdentifier(raw);
  return { raw, norm, kind, source: input.bankTransactionId?.trim() ? "STATEMENT" : "PARENT_REFERENCE" };
}

/** A coarse, non-sensitive description of a unique violation for the log (never values). */
function constraintClass(error: unknown): string {
  const meta = (error as { meta?: { target?: unknown; driverAdapterError?: { cause?: { constraint?: string } } } }).meta;
  const raw = meta?.driverAdapterError?.cause?.constraint ?? (Array.isArray(meta?.target) ? meta.target.join(",") : typeof meta?.target === "string" ? meta.target : "unknown");
  return String(raw).replace(/[^A-Za-z0-9_,.-]/g, "").slice(0, 80);
}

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
    // PR #605 phase 2, §6 — the shared re-apply primitive, used by repoint().
    // Optional so hand-built instances in older specs keep working; repoint()
    // refuses cleanly when it is absent.
    @Optional() private readonly unapplied?: UnappliedFundsService,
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

  async summary(authCtx: AuthContext): Promise<BankTransferPendingSummaryDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, (db) => pendingClaimsSummary(db as PrismaClient, authCtx.schoolId));
  }

  async pendingCounts(authCtx: AuthContext, invoiceIds: string[]): Promise<BankTransferPendingCountsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => ({
      counts: await pendingCountsByInvoice(db as PrismaClient, authCtx.schoolId, invoiceIds),
    }));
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
  //
  // v1.2 (issue #581). The officer confirms a credit the school's bank statement
  // shows. A bank transaction id is OPTIONAL; what changes is the EVIDENCE the
  // approval needs (docs/direct-bank-transfer-api.md §14):
  //   BANK_REFERENCE (specific id)  → unique per school; a repeat is a hard conflict that returns
  //                                    the existing record and posts nothing.
  //   WEAK_REFERENCE / NONE         → statement verification + an evidence review of same-amount
  //                                    credits nearby; the officer confirms it is a separate credit.
  // Two approvals that could be the same credit are serialised by an advisory lock, so the second
  // one always sees the first.

  async approve(
    authCtx: AuthContext,
    claimId: string,
    input: ApproveBankTransferClaimV12Input,
    reqCtx: RequestContext,
  ): Promise<ApproveBankTransferClaimResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const creditedAt = new Date(input.bankCreditedAt);
    if (creditedAt.getTime() > Date.now() + MAX_CREDIT_FUTURE_MS) {
      throw new ValidationError("INVALID_CREDIT_TIME", "The bank credit time cannot be in the future.");
    }

    let outcome: {
      paymentId: string;
      replayed: boolean;
      applied: number;
      unapplied: number;
      invoiceStatus: string;
      unappliedDisposition?: BankTransferUnappliedDisposition;
      appliedToInvoiceId?: string | null;
    };
    try {
      outcome = await withTenant(authCtx.schoolId, (db) => this.approveInTransaction(db as PrismaClient, authCtx, claimId, input, creditedAt, reqCtx));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // A unique index fired. Say WHICH kind of conflict it really was, from the data, never from the error code alone.
      throw await this.classifyUniqueViolation(authCtx.schoolId, claimId, input, e);
    }

    // After the commit, and never able to undo it: the receipt and the family's
    // notification. A failure here leaves the posting intact; the receipt is
    // retried automatically (receipt-retry.service.ts) and by hand.
    if (outcome.applied > 0) await this.payments.tryIssueReceipt(authCtx.schoolId, outcome.paymentId);
    // C6 §2.6: the parent is told whenever money was received — including when
    // it could not be applied and is held for a replacement or a refund. The
    // notification itself is generic ("a payment has been recorded"); the
    // claim detail says where the money stands. Previously nobody was told.
    if (!outcome.replayed) {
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
      receiptIssued: claim.decision?.receiptIssued ?? false,
      receiptNumber: claim.decision?.receiptNumber ?? null,
      replayed: outcome.replayed,
      unappliedDisposition: outcome.unappliedDisposition,
      appliedToInvoiceId: outcome.appliedToInvoiceId ?? null,
    };
  }

  private async approveInTransaction(
    db: PrismaClient,
    authCtx: AuthContext,
    claimId: string,
    input: ApproveBankTransferClaimV12Input,
    creditedAt: Date,
    reqCtx: RequestContext,
  ): Promise<{
    paymentId: string;
    replayed: boolean;
    applied: number;
    unapplied: number;
    invoiceStatus: string;
    unappliedDisposition?: BankTransferUnappliedDisposition;
    appliedToInvoiceId?: string | null;
  }> {
    // Lock order is always claim → (advisory credit locks) → invoice, so concurrent
    // approvals serialise without deadlocking.
    await db.$queryRaw`SELECT id FROM bank_transfer_claims WHERE school_id = ${authCtx.schoolId} AND id = ${claimId} FOR UPDATE`;
    const claim = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
    if (!claim || claim.schoolId !== authCtx.schoolId) throw new NotFoundError("Claim not found.");

    const identifier = resolveIdentifier(input, claim.bankReference);

    if (claim.status === "APPROVED") {
      // Idempotent replay: the SAME confirmation (same figures, same
      // identifier, SAME requested allocation target) returns the original
      // result. A replay that adds, drops or changes applyToInvoiceId is a
      // different instruction and must never silently substitute the
      // original target or outcome (PR #605 finding 1). The original
      // requested target is read from the approval audit row — payment.
      // invoiceId is mutable via repoint and cannot prove what was asked.
      const storedId = claim.bankTxnId ? normalizeBankTransactionId(claim.bankTxnId) : null;
      const sameId = (identifier.raw ? normalizeBankTransactionId(identifier.raw) : null) === storedId;
      const approveAudit = await db.auditLog.findFirst({
        where: { schoolId: authCtx.schoolId, action: AUDIT_APPROVE, entityType: "bank_transfer_claim", entityId: claim.id },
        orderBy: { createdAt: "asc" },
        select: { metadata: true },
      });
      const originalTarget =
        approveAudit && typeof approveAudit.metadata === "object" && approveAudit.metadata !== null
          ? ((approveAudit.metadata as Record<string, unknown>).applyToInvoiceId as string | null | undefined) ?? null
          : null;
      const same =
        claim.verifiedKobo === input.verifiedAmountKobo &&
        claim.bankCreditedAt?.getTime() === creditedAt.getTime() &&
        sameId &&
        (input.applyToInvoiceId ?? null) === originalTarget;
      if (!same || !claim.paymentId) {
        // Already posted: say where, never post again.
        throw new ConflictError("BANK_TRANSFER_CLAIM_NOT_PENDING", "This claim has already been decided.", {
          existing: await this.describeClaimRecord(db, authCtx.schoolId, claim.id),
        });
      }
      // Outcome from the original approval snapshot, not from wherever the
      // payment sits now: a later repoint is a separate move (visible via
      // claim.repointedToInvoiceId), not a rewrite of this approval.
      const replayApplied = claim.appliedKobo ?? 0;
      const replayUnapplied = (claim.verifiedKobo ?? 0) - replayApplied;
      const allocationInvoiceId = originalTarget ?? claim.invoiceId;
      const inv = await db.invoice.findUniqueOrThrow({ where: { id: allocationInvoiceId }, select: { status: true } });
      return {
        paymentId: claim.paymentId,
        replayed: true,
        applied: replayApplied,
        unapplied: replayUnapplied,
        invoiceStatus: inv.status,
        unappliedDisposition: originalTarget
          ? "APPLIED_TO_REPLACEMENT"
          : replayUnapplied > 0
            ? "HELD_FOR_REPLACEMENT"
            : undefined,
        appliedToInvoiceId: replayApplied > 0 ? allocationInvoiceId : null,
      };
    }
    if (claim.status !== "PENDING") {
      throw new ConflictError("BANK_TRANSFER_CLAIM_NOT_PENDING", "This claim has already been decided.");
    }
    if (input.useParentReference && !claim.bankReference) {
      throw new ValidationError("BANK_TRANSFER_PARENT_REFERENCE_MISSING", "The parent did not give a reference to use.");
    }
    // Without an identifier the officer read off the statement, they must say they checked the statement.
    if (identifier.source !== "STATEMENT" && !input.statementVerified) {
      throw new ConflictError(
        "BANK_TRANSFER_STATEMENT_VERIFICATION_REQUIRED",
        "Open the school's bank statement, find this credit, and confirm you checked it.",
      );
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

    // Serialise approvals that could be the same credit, across claims and invoices.
    await this.lockCredit(db, authCtx.schoolId, input.verifiedAmountKobo, identifier.norm);

    const review = await this.reviewDuplicates(db, authCtx.schoolId, claim, input.verifiedAmountKobo, creditedAt, identifier);
    if (review.hardConflict) {
      throw new ConflictError("DUPLICATE_BANK_TRANSACTION", "This bank transaction has already been posted.", { existing: review.hardConflict });
    }
    if (review.candidates.length > 0 && !input.confirmNoDuplicate) {
      throw new ConflictError(
        "BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED",
        "Other credits of the same amount were recorded around this time. Check the statement and confirm this is a separate credit.",
        { candidates: review.candidates },
      );
    }

    // C6: approve-time target selection. The officer may send the money to a
    // replacement invoice (applyToInvoiceId) instead of the claim's own dead
    // one. The target must be the same student's live sequence-0 invoice for
    // the same term, and its balance must cover the whole verified amount —
    // a shortfall is refused here, never silently held. The target is passed
    // as the invoiceId, so allocation is computed from the locked target and
    // the posting, invoice update and claim decision still commit together.
    let targetInvoiceId: string | null = null;
    if (input.applyToInvoiceId) {
      targetInvoiceId = await this.resolveApproveTarget(db, authCtx.schoolId, claim, input.applyToInvoiceId, input.verifiedAmountKobo);
    }

    const posted = await this.payments.postVerifiedBankTransfer(db, {
      schoolId: authCtx.schoolId,
      invoiceId: targetInvoiceId ?? claim.invoiceId,
      installmentId: targetInvoiceId ? null : claim.installmentId,
      amount: input.verifiedAmountKobo,
      reference: identifier.raw,
      paidAt: creditedAt,
      recordedBy: authCtx.userId,
      idempotencyKey: `btc:${claim.id}`,
      claimId: claim.id,
      // A demanded target must take the ENTIRE verified credit, enforced
      // in the poster under the target lock; confirmUnapplied cannot
      // bypass it. Ordinary approvals keep held-unapplied handling.
      confirmUnapplied: targetInvoiceId ? false : input.confirmUnapplied,
      requireFullAllocation: targetInvoiceId !== null,
      ipAddress: reqCtx.ipAddress,
    });
    if (targetInvoiceId && posted.allocated !== input.verifiedAmountKobo) {
      // Unreachable if the poster's full-allocation guard holds; kept as
      // an invariant assert with rollback semantics.
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_NOT_PAYABLE",
        "The replacement invoice cannot take this payment. Refresh the claim and choose another target, or refund the money.",
      );
    }

    const statementVerified = identifier.source === "STATEMENT" || input.statementVerified;
    await db.bankTransferClaim.update({
      where: { id: claim.id },
      data: {
        status: "APPROVED",
        decidedAt: new Date(),
        decidedBy: authCtx.userId,
        verifiedKobo: input.verifiedAmountKobo,
        appliedKobo: posted.allocated,
        bankTxnId: identifier.raw,
        // The unique index's value exists ONLY for a specific bank reference.
        bankTxnNorm: identifier.kind === "BANK_REFERENCE" ? identifier.norm : null,
        identifierKind: identifier.kind,
        identifierSource: identifier.source,
        statementVerified,
        duplicateReview: {
          candidateIds: review.candidates.map((c) => c.claimId ?? c.paymentId),
          count: review.candidates.length,
          confirmed: review.candidates.length > 0 && input.confirmNoDuplicate,
        },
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
          applyToInvoiceId: targetInvoiceId,
          appliedToInvoiceId: targetInvoiceId ?? claim.invoiceId,
          installmentId: claim.installmentId,
          claimedKobo: claim.claimedKobo,
          verifiedKobo: input.verifiedAmountKobo,
          appliedKobo: posted.allocated,
          unappliedKobo: posted.unapplied,
          ...(posted.creditGrantedKobo > 0 ? { creditGrantedKobo: posted.creditGrantedKobo } : {}),
          // An officer changing the figure the parent gave is a decision
          // worth finding later without diffing two numbers.
          amountCorrected: claim.claimedKobo !== input.verifiedAmountKobo,
          destinationChanged,
          destinationChangeAcknowledged: destinationChanged && input.acknowledgeDestinationChange,
          confirmedUnapplied: posted.unapplied > 0 || posted.creditGrantedKobo > 0,
          // v1.2 evidence: how the credit was identified and what was confirmed.
          identifierKind: identifier.kind,
          identifierSource: identifier.source,
          statementVerified,
          duplicateCandidatesShown: review.candidates.length,
          duplicateReviewConfirmed: review.candidates.length > 0 && input.confirmNoDuplicate,
          bankTransactionId: identifier.kind === "BANK_REFERENCE" ? identifier.norm : null,
        },
      },
    });
    const disposition: BankTransferUnappliedDisposition | undefined = targetInvoiceId
      ? "APPLIED_TO_REPLACEMENT"
      : posted.creditGrantedKobo > 0 && posted.unapplied === 0
        ? "HELD_AS_CREDIT"
        : posted.unapplied > 0
          ? "HELD_FOR_REPLACEMENT"
          : undefined;
    return {
      paymentId: posted.payment.id,
      replayed: false,
      applied: posted.allocated,
      unapplied: posted.unapplied,
      invoiceStatus: posted.invoiceStatus,
      unappliedDisposition: disposition,
      appliedToInvoiceId: posted.allocated > 0 ? (targetInvoiceId ?? claim.invoiceId) : null,
    };
  }

  /**
   * Validate an approve-time replacement target (C6). Returns the target id.
   * Same school is enforced by the tenant transaction; same student, same
   * term and sequence 0 make it the claim invoice's replacement; a payable
   * status and a balance covering the verified amount make it able to take
   * the money. Each failure names itself so the UI can say exactly why.
   */
  private async resolveApproveTarget(
    db: PrismaClient,
    schoolId: string,
    claim: { invoiceId: string; studentId: string },
    targetId: string,
    verifiedKobo: number,
  ): Promise<string> {
    // Lock the target BEFORE validating it (lock order claim → advisory →
    // invoice, as everywhere else): validation then reads committed-fresh
    // balance/status and competitors queue behind this approval. The
    // poster's full-allocation guard remains the invariant under the lock.
    await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${schoolId} AND id = ${targetId} FOR UPDATE`;
    const [source, target] = await Promise.all([
      db.invoice.findFirst({ where: { id: claim.invoiceId, schoolId }, select: { termId: true, status: true } }),
      db.invoice.findFirst({
        where: { id: targetId, schoolId },
        select: { id: true, studentId: true, termId: true, sequence: true, status: true, totalDue: true, totalPaid: true },
      }),
    ]);
    if (!target || target.studentId !== claim.studentId) {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_MISMATCH",
        "The replacement invoice is not this student's invoice.",
      );
    }
    // Precedence: a dead target is NOT_PAYABLE whatever its term — the
    // officer chose an invoice that cannot take payments. A live target in
    // the wrong term is a MISMATCH. (Same order as the §6 primitive.)
    if (target.status === "DRAFT" || target.status === "CANCELLED" || target.status === "REFUNDED") {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_NOT_PAYABLE",
        "The replacement invoice cannot take payments.",
      );
    }
    // Contract (v1-2): a live source invoice cannot be bypassed by naming
    // a different target — the money belongs to the bill the parent was
    // shown unless that bill is dead.
    if (
      source &&
      target &&
      target.id !== claim.invoiceId &&
      source.status !== "DRAFT" &&
      source.status !== "CANCELLED" &&
      source.status !== "REFUNDED"
    ) {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_MISMATCH",
        "The claim's invoice is still live; approve against it or cancel it first.",
      );
    }
    if (!source || target.termId !== source.termId || target.sequence !== 0) {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_MISMATCH",
        "The replacement invoice is not this student's term invoice for the same term.",
      );
    }
    if (target.totalDue - target.totalPaid < verifiedKobo) {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_INSUFFICIENT_BALANCE",
        "The replacement invoice has less outstanding than the verified amount. Choose another invoice or refund the difference.",
      );
    }
    return target.id;
  }

  // ─── Re-point (C6) ────────────────────────────────────────────────────────
  //
  // Move a claim's HELD funds onto a replacement invoice, through the shared
  // §6 primitive. Only a fully unapplied approval can be re-pointed, and only
  // in full: a partially applied payment, or a target that cannot take the
  // whole verified amount, is refused (BANK_TRANSFER_REPOINT_PARTIAL) — the
  // officer re-points in full or refunds. A repeat of an already re-pointed
  // claim returns the original result (replayed: true) instead of moving
  // money twice. The parent is notified after the commit; the receipt is
  // issued (or retried) exactly as for an approval.

  async repoint(
    authCtx: AuthContext,
    claimId: string,
    input: RepointBankTransferClaimInput,
    reqCtx: RequestContext,
  ): Promise<RepointBankTransferClaimResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    if (!this.unapplied) {
      throw new ConflictError("BANK_TRANSFER_REPOINT_UNAVAILABLE", "Re-pointing is not available on this server.");
    }
    const outcome = await withTenant(authCtx.schoolId, async (db) => {
      await db.$queryRaw`SELECT id FROM bank_transfer_claims WHERE school_id = ${authCtx.schoolId} AND id = ${claimId} FOR UPDATE`;
      const claim = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
      if (!claim || claim.schoolId !== authCtx.schoolId) throw new NotFoundError("Claim not found.");
      if (claim.status !== "APPROVED" || !claim.paymentId) {
        throw new ConflictError("BANK_TRANSFER_CLAIM_NOT_PENDING", "Only an approved claim with a payment can be re-pointed.");
      }
      const payment = await db.payment.findUnique({
        where: { id: claim.paymentId },
        select: { id: true, invoiceId: true, amount: true, allocatedKobo: true, installmentId: true, status: true },
      });
      if (!payment) throw new NotFoundError("Payment not found.");
      if (payment.invoiceId === input.replacementInvoiceId) {
        // Replay only a genuinely completed full allocation. A reversed
        // payment or a partial allocation sitting on the target is not a
        // successful repoint and must not replay as one.
        if (payment.status !== "SUCCESS") {
          throw new ConflictError("PAYMENT_REVERSED", "This payment has been reversed and cannot be re-pointed.");
        }
        const applied = payment.allocatedKobo ?? payment.amount;
        if (applied !== payment.amount) {
          throw new ConflictError(
            "BANK_TRANSFER_REPOINT_PARTIAL",
            "Only part of this payment is applied to that invoice. Re-pointing the remainder is not supported — refund it instead.",
          );
        }
        return { paymentId: payment.id, appliedKobo: applied, unappliedKobo: 0, replayed: true };
      }
      if ((payment.allocatedKobo ?? payment.amount) > 0) {
        // Part of the money already landed on the source invoice; the
        // remainder is a partial re-point, which the spec refuses.
        throw new ConflictError(
          "BANK_TRANSFER_REPOINT_PARTIAL",
          "Part of this payment is already applied to the original invoice. Re-pointing the remainder is not supported — refund it instead.",
        );
      }
      const moved = await this.unapplied!.reapplyUnappliedFunds(db as PrismaClient, {
        schoolId: authCtx.schoolId,
        paymentId: payment.id,
        targetInvoiceId: input.replacementInvoiceId,
        userId: authCtx.userId,
        ipAddress: reqCtx.ipAddress,
        allowPartial: false,
        reason: input.reason,
        claimId: claim.id,
      });
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "bank-transfer.claim.repoint",
          entityType: "bank_transfer_claim",
          entityId: claim.id,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            paymentId: payment.id,
            sourceInvoiceId: moved.sourceInvoiceId,
            replacementInvoiceId: moved.appliedToInvoiceId,
            movedKobo: moved.movedKobo,
            reason: input.reason,
          },
        },
      });
      return { paymentId: payment.id, appliedKobo: moved.movedKobo, unappliedKobo: moved.remainderKobo, replayed: false };
    });

    if (outcome.appliedKobo > 0) await this.payments.tryIssueReceipt(authCtx.schoolId, outcome.paymentId);
    if (!outcome.replayed) {
      try {
        await this.events?.paymentRecorded({ schoolId: authCtx.schoolId, paymentId: outcome.paymentId });
      } catch (err) {
        this.logger.warn(`Notification for re-pointed payment ${outcome.paymentId} failed; the move stands. ${String(err)}`);
      }
    }
    const claim = await this.detail(authCtx, claimId);
    const receipt = claim.decision?.receiptNumber ?? null;
    return {
      claim,
      paymentId: outcome.paymentId,
      appliedKobo: outcome.appliedKobo,
      unappliedKobo: outcome.unappliedKobo,
      sourceInvoiceId: claim.invoiceId,
      replacementInvoiceId: input.replacementInvoiceId,
      receiptIssued: claim.decision?.receiptIssued ?? false,
      receiptNumber: receipt,
      replayed: outcome.replayed,
    };
  }

  /** Read-only preview of what approval would conclude, so the UI can show candidates before the click. */
  async duplicateReview(
    authCtx: AuthContext,
    claimId: string,
    input: BankTransferDuplicateReviewInput,
  ): Promise<BankTransferDuplicateReviewResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const claim = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
      if (!claim || claim.schoolId !== authCtx.schoolId) throw new NotFoundError("Claim not found.");
      if (input.useParentReference && !claim.bankReference) {
        throw new ValidationError("BANK_TRANSFER_PARENT_REFERENCE_MISSING", "The parent did not give a reference to use.");
      }
      const identifier = resolveIdentifier({ bankTransactionId: input.bankTransactionId, useParentReference: input.useParentReference }, claim.bankReference);
      const review = await this.reviewDuplicates(db as PrismaClient, authCtx.schoolId, claim, input.verifiedAmountKobo, new Date(input.bankCreditedAt), identifier);
      return {
        identifierKind: identifier.kind,
        identifierSource: identifier.source,
        hardConflict: review.hardConflict,
        candidates: review.candidates,
        requiresStatementVerification: identifier.source !== "STATEMENT",
        requiresConfirmNoDuplicate: review.candidates.length > 0,
      };
    });
  }

  /**
   * pg advisory transaction locks. EVERY approval of a given amount in a school takes the same lock, whatever
   * credit time the officer typed. The duplicate review looks for candidates with the same amount inside a
   * 24 h / 72 h window, so two approvals that could see each other as candidates always share this lock —
   * a lock keyed on the credit's minute (v1.2's first cut) let "10:00" and "10:07" slip past each other.
   * Approvals of different amounts do not contend. A specific identifier also takes its own lock (a repeat of
   * it, even at another amount, must serialise). Keys are sorted so lock order is the same for everyone.
   */
  private async lockCredit(db: PrismaClient, schoolId: string, amount: number, norm: string | null): Promise<void> {
    const keys = [`${schoolId}:credit-amount:${amount}`, ...(norm ? [`${schoolId}:bank:${norm}`] : [])].sort();
    for (const key of keys) await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }

  /**
   * The duplicate review (docs/direct-bank-transfer-api.md §14).
   *
   * HARD conflict: a SPECIFIC identifier already on an APPROVED claim or a confirmed manual BANK_TRANSFER payment.
   *
   * CANDIDATES (need `confirmNoDuplicate`): other credits in this school with the same amount within 24 h, or the same
   * payer and amount within 72 h. Who counts as a candidate depends on what THIS approval can prove:
   *   - no / generic identifier → every such credit, whatever it carries;
   *   - a specific identifier   → only credits that carry NO specific identifier of their own. A credit approved earlier
   *     without a bank id could be this very credit; one with a DIFFERENT specific id provably is not.
   * (So approving with an id after an id-less approval of the same money is caught, in either order.)
   */
  private async reviewDuplicates(
    db: PrismaClient,
    schoolId: string,
    claim: { id: string; payerName: string },
    amount: number,
    creditedAt: Date,
    identifier: ResolvedIdentifier,
  ): Promise<{ hardConflict: BankTransferDuplicateRecordDto | null; candidates: BankTransferDuplicateRecordDto[] }> {
    const specific = identifier.kind === "BANK_REFERENCE" && !!identifier.norm;
    if (specific) {
      const byClaim = await db.bankTransferClaim.findFirst({
        where: { schoolId, status: "APPROVED", bankTxnNorm: identifier.norm, NOT: { id: claim.id } },
        select: { id: true },
      });
      if (byClaim) return { hardConflict: await this.describeClaimRecord(db, schoolId, byClaim.id, ["IDENTIFIER"]), candidates: [] };
      const manual = await db.$queryRaw<{ id: string }[]>`
        SELECT id FROM payments
         WHERE school_id = ${schoolId} AND method = 'BANK_TRANSFER' AND status = 'SUCCESS'
           AND reference IS NOT NULL AND upper(regexp_replace(reference, '[[:space:]]+', '', 'g')) = ${identifier.norm}
         LIMIT 1`;
      if (manual[0]) return { hardConflict: await this.describePaymentRecord(db, schoolId, manual[0].id, ["IDENTIFIER"]), candidates: [] };
    }

    const from = new Date(creditedAt.getTime() - DUPLICATE_WINDOW_MS);
    const to = new Date(creditedAt.getTime() + DUPLICATE_WINDOW_MS);
    const payerFrom = new Date(creditedAt.getTime() - SAME_PAYER_WINDOW_MS);
    const payerTo = new Date(creditedAt.getTime() + SAME_PAYER_WINDOW_MS);
    const claims = await db.bankTransferClaim.findMany({
      where: {
        schoolId,
        status: "APPROVED",
        verifiedKobo: amount,
        NOT: { id: claim.id },
        // With a specific id of our own, an earlier credit that carries a specific id (necessarily another one) is ruled out.
        ...(specific ? { bankTxnNorm: null } : {}),
        OR: [
          { bankCreditedAt: { gte: from, lte: to } },
          { payerName: { equals: claim.payerName, mode: "insensitive" }, bankCreditedAt: { gte: payerFrom, lte: payerTo } },
        ],
      },
      select: { id: true, bankCreditedAt: true, payerName: true },
      orderBy: { bankCreditedAt: "desc" },
      take: 10,
    });
    const out: BankTransferDuplicateRecordDto[] = [];
    for (const c of claims) {
      const near = !!c.bankCreditedAt && c.bankCreditedAt >= from && c.bankCreditedAt <= to;
      const samePayer = c.payerName.trim().toLowerCase() === claim.payerName.trim().toLowerCase();
      const matchedOn: BankTransferDuplicateRecordDto["matchedOn"] = [...(near ? (["AMOUNT_AND_TIME"] as const) : []), ...(samePayer ? (["PAYER_AND_AMOUNT"] as const) : [])];
      out.push(await this.describeClaimRecord(db, schoolId, c.id, matchedOn));
    }
    // Confirmed BANK_TRANSFER payments that did not come from a claim (recorded by hand).
    const payments = await db.$queryRaw<{ id: string; reference: string | null }[]>`
      SELECT p.id, p.reference FROM payments p
       WHERE p.school_id = ${schoolId} AND p.method = 'BANK_TRANSFER' AND p.status = 'SUCCESS' AND p.amount = ${amount}
         AND COALESCE(p.paid_at, p.created_at) BETWEEN ${from} AND ${to}
         AND NOT EXISTS (SELECT 1 FROM bank_transfer_claims c WHERE c.school_id = ${schoolId} AND c.payment_id = p.id)
       ORDER BY COALESCE(p.paid_at, p.created_at) DESC
       LIMIT 10`;
    for (const p of payments) {
      if (out.length >= 10) break;
      // A manual payment with its own specific reference is a different credit from ours (same id would be the hard conflict above).
      if (specific && classifyIdentifier(p.reference).kind === "BANK_REFERENCE") continue;
      out.push(await this.describePaymentRecord(db, schoolId, p.id, ["AMOUNT_AND_TIME"]));
    }
    return { hardConflict: null, candidates: out.slice(0, 10) };
  }

  private async describeClaimRecord(
    db: PrismaClient,
    schoolId: string,
    claimId: string,
    matchedOn: BankTransferDuplicateRecordDto["matchedOn"] = ["IDENTIFIER"],
  ): Promise<BankTransferDuplicateRecordDto> {
    const c = await db.bankTransferClaim.findUniqueOrThrow({ where: { id: claimId } });
    const ctx = await this.studentContext(db, schoolId, c.studentId);
    const payment = c.paymentId
      ? await db.payment.findUnique({ where: { id: c.paymentId }, select: { receiptNumber: true } })
      : null;
    return {
      kind: "CLAIM",
      claimId: c.id,
      paymentId: c.paymentId,
      invoiceId: c.invoiceId,
      ...ctx,
      amountKobo: c.verifiedKobo ?? c.claimedKobo,
      creditedAt: c.bankCreditedAt ? c.bankCreditedAt.toISOString() : null,
      method: "BANK_TRANSFER",
      receiptNumber: payment?.receiptNumber ?? null,
      matchedOn,
    };
  }

  private async describePaymentRecord(
    db: PrismaClient,
    schoolId: string,
    paymentId: string,
    matchedOn: BankTransferDuplicateRecordDto["matchedOn"],
  ): Promise<BankTransferDuplicateRecordDto> {
    const p = await db.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { id: true, invoiceId: true, studentId: true, amount: true, method: true, paidAt: true, createdAt: true, receiptNumber: true },
    });
    const claim = await db.bankTransferClaim.findFirst({ where: { paymentId: p.id }, select: { id: true } });
    return {
      kind: claim ? "CLAIM" : "PAYMENT",
      claimId: claim?.id ?? null,
      paymentId: p.id,
      invoiceId: p.invoiceId,
      ...(await this.studentContext(db, schoolId, p.studentId)),
      amountKobo: p.amount,
      creditedAt: (p.paidAt ?? p.createdAt).toISOString(),
      method: p.method,
      receiptNumber: p.receiptNumber,
      matchedOn,
    };
  }

  private async studentContext(db: PrismaClient, schoolId: string, studentId: string) {
    const s = await db.student.findFirst({ where: { id: studentId, schoolId }, select: { firstName: true, lastName: true, admissionNumber: true } });
    return { studentName: s ? `${s.firstName} ${s.lastName}` : "", admissionNumber: s?.admissionNumber ?? "" };
  }

  /**
   * A unique index fired inside approval. Decide from the DATA what really happened, in a fresh transaction:
   *  - this claim is now APPROVED with these figures → a concurrent identical approval won: not an error;
   *  - a specific identifier is already on another approved claim → the genuine duplicate, with its record;
   *  - anything else → an unrelated conflict: nothing posted, refresh and retry. The constraint class is logged.
   */
  private async classifyUniqueViolation(schoolId: string, claimId: string, input: ApproveBankTransferClaimV12Input, error: unknown): Promise<Error> {
    this.logger.warn(`Unique violation during bank transfer approval (school ${schoolId}, claim ${claimId}): ${constraintClass(error)}`);
    try {
      return await withTenant(schoolId, async (db) => {
        const claim = await db.bankTransferClaim.findUnique({ where: { id: claimId } });
        if (claim?.status === "APPROVED") {
          return new ConflictError("BANK_TRANSFER_CLAIM_NOT_PENDING", "This claim was approved a moment ago. Refresh to see it.", {
            existing: await this.describeClaimRecord(db as PrismaClient, schoolId, claim.id, ["IDENTIFIER"]),
          });
        }
        const identifier = resolveIdentifier(input, claim?.bankReference ?? null);
        if (identifier.kind === "BANK_REFERENCE" && identifier.norm) {
          const other = await db.bankTransferClaim.findFirst({ where: { schoolId, status: "APPROVED", bankTxnNorm: identifier.norm }, select: { id: true } });
          if (other) {
            return new ConflictError("DUPLICATE_BANK_TRANSACTION", "This bank transaction has already been posted.", {
              existing: await this.describeClaimRecord(db as PrismaClient, schoolId, other.id, ["IDENTIFIER"]),
            });
          }
        }
        return new ConflictError("BANK_TRANSFER_APPROVAL_CONFLICT", "Nothing was posted because another change conflicted with this one. Refresh the claim and try again.");
      });
    } catch {
      return new ConflictError("BANK_TRANSFER_APPROVAL_CONFLICT", "Nothing was posted because another change conflicted with this one. Refresh the claim and try again.");
    }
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
        // invoiceId: where the money actually landed — the claim's invoice, or
        // the replacement it was re-pointed to (C6).
        select: { id: true, invoiceId: true, receiptNumber: true, receiptUrl: true, status: true },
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
    const creditRows = payments.length
      ? await db.studentCreditEntry.groupBy({
          by: ["sourcePaymentId"],
          where: {
            schoolId, kind: { in: ["GRANT", "REVERSE_GRANT"] },
            sourcePaymentId: { in: payments.map((payment) => payment.id) },
          },
          _sum: { amountKobo: true },
        })
      : [];
    const creditByPayment = new Map(
      creditRows.filter((row) => row.sourcePaymentId)
        .map((row) => [row.sourcePaymentId!, Math.max(0, row._sum.amountKobo ?? 0)]),
    );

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
        invoiceWithdrawn: invoice?.status === "CANCELLED" || invoice?.status === "DRAFT",
        repointedToInvoiceId: payment && payment.invoiceId !== row.invoiceId ? payment.invoiceId : null,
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
              unappliedKobo: row.verifiedKobo !== null && row.appliedKobo !== null
                ? Math.max(0, row.verifiedKobo - row.appliedKobo - (row.paymentId ? creditByPayment.get(row.paymentId) ?? 0 : 0))
                : null,
              ...((row.paymentId ? creditByPayment.get(row.paymentId) ?? 0 : 0) > 0
                ? { creditGrantedKobo: creditByPayment.get(row.paymentId!) }
                : {}),
              bankTransactionId: row.bankTxnId,
              bankCreditedAt: row.bankCreditedAt ? row.bankCreditedAt.toISOString() : null,
              paymentId: row.paymentId,
              paymentStatus: payment?.status ?? null,
              receiptNumber: payment?.receiptNumber ?? null,
              receiptIssued: !!payment?.receiptNumber && !!payment?.receiptUrl,
              rejectReasonCode: row.status === "REJECTED" ? (row.rejectReason as BankTransferRejectReason | null) : null,
              rejectNote: row.status === "REJECTED" ? row.rejectNote : null,
              evidence: row.status === "APPROVED" ? evidenceOf(row) : null,
            }
          : null,
      });
    }
    return out;
  }
}

function evidenceOf(row: ClaimRow): BankTransferDecisionEvidenceDto {
  const review = (row.duplicateReview ?? {}) as { count?: number; confirmed?: boolean };
  return {
    // A claim approved by v1.1 has no kind but always a specific, officer-typed identifier.
    identifierKind: (row.identifierKind ?? (row.bankTxnNorm ? "BANK_REFERENCE" : "NONE")) as BankTransferDecisionEvidenceDto["identifierKind"],
    identifierSource: (row.identifierSource ?? (row.bankTxnNorm ? "STATEMENT" : null)) as BankTransferDecisionEvidenceDto["identifierSource"],
    statementVerified: row.statementVerified || (row.identifierKind === null && !!row.bankTxnNorm),
    duplicateCandidatesReviewed: review.count ?? 0,
    duplicateReviewConfirmed: review.confirmed === true,
  };
}
