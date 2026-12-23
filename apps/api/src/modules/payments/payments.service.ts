import { Injectable, Logger, Optional } from "@nestjs/common";

import { Prisma, type PrismaClient, withTenant } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  type InitPaystackPaymentInput,
  type InvoiceStatus,
  type ListPaymentsInput,
  type ListReceiptsInput,
  type ReceiptListResponse,
  type ReissueReceiptResultDto,
  type ManualPaymentResultDto,
  type PaginatedPaymentsDto,
  type PaymentDto,
  type PaymentPurpose,
  type PaymentMethod,
  type PaymentReceiptUrlDto,
  type PaymentStatus,
  type PaystackInitResponseDto,
  type PaystackWebhookEvent,
  type RecordManualPaymentInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertFinanceOption } from "../../common/auth/finance-visibility.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { PaystackService } from "../../common/paystack/paystack.service.js";
import { StorageService } from "../../common/storage/storage.service.js";
import {
  ARCHIVE_CLAIM_PREFIX,
  PaymentLinkInvalidationService,
} from "../invoices/payment-link-invalidation.service.js";
import { PaymentPlanService } from "./payment-plan.service.js";
import { installmentOutstanding } from "./installment-progress.js";
import { invoiceAllocatedTotal } from "./payment-invoice-allocations.js";
import { computeInvoiceStatus } from "./invoice-status.js";
import { StudentCreditService } from "./student-credit.service.js";
import { issueReceipt, loadReceiptLogo } from "./receipt.js";
import { classifyReceiptError, deriveReceiptState } from "./receipt-state.js";
import { EventNotifierService } from "../notifications/event-notifier.service.js";
import { PaymentConfirmationService } from "./payment-confirmation.service.js";
import { Sentry } from "../../observability/sentry";
import { normalizeBankTransactionId } from "../bank-transfers/bank-transfer-destination.js";

const RECEIPT_URL_TTL_SECONDS = 15 * 60; // 15 minutes

const AUDIT_RECORD = "payment.record";
const AUDIT_RECEIPT_REISSUE = "payment.receipt-reissue";

// Branded receipts: opening, listing and re-issuing check the owner/admin/
// bursar ROLE on top of payment.read / payment.record, so a custom role ever
// granted payment.read still cannot issue receipts. Written as literal arrays
// at each call: rbac-two-gate-conformance.spec.ts reads them from source.
const AUDIT_PAYSTACK_CONFIRM = "payment.paystack-confirm";
const AUDIT_PAYSTACK_FAILED = "payment.paystack-failed";
const AUDIT_PAYSTACK_OVERPAYMENT = "payment.paystack-overpayment";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asUuid(value: unknown): string | null {
  return typeof value === "string" && UUID_RE.test(value) ? value : null;
}

// ---------------------------------------------------------------------------
// One Paystack checkout per invoice at a time (docs/deferred.md, "Double-
// PENDING overpayment").
//
// Each init checks the balance as it stands, but money only lands at the
// webhook. Two checkouts opened on the same invoice (a parent and the bursar,
// or two parents) can both be paid, and the second pushes the invoice past
// what it owes. So BOTH init paths, staff (initPaystack) and guardian
// (PortalPaymentsService.initiate), refuse a new checkout while one is live.
//
// The window bounds "live": nothing ever moves an abandoned checkout off
// PENDING (Paystack sends charge.failed only for a declined attempt, not for
// a closed tab), so without it one abandoned checkout would block the invoice
// for good. It is deliberately generous relative to Paystack's own page life.
//
// This narrows the race; it cannot close it (a checkout older than the
// window can still be paid, and the bursar can record cash while a parent is
// mid-checkout). applyPaystackSuccess is the backstop: see its step 5.
// ---------------------------------------------------------------------------
export const GUARDIAN_CHECKOUT_KEY_PREFIX = "guardian-checkout:";

function recoverableCheckout(payment: { publicCheckoutLinkId?: string | null; idempotencyKey?: string | null }) {
  return !!payment.publicCheckoutLinkId || !!payment.idempotencyKey?.startsWith(GUARDIAN_CHECKOUT_KEY_PREFIX);
}

export const PAYSTACK_IN_FLIGHT_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

export async function assertNoPaystackInFlight(
  db: Pick<PrismaClient, "payment">,
  invoiceId: string,
  now: Date = new Date(),
): Promise<void> {
  const live = await db.payment.findFirst({
    where: {
      invoiceId,
      method: "PAYSTACK",
      status: "PENDING",
      createdAt: { gt: new Date(now.getTime() - PAYSTACK_IN_FLIGHT_WINDOW_MS) },
    },
    select: { id: true },
  });
  if (live) {
    throw new ConflictError(
      "PAYMENT_ALREADY_IN_PROGRESS",
      "A payment for this invoice is already in progress. Wait for it to complete, or try again in a few minutes.",
    );
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

export { computeInvoiceStatus } from "./invoice-status.js";

// Parses a Paystack reference of the form "PSK-{schoolId}-{paymentId}" (77 chars).
// Returns null for any string that does not match the exact structure.
// Exported so the spec can test it directly.
export function parsePaystackReference(
  ref: string,
): { schoolId: string; paymentId: string } | null {
  if (!ref.startsWith("PSK-")) return null;
  const rest = ref.slice(4); // "{schoolId}-{paymentId}", 73 chars
  if (rest.length !== 73) return null;
  const schoolId = rest.slice(0, 36);
  const paymentId = rest.slice(37); // skip separator "-"
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRe.test(schoolId) || !uuidRe.test(paymentId)) return null;
  return { schoolId, paymentId };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function formatKoboForMessage(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
}

// Row shape returned by Prisma for the payments table.
type PaymentRow = {
  installmentId?: string | null;
  purpose?: string | null;
  id: string;
  schoolId: string;
  invoiceId: string | null;
  studentId: string;
  amount: number;
  allocatedKobo?: number | null;
  method: string;
  status: string;
  paystackReference: string | null;
  paystackData: unknown;
  reference: string | null;
  receiptNumber: string | null;
  receiptUrl: string | null;
  receiptAttempts?: number;
  receiptLastErrorClass?: string | null;
  recordedBy: string | null;
  paidAt: Date | null;
  idempotencyKey: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// A unique violation. Under FORCE RLS the P2002 target is not reported, so
// this cannot say WHICH constraint fired; recordManual only consults it when
// the request carried an idempotency key, and then re-reads by that key — the
// re-read, not this check, is what decides a replay.
function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

// Minimal payment shape needed by the Paystack apply helpers.
type PaymentCore = {
  installmentId?: string | null;
  purpose?: string | null;
  id: string;
  schoolId: string;
  invoiceId: string | null;
  studentId: string;
  amount: number;
  method: string;
};

function toDto(row: PaymentRow): PaymentDto {
  return {
    id: row.id,
    schoolId: row.schoolId,
    invoiceId: row.invoiceId,
    purpose: (row.purpose === "WALLET" ? "WALLET" : "INVOICE") as PaymentPurpose,
    installmentId: row.installmentId ?? null,
    studentId: row.studentId,
    amount: row.amount,
    ...(row.allocatedKobo == null ? {} : { allocatedKobo: row.allocatedKobo, unappliedKobo: row.amount - row.allocatedKobo }),
    method: row.method as PaymentMethod,
    status: row.status as PaymentStatus,
    paystackReference: row.paystackReference,
    reference: row.reference,
    receiptUrl: row.receiptUrl,
    ...deriveReceiptState(row), // receiptNumber + receiptStatus + attempts + coarse error class
    recordedBy: row.recordedBy,
    paidAt: row.paidAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly storage: StorageService,
    private readonly paystack: PaystackService,
    private readonly paymentPlan: PaymentPlanService,
    @Optional() private readonly paymentLinkInvalidation?: PaymentLinkInvalidationService,
    // Optional so the many specs that construct this service directly keep
    // working: a missing notifier means no notification, never a failed
    // payment — the same contract as the rest of this path (N7).
    @Optional() private readonly events?: EventNotifierService,
    // The family's confirmation of an online payment (email + push), sent once
    // whichever success path saw it first. Optional for the same reason.
    @Optional() private readonly confirmations?: PaymentConfirmationService,
    // Student credit excess hooks (docs/modules/student-credit.md). Optional
    // for direct-construction specs; Nest provides it in production. Absent
    // (or switch off) = excess stays unapplied exactly as before.
    @Optional() private readonly studentCredit?: StudentCreditService,
  ) {}

  // ─── Record manual payment ────────────────────────────────────────────────

  // D37 — idempotent by client key. A request whose key this school has
  // already used returns the ORIGINAL payment (replayed: true) and writes
  // nothing: no second payment, no second audit row, no second recompute.
  // Two guards, deliberately:
  //   - the lookup below answers the ordinary retry cheaply;
  //   - the (school_id, idempotency_key) unique index answers the race, where
  //     two requests pass the lookup together. The loser's INSERT fails, its
  //     transaction rolls back whole, and it re-reads the winner's row.
  // A key reused for a DIFFERENT payment is a 409, never a silent success —
  // replaying the wrong payment would tell the bursar cash was recorded when
  // it was not.
  async recordManual(
    authCtx: AuthContext,
    dto: RecordManualPaymentInput,
    reqCtx: { ipAddress: string | null; userAgent?: string | null },
  ): Promise<ManualPaymentResultDto> {
    if (dto.idempotencyKey) {
      const prior = await this.findByIdempotencyKey(authCtx.schoolId, dto.idempotencyKey);
      if (prior) return this.replay(authCtx.schoolId, prior, dto);
    }

    let result: ManualPaymentResultDto;
    try {
      result = await this.recordManualOnce(authCtx, dto, reqCtx);
    } catch (e) {
      if (dto.idempotencyKey && isUniqueViolation(e)) {
        const prior = await this.findByIdempotencyKey(authCtx.schoolId, dto.idempotencyKey);
        if (prior) return this.replay(authCtx.schoolId, prior, dto);
      }
      throw e;
    }
    if (result.replayed) return result;
    await this.paymentLinkInvalidation?.archivePending(authCtx.schoolId, dto.invoiceId);
    const receipt = await this.tryIssueReceipt(authCtx.schoolId, result.id);
    // The family hears about money received (N1), after the payment stands.
    await this.events?.paymentRecorded({ schoolId: authCtx.schoolId, paymentId: result.id });
    return { ...result, ...(receipt ?? {}), replayed: false };
  }

  private findByIdempotencyKey(schoolId: string, key: string): Promise<PaymentRow | null> {
    return withTenant(schoolId, (db) =>
      db.payment.findUnique({
        where: { schoolId_idempotencyKey: { schoolId, idempotencyKey: key } },
      }) as Promise<PaymentRow | null>,
    );
  }

  private async replay(
    schoolId: string, prior: PaymentRow, dto: RecordManualPaymentInput, db?: PrismaClient,
  ): Promise<ManualPaymentResultDto> {
    const same =
      prior.invoiceId === dto.invoiceId &&
      (prior.installmentId ?? null) === (dto.installmentId ?? null) &&
      prior.amount === dto.amount &&
      prior.method === dto.method &&
      (prior.reference ?? null) === (dto.reference ?? null) &&
      prior.paidAt !== null &&
      prior.paidAt.getTime() === new Date(dto.paidAt).getTime();
    if (!same) {
      throw new ConflictError(
        "IDEMPOTENCY_KEY_REUSED",
        "This payment form was already used to record a different payment. Start a new payment.",
      );
    }
    this.logger.log(`Manual payment replayed for key on payment ${prior.id}; nothing new recorded.`);
    // Excess granted as credit is not unapplied money; report both plainly.
    const granted = db
      ? await netCreditGranted(db, schoolId, prior.id)
      : await withTenant(schoolId, (tx) => netCreditGranted(tx, schoolId, prior.id));
    return {
      ...toDto(prior),
      ...(prior.allocatedKobo == null ? {} : { unappliedKobo: Math.max(0, prior.amount - prior.allocatedKobo - granted) }),
      ...(granted > 0 ? { creditGrantedKobo: granted } : {}),
      replayed: true,
    };
  }

  private async recordManualOnce(
    authCtx: AuthContext,
    dto: RecordManualPaymentInput,
    reqCtx: { ipAddress: string | null; userAgent?: string | null },
  ): Promise<ManualPaymentResultDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      // Student credit: with confirmCredit, take the student lock before the
      // invoice lock (global lock order) when the switch is on.
      let creditEnabled = false;
      if (dto.confirmCredit && this.studentCredit) {
        const target = await db.invoice.findFirst({
          where: { id: dto.invoiceId, schoolId: authCtx.schoolId }, select: { studentId: true },
        });
        if (target) creditEnabled = await this.studentCredit.prepareExcess(db, authCtx.schoolId, target.studentId);
      }
      await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${authCtx.schoolId} AND id = ${dto.invoiceId} FOR UPDATE`;
      if (dto.idempotencyKey) {
        const prior = await db.payment.findUnique({
          where: { schoolId_idempotencyKey: { schoolId: authCtx.schoolId, idempotencyKey: dto.idempotencyKey } },
        });
        if (prior) return this.replay(authCtx.schoolId, prior as PaymentRow, dto, db);
      }
      // Direct Bank Transfer: a bank transaction id the school has already
      // confirmed through a parent's claim must not be posted a second time by
      // hand. Only consults ids the claims flow has approved; nothing about
      // existing manual recording changes.
      if (dto.method === "BANK_TRANSFER" && dto.reference) {
        const taken = await db.bankTransferClaim.findFirst({
          where: { schoolId: authCtx.schoolId, status: "APPROVED", bankTxnNorm: normalizeBankTransactionId(dto.reference) },
          select: { id: true },
        });
        if (taken) {
          throw new ConflictError(
            "DUPLICATE_BANK_TRANSACTION",
            "This bank transaction has already been confirmed and posted from a parent's transfer claim.",
          );
        }
      }
      // 1. Load invoice — RLS ensures school_id matches; double-check to be explicit.
      const invoice = await db.invoice.findUnique({
        where: { id: dto.invoiceId },
        select: { id: true, schoolId: true, studentId: true, status: true, totalDue: true, totalPaid: true },
      });
      if (!invoice || invoice.schoolId !== authCtx.schoolId) {
        throw new NotFoundError("Invoice not found.");
      }
      if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED") {
        throw new ConflictError(
          "INVOICE_NOT_PAYABLE",
          `Invoice cannot accept payments in status ${invoice.status}.`,
        );
      }

      // 2. Overpayment guard — REJECT (D1), unless the bursar explicitly
      // confirms the excess is held as student credit (confirmCredit) and
      // the school's student-credit switch is on. Remaining = totalDue −
      // totalPaid; an instalment target caps allocation the same way.
      const invoiceBalance = invoice.totalDue - invoice.totalPaid;
      const targetBalance = dto.installmentId
        ? await installmentOutstanding(db, authCtx.schoolId, dto.invoiceId, dto.installmentId, invoice.totalPaid)
        : invoiceBalance;
      if (targetBalance === null) throw new NotFoundError("Instalment not found.");
      const remaining = Math.max(0, Math.min(invoiceBalance, targetBalance));
      let allocated = dto.amount;
      let creditExcess = 0;
      if (dto.amount > remaining) {
        if (!dto.confirmCredit) {
          throw new ConflictError(
            "PAYMENT_WOULD_EXCEED_BALANCE",
            `Payment of ${formatKoboForMessage(dto.amount)} would exceed the outstanding balance of ${formatKoboForMessage(remaining)}.`,
          );
        }
        if (!creditEnabled) {
          throw new ConflictError(
            "STUDENT_CREDIT_DISABLED",
            "Student credit balances are switched off for this school, so the excess cannot be held as credit. Record the outstanding balance or less.",
          );
        }
        allocated = remaining;
        creditExcess = dto.amount - remaining;
      }

      // 3. Create payment row. Status is SUCCESS (D3 — manual = confirmed-in-hand).
      const payment = await db.payment.create({
        data: {
          schoolId: authCtx.schoolId,
          invoiceId: dto.invoiceId,
          studentId: invoice.studentId,
          amount: dto.amount,
          ...(creditExcess > 0 ? { allocatedKobo: allocated } : {}),
          installmentId: dto.installmentId,
          method: dto.method,
          status: "SUCCESS",
          reference: dto.reference ?? null,
          recordedBy: authCtx.userId,
          paidAt: new Date(dto.paidAt),
          idempotencyKey: dto.idempotencyKey ?? null,
        },
      });

      if (creditExcess > 0) {
        await this.studentCredit!.grantExcessIfEnabled(db, {
          schoolId: authCtx.schoolId, studentId: invoice.studentId, paymentId: payment.id,
          amountKobo: creditExcess, actorUserId: authCtx.userId, ipAddress: reqCtx.ipAddress,
        });
      }

      // 4. Recompute totalPaid from all SUCCESS rows (D2 — idempotent, self-heals on
      //    the next write if this invoice update below fails).
      const newTotalPaid = await invoiceAllocatedTotal(db, authCtx.schoolId, dto.invoiceId);
      const newStatus = computeInvoiceStatus(newTotalPaid, invoice.totalDue);

      // 5. Update invoice. Sequential write — no wrapping transaction by design.
      //    A crash between steps 3 and 5 leaves the payment row created but the
      //    invoice totalPaid stale. The recompute in step 4 is idempotent:
      //    the next payment write re-derives the correct total and repairs the
      //    status. Acceptable for pilot-scale concurrency.
      await db.invoice.update({
        where: { id: dto.invoiceId },
        data: { totalPaid: newTotalPaid, status: newStatus },
      });

      // 6. The receipt is NOT issued here — see issueReceiptFor. A receipt
      //    problem must never refuse cash that was received.

      // 8. Audit log — goes through withTenant so FORCE RLS is satisfied.
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT_RECORD,
          entityType: "payment",
          entityId: payment.id,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            invoiceId: dto.invoiceId,
            amount: dto.amount,
            installmentId: dto.installmentId,
            method: dto.method,
            ...(creditExcess > 0 ? { allocatedKobo: allocated, creditGrantedKobo: creditExcess } : {}),
            newInvoiceStatus: newStatus,
            newTotalPaid,
          },
        },
      });

      // 9. Update installment paid flags if an installment plan exists.
      await this.paymentPlan.recomputeInstallmentsPaid(db, dto.invoiceId, newTotalPaid);
      await this.paymentLinkInvalidation?.markForArchive(
        db,
        authCtx.schoolId,
        dto.invoiceId,
        undefined,
        dto.installmentId,
      );

      return {
        ...toDto(payment as PaymentRow),
        ...(creditExcess > 0 ? { unappliedKobo: 0, creditGrantedKobo: creditExcess } : {}),
        replayed: false,
      };
    });
  }

  // ─── Post a bank credit a finance officer has verified ─────────────────────

  // Direct Bank Transfer's one money-moving step (issue #577). Runs INSIDE the
  // caller's tenant transaction, so the claim's APPROVED state, this payment,
  // the invoice update and the audit rows commit together or not at all.
  //
  // It is the manual-payment path with the two differences a verified bank
  // credit needs, and nothing else:
  //   * it never refuses real money. recordManual rejects an overpayment; here
  //     the credit has already reached the school's account, so whatever the
  //     invoice cannot take is kept as UNAPPLIED funds (allocatedKobo <
  //     amount) in the reconciliation queue, exactly as a Paystack payment
  //     that outruns its invoice is. The officer must say so explicitly
  //     (confirmUnapplied) before any money is held unapplied.
  //   * allocation is decided from the LOCKED invoice at this moment, so a
  //     Paystack payment or a manual receipt that landed since the parent
  //     transferred is already counted: the funds are never double-allocated.
  //
  // `idempotencyKey` rides the existing (school, key) unique index: a second
  // posting for the same claim fails at INSERT and rolls the caller's
  // transaction back whole.
  async postVerifiedBankTransfer(
    db: PrismaClient,
    input: {
      schoolId: string;
      invoiceId: string;
      installmentId: string | null;
      amount: number;
      /** The bank's identifier when there is one; null when the credit has none. Never invented. */
      reference: string | null;
      paidAt: Date;
      recordedBy: string;
      idempotencyKey: string;
      claimId: string;
      confirmUnapplied: boolean;
      /**
       * Explicit replacement allocation (PR #605 finding 1): the officer
       * selected this invoice to receive the ENTIRE verified credit.
       * Enforced here, under the invoice lock, against the fresh balance —
       * a concurrent payment that shrank the balance after pre-lock
       * validation makes the whole approval fail atomically. Not
       * bypassable by confirmUnapplied. Ordinary approvals (no explicit
       * target) keep the held-unapplied behaviour unchanged.
       */
      requireFullAllocation?: boolean;
      ipAddress: string | null;
    },
  ): Promise<{ payment: PaymentRow; allocated: number; unapplied: number; creditGrantedKobo: number; invoiceStatus: InvoiceStatus; totalPaid: number }> {
    // Student credit: student lock before invoice lock when the switch is on.
    let creditEnabled = false;
    if (this.studentCredit) {
      const target = await db.invoice.findFirst({
        where: { id: input.invoiceId, schoolId: input.schoolId }, select: { studentId: true },
      });
      if (target) creditEnabled = await this.studentCredit.prepareExcess(db, input.schoolId, target.studentId);
    }
    await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${input.schoolId} AND id = ${input.invoiceId} FOR UPDATE`;
    const invoice = await db.invoice.findUnique({
      where: { id: input.invoiceId },
      select: { id: true, schoolId: true, studentId: true, status: true, totalDue: true, totalPaid: true },
    });
    if (!invoice || invoice.schoolId !== input.schoolId) throw new NotFoundError("Invoice not found.");

    const closed = invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED";
    const invoiceBalance = Math.max(0, invoice.totalDue - invoice.totalPaid);
    const targetBalance = input.installmentId
      ? ((await installmentOutstanding(db, input.schoolId, input.invoiceId, input.installmentId, invoice.totalPaid)) ?? 0)
      : invoiceBalance;
    const allocated = closed ? 0 : Math.min(input.amount, targetBalance, invoiceBalance);
    const unapplied = input.amount - allocated;
    if (input.requireFullAllocation && unapplied > 0) {
      throw new ConflictError(
        closed ? "BANK_TRANSFER_TARGET_NOT_PAYABLE" : "BANK_TRANSFER_TARGET_INSUFFICIENT_BALANCE",
        closed
          ? "The replacement invoice cannot take this payment. Refresh the claim and choose another target, or refund the money."
          : "The replacement invoice has less outstanding than the verified amount. Choose another invoice or refund the difference.",
        {
          verifiedKobo: input.amount,
          appliedKobo: allocated,
          unappliedKobo: unapplied,
          invoiceStatus: invoice.status,
          targetInvoiceId: input.invoiceId,
        },
      );
    }
    if (unapplied > 0 && !input.confirmUnapplied) {
      throw new ConflictError(
        "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED",
        `${formatKoboForMessage(unapplied)} of this transfer cannot be applied to the invoice.`,
        { verifiedKobo: input.amount, appliedKobo: allocated, unappliedKobo: unapplied, invoiceStatus: invoice.status },
      );
    }

    const payment = await db.payment.create({
      data: {
        schoolId: input.schoolId,
        invoiceId: input.invoiceId,
        studentId: invoice.studentId,
        amount: input.amount,
        allocatedKobo: allocated,
        installmentId: input.installmentId,
        method: "BANK_TRANSFER",
        status: "SUCCESS",
        reference: input.reference,
        recordedBy: input.recordedBy,
        paidAt: input.paidAt,
        idempotencyKey: input.idempotencyKey,
      },
    });

    let totalPaid = invoice.totalPaid;
    let invoiceStatus = invoice.status as InvoiceStatus;
    if (allocated > 0) {
      totalPaid = await invoiceAllocatedTotal(db, input.schoolId, input.invoiceId);
      invoiceStatus = computeInvoiceStatus(totalPaid, invoice.totalDue);
      await db.invoice.update({ where: { id: input.invoiceId }, data: { totalPaid, status: invoiceStatus } });
      await this.paymentPlan.recomputeInstallmentsPaid(db, input.invoiceId, totalPaid);
      await this.paymentLinkInvalidation?.markForArchive(db, input.schoolId, input.invoiceId, undefined, input.installmentId);
    }

    // Surplus becomes student credit when the switch is on (no exception —
    // the money has a home); flag off keeps the reconciliation queue.
    let creditGrantedKobo = 0;
    if (unapplied > 0 && creditEnabled && this.studentCredit) {
      const grant = await this.studentCredit.grantExcessIfEnabled(db, {
        schoolId: input.schoolId, studentId: invoice.studentId, paymentId: payment.id,
        amountKobo: unapplied, actorUserId: input.recordedBy, ipAddress: input.ipAddress,
      });
      if (grant) creditGrantedKobo = unapplied;
    }
    if (unapplied > 0 && creditGrantedKobo === 0) {
      await recordPaystackException(
        db,
        input.schoolId,
        input.invoiceId,
        `BTX-${payment.id}`,
        closed ? "CLOSED_INVOICE" : input.installmentId ? "INSTALLMENT_OVERPAYMENT" : "INVOICE_OVERPAYMENT",
        input.amount,
        input.amount,
        "NGN",
        unapplied,
      );
    }
    const remainingUnapplied = unapplied - creditGrantedKobo;

    await db.auditLog.create({
      data: {
        schoolId: input.schoolId,
        userId: input.recordedBy,
        action: AUDIT_RECORD,
        entityType: "payment",
        entityId: payment.id,
        ipAddress: input.ipAddress,
        metadata: {
          source: "bank-transfer-claim",
          claimId: input.claimId,
          invoiceId: input.invoiceId,
          amount: input.amount,
          allocatedKobo: allocated,
          unappliedKobo: remainingUnapplied,
          ...(creditGrantedKobo > 0 ? { creditGrantedKobo } : {}),
          installmentId: input.installmentId,
          method: "BANK_TRANSFER",
          newInvoiceStatus: invoiceStatus,
          newTotalPaid: totalPaid,
        },
      },
    });

    return { payment: payment as PaymentRow, allocated, unapplied: remainingUnapplied, creditGrantedKobo, invoiceStatus, totalPaid };
  }

  // ─── Initiate Paystack payment ─────────────────────────────────────────────

  async initPaystack(
    authCtx: AuthContext,
    dto: InitPaystackPaymentInput,
  ): Promise<PaystackInitResponseDto> {
    // Phase 1: validate and create PENDING payment row (short DB transaction).
    const { paymentId, customerEmail, subaccountCode } = await withTenant(authCtx.schoolId, async (db) => {
      await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${authCtx.schoolId} AND id = ${dto.invoiceId} FOR UPDATE`;
      const invoice = await db.invoice.findUnique({
        where: { id: dto.invoiceId },
        select: { id: true, schoolId: true, studentId: true, status: true, totalDue: true, totalPaid: true },
      });
      if (!invoice || invoice.schoolId !== authCtx.schoolId) {
        throw new NotFoundError("Invoice not found.");
      }
      if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED") {
        throw new ConflictError(
          "INVOICE_NOT_PAYABLE",
          `Invoice cannot accept payments in status ${invoice.status}.`,
        );
      }

      // Paystack subaccount routing (compressed plan-first, 2026-07-31) —
      // server-side gate, not just a hidden UI button. A manual-only school
      // (the default for every school) must reject this at the API layer;
      // checked before creating the PENDING payment row so a disabled school
      // doesn't accumulate doomed rows.
      const school = await db.school.findUnique({
        where: { id: authCtx.schoolId },
        select: { paystackPaymentsEnabled: true, paystackSubaccountCode: true },
      });
      if (!school?.paystackPaymentsEnabled || !school.paystackSubaccountCode) {
        throw new ConflictError(
          "PAYSTACK_NOT_ENABLED",
          "Paystack payments are not enabled for this school. Use a manual payment method (cash, POS, or bank transfer) instead.",
        );
      }

      const remaining = invoice.totalDue - invoice.totalPaid;
      if (dto.amount > remaining) {
        throw new ConflictError(
          "PAYMENT_WOULD_EXCEED_BALANCE",
          `Payment of ${formatKoboForMessage(dto.amount)} would exceed the outstanding balance of ${formatKoboForMessage(remaining)}.`,
        );
      }

      // A parent may already be paying this invoice from the portal or app.
      await assertNoPaystackInFlight(db, dto.invoiceId);

      // Resolve customer email: primary guardian's email or synthetic fallback.
      // We do NOT send any student PII to Paystack — just a routing email.
      const guardianLink = await db.studentGuardian.findFirst({
        where: { studentId: invoice.studentId, isPrimary: true },
        select: { guardian: { select: { email: true } } },
      });

      const payment = await db.payment.create({
        data: {
          schoolId: authCtx.schoolId,
          invoiceId: dto.invoiceId,
          studentId: invoice.studentId,
          amount: dto.amount,
          method: "PAYSTACK",
          status: "PENDING",
          recordedBy: authCtx.userId,
        },
        select: { id: true },
      });

      // Synthetic email uses payment.id so it is stable across retries.
      const resolvedEmail =
        guardianLink?.guardian?.email ?? `noreply-${payment.id.slice(0, 8)}@schoolkit.ng`;

      return {
        paymentId: payment.id,
        customerEmail: resolvedEmail,
        subaccountCode: school.paystackSubaccountCode,
      };
    });

    // Phase 2: call Paystack API (outside DB transaction — avoids holding a
    // connection open during a network call).
    const paystackReference = `PSK-${authCtx.schoolId}-${paymentId}`;
    let initData: { authorization_url: string };
    try {
      initData = await this.paystack.initializeTransaction({
        amount: dto.amount,
        email: customerEmail,
        reference: paystackReference,
        subaccount: subaccountCode,
      });
    } catch (err) {
      // Paystack API failed — mark the PENDING row as FAILED so it does not linger.
      await withTenant(authCtx.schoolId, (db) =>
        db.payment.update({ where: { id: paymentId }, data: { status: "FAILED" } }),
      );
      throw err;
    }

    // Phase 3: persist the Paystack reference onto the payment row.
    await withTenant(authCtx.schoolId, (db) =>
      db.payment.update({ where: { id: paymentId }, data: { paystackReference } }),
    );

    return {
      authorizationUrl: initData.authorization_url,
      reference: paystackReference,
      paymentId,
    };
  }

  // ─── Handle Paystack webhook ───────────────────────────────────────────────

  async handleWebhook(event: PaystackWebhookEvent): Promise<void> {
    const { event: eventType, data } = event;

    if (eventType !== "charge.success" && eventType !== "charge.failed") {
      return; // silently ignore events we don't handle
    }

    const parsed = parsePaystackReference(data.reference);
    if (!parsed) {
      this.logger.warn(`Webhook: unrecognized reference format: ${data.reference}`);
      return;
    }
    const { schoolId, paymentId } = parsed;

    let balanceChanged = false;
    let succeeded = false;
    await withTenant(schoolId, async (db) => {
      const payment = await db.payment.findUnique({
        where: { id: paymentId },
        select: {
          id: true,
          schoolId: true,
          invoiceId: true,
          purpose: true,
          studentId: true,
          installmentId: true,
          amount: true,
          method: true,
          paystackReference: true,
          publicCheckoutLinkId: true,
          idempotencyKey: true,
          status: true,
        },
      });

      if (!payment || payment.schoolId !== schoolId) {
        this.logger.warn(`Webhook: payment ${paymentId} not found for school ${schoolId}`);
        return;
      }

      // Idempotency: terminal rows are never re-processed.
      if (
        payment.status === "SUCCESS" ||
        (payment.status === "FAILED" && !(recoverableCheckout(payment) && eventType === "charge.success")) ||
        payment.status === "REVERSED"
      ) {
        this.logger.log(
          `Webhook: payment ${paymentId} already terminal (${payment.status}), skipping`,
        );
        return;
      }

      if (eventType === "charge.success") {
        const paidAt = data.paid_at ? new Date(data.paid_at) : new Date();
        succeeded = await this.applyPaystackSuccess(db, payment, data as Record<string, unknown>, paidAt);
        if (succeeded && payment.invoiceId) {
          await this.paymentLinkInvalidation?.markForArchive(db, schoolId, payment.invoiceId, undefined, payment.installmentId);
          balanceChanged = true;
        }
      } else {
        await this.applyPaystackFailed(db, payment);
      }
    });
    if (balanceChanged) {
      await this.paymentLinkInvalidation?.archivePending(schoolId);
    }
    if (succeeded) {
      await this.tryIssueReceipt(schoolId, paymentId);
      await this.confirmations?.onlinePaymentSucceeded(schoolId, paymentId);
    }
  }

  async handlePaymentRequestWebhook(event: PaystackWebhookEvent): Promise<void> {
    if (event.event !== "paymentrequest.success") return;
    const metadata = asRecord(event.data.metadata);
    const schoolId = asUuid(metadata?.schoolId);
    const linkId = asUuid(metadata?.schoolKitPaymentLinkId);
    const invoiceId = asUuid(metadata?.invoiceId);
    if (!schoolId || !linkId || !invoiceId) {
      this.logger.error("Payment Request webhook rejected: invalid correlation metadata");
      return;
    }

    const link = await withTenant(schoolId, (db) =>
      db.paymentLink.findUnique({ where: { id: linkId } }),
    );
    if (
      !link ||
      link.schoolId !== schoolId ||
      link.invoiceId !== invoiceId ||
      !link.requestCode ||
      !link.requestId ||
      !link.paystackCustomerCode ||
      !["LIVE", "ARCHIVE_PENDING", "ARCHIVED", "PAID"].includes(link.status)
    ) {
      this.logger.error("Payment Request webhook rejected: stored link correlation failed");
      return;
    }

    const providerEvent = asRecord(event.data);
    const eventTransaction = asRecord(event.data.transaction);
    const hinted = typeof eventTransaction?.reference === "string" ? eventTransaction.reference : undefined;
    let reference: string | undefined;
    let expectedSplit: string | null = null;

    // Paystack documents that archive can hide a request from Verify.
    // On an archived link, use the authenticated request identity and
    // independently verify the nested transaction before recording funds.
    if (link.archivedAt && hinted && Number.isSafeInteger(providerEvent?.id) &&
        BigInt(providerEvent!.id as number) === link.requestId && providerEvent?.request_code === link.requestCode) {
      reference = hinted;
      const school = await withTenant(schoolId, (db) => db.school.findUnique({
        where: { id: schoolId }, select: { paystackSplitCode: true },
      }));
      expectedSplit = school?.paystackSplitCode ?? null;
    } else {
      const request = await this.paystack.getPaymentRequest(link.requestCode);
      const requestMetadata = request.metadata;
      if (
        BigInt(request.id) !== link.requestId ||
        request.request_code !== link.requestCode ||
        request.amount !== link.amount ||
        request.currency !== link.currency ||
        request.status !== "success" ||
        request.split_code === null ||
        request.customer.customer_code !== link.paystackCustomerCode ||
        requestMetadata?.schoolId !== schoolId ||
        requestMetadata?.invoiceId !== invoiceId ||
        requestMetadata?.schoolKitPaymentLinkId !== linkId
      ) {
        throw new Error("Paystack payment request correlation could not be verified.");
      }
      expectedSplit = request.split_code;
      reference = request.transactions?.find((transaction) => transaction.status === "success" &&
        (hinted === undefined || transaction.reference === hinted))?.reference;
    }
    if (!reference) {
      if (hinted) await withTenant(schoolId, (db) =>
        recordPaystackException(db, schoolId, invoiceId, hinted, "REQUEST_TRANSACTION_UNBOUND", link.amount, null, null));
      throw new Error("Paystack payment request transaction could not be bound.");
    }
    const transaction = await this.paystack.verifyTransaction(reference);
    if (
      transaction.status !== "success" ||
      transaction.reference !== reference ||
      transaction.amount !== link.amount ||
      transaction.currency !== link.currency ||
      expectedSplit === null || transaction.split?.split_code !== expectedSplit
    ) {
      if (transaction.status === "success") await withTenant(schoolId, (db) =>
        recordPaystackException(db, schoolId, invoiceId, reference, "VERIFICATION_MISMATCH",
          link.amount, transaction.amount, transaction.currency));
      if (transaction.status !== "success") throw new Error("Paystack payment request charge is awaiting verification.");
      return;
    }

    const providerPaidAt = transaction.paid_at ? new Date(transaction.paid_at) : null;
    const paidAt = providerPaidAt && Number.isFinite(providerPaidAt.getTime()) ? providerPaidAt : null;
    const applied = await withTenant(schoolId, async (db) => {
      // Student credit: student lock before invoice lock when the switch is on.
      let creditEnabled = false;
      if (this.studentCredit) {
        const target = await db.invoice.findFirst({
          where: { id: invoiceId, schoolId }, select: { studentId: true },
        });
        if (target) creditEnabled = await this.studentCredit.prepareExcess(db, schoolId, target.studentId);
      }
      await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${schoolId} AND id = ${invoiceId} FOR UPDATE`;
      const invoice = await db.invoice.findUnique({ where: { id: invoiceId } });
      if (!invoice || invoice.schoolId !== schoolId) return null;
      const prior = await db.payment.findFirst({
        where: { schoolId, paystackReference: reference }, select: { invoiceId: true },
      });
      if (prior) {
        if (prior.invoiceId !== invoiceId) await recordPaystackException(db, schoolId, invoiceId, reference, "REFERENCE_ALLOCATED_ELSEWHERE",
          link.amount, transaction.amount, transaction.currency);
        return null;
      }
      const [currentLink] = await db.$queryRaw<{
        status: string; expires_at: Date | null; archived_at: Date | null; invalidated_at: Date | null;
      }[]>`
        SELECT status, expires_at, archived_at, invalidated_at FROM payment_links
         WHERE id = ${linkId} AND school_id = ${schoolId} AND invoice_id = ${invoiceId} FOR UPDATE`;
      if (!currentLink) return null;
      const archiveCutoff = currentLink.invalidated_at ?? currentLink.archived_at;
      const reason = !paidAt ? "PAYMENT_TIME_UNVERIFIED"
        : currentLink.expires_at && paidAt >= currentLink.expires_at ? "PAYMENT_LINK_EXPIRED"
        : (archiveCutoff && paidAt >= archiveCutoff) ||
          (!archiveCutoff && ["ARCHIVE_PENDING", "ARCHIVED"].includes(currentLink.status)) ? "PAYMENT_LINK_INVALIDATED"
        : ["DRAFT", "CANCELLED", "REFUNDED"].includes(invoice.status) ? "CLOSED_INVOICE"
        : currentLink.status === "PAID" ? "PAYMENT_LINK_ALREADY_PAID"
        : null;
      const targetBalance = link.installmentId
        ? await installmentOutstanding(db, schoolId, invoiceId, link.installmentId, invoice.totalPaid) ?? 0
        : link.amount;
      const allocated = reason ? 0 : Math.min(link.amount, targetBalance, Math.max(0, invoice.totalDue - invoice.totalPaid));
      const surplus = link.amount - allocated;
      // The exception is recorded after the payment row exists, below: when
      // student credit is on the surplus is granted as credit instead and
      // no exception is opened.
      // PAID transition under the link row lock taken above. Preserve an
      // active archival lease (ARCHIVE_CLAIM token in failure_code, with its
      // last_attempt_at ownership stamp untouched) so the holder can still
      // complete via the PAID branch; clear only ordinary failure codes.
      // Erasing the token would void Phase 10 exclusivity mid-provider-call
      // and lose the holder's completion/audit (PR #605 phase 11).
      if (!reason) await db.$executeRaw`
        UPDATE payment_links
        SET status = 'PAID', paid_at = ${paidAt}, hosted_url = NULL,
            failure_code = CASE
              WHEN starts_with(COALESCE(failure_code, ''), ${ARCHIVE_CLAIM_PREFIX})
              THEN failure_code ELSE NULL END
        WHERE id = ${linkId} AND school_id = ${schoolId} AND invoice_id = ${invoiceId}
          AND status IN ('LIVE', 'ARCHIVE_PENDING')`;

      const payment = await db.payment.create({
          data: {
            schoolId,
            invoiceId,
            studentId: invoice.studentId,
            amount: link.amount,
            installmentId: link.installmentId,
            allocatedKobo: allocated,
            method: "PAYSTACK",
            status: "SUCCESS",
            paystackReference: reference,
            paystackData: transaction as object,
            recordedBy: link.createdBy,
            paidAt,
          },
      });
      let creditGrantedKobo = 0;
      if (surplus > 0 && creditEnabled && this.studentCredit) {
        const grant = await this.studentCredit.grantExcessIfEnabled(db, {
          schoolId, studentId: invoice.studentId, paymentId: payment.id,
          amountKobo: surplus, actorUserId: null,
        });
        if (grant) creditGrantedKobo = surplus;
      }
      if (surplus > 0 && creditGrantedKobo === 0) {
        await recordPaystackException(db, schoolId, invoiceId, reference, reason ?? "INVOICE_OVERPAYMENT",
          link.amount, transaction.amount, transaction.currency, surplus);
      }
      if (allocated === 0) {
        await db.auditLog.create({
          data: {
            schoolId, userId: null, action: "payment.funds-received-unapplied",
            entityType: "payment", entityId: payment.id,
            metadata: {
              invoiceId, receivedKobo: link.amount, allocatedKobo: 0,
              reason: reason ?? "INVOICE_OVERPAYMENT",
              ...(creditGrantedKobo > 0 ? { creditGrantedKobo } : {}),
            },
          },
        });
        return { id: payment.id, allocated };
      }
      const newTotalPaid = allocated ? await invoiceAllocatedTotal(db, schoolId, invoiceId) : invoice.totalPaid;
      const newStatus = computeInvoiceStatus(newTotalPaid, invoice.totalDue);
      await db.invoice.update({
          where: { id: invoiceId },
          data: { totalPaid: newTotalPaid, status: newStatus },
      });
      await this.paymentLinkInvalidation?.markForArchive(db, schoolId, invoiceId, linkId, link.installmentId);
      await db.auditLog.createMany({
          data: [
            {
              schoolId,
              userId: null,
              action: AUDIT_PAYSTACK_CONFIRM,
              entityType: "payment",
              entityId: payment.id,
              metadata: { invoiceId, amount: link.amount, newInvoiceStatus: newStatus, newTotalPaid },
            },
            {
              schoolId,
              userId: null,
              action: "payment-link.paid",
              entityType: "payment_link",
              entityId: linkId,
              metadata: { invoiceId, paymentId: payment.id, reference },
            },
          ],
      });
      await this.paymentPlan.recomputeInstallmentsPaid(db, invoiceId, newTotalPaid);
      await this.confirmations?.queuePaidConfirmation(db, schoolId, payment.id, invoice.studentId);
      return { id: payment.id, allocated };
    });
    if (applied) {
      if (applied.allocated > 0) {
        await this.paymentLinkInvalidation?.archivePending(schoolId, invoiceId);
        await this.tryIssueReceipt(schoolId, applied.id);
      }
      await this.confirmations?.onlinePaymentSucceeded(schoolId, applied.id);
    }
  }

  // ─── Verify Paystack payment (self-heal) ───────────────────────────────────

  // Public — Phase 4 / Slice 5. "Check Paystack, apply the result if not
  // already applied," shared by BOTH the staff-facing verifyPaystack
  // (below, a thin wrapper) and PortalPaymentsService.verify. Deliberately
  // takes a plain schoolId, not an AuthContext — the guardian caller has a
  // GuardianAuthContext instead, and the cross-tenant check here (does this
  // reference actually belong to the caller's school) applies identically
  // to both; guardian-specific authorization (does THIS guardian own the
  // specific student this payment belongs to) is the caller's job, checked
  // BEFORE this method is ever called — this method has no concept of a
  // guardian at all.
  //
  // Safe to call repeatedly and concurrently for the same reference — two
  // layers, not one:
  //   1. A terminal-status short-circuit BEFORE calling Paystack at all
  //      (new in this refactor — the original single-caller version only
  //      checked terminal status AFTER the Paystack call, which was fine
  //      when this was called once per staff checkout, but wasteful now
  //      that a guardian's browser polls this up to ~8 times per payment
  //      attempt) and again after, in case status flipped in between (e.g.
  //      the webhook landed while the Paystack call was in flight).
  //   2. applyPaystackSuccess/applyPaystackFailed's own atomic
  //      updateMany({ where: { status: "PENDING" } }) guard (see those
  //      methods) — THIS is what actually closes the race window, for the
  //      case where two concurrent calls (e.g. a guardian poll and the
  //      webhook) both pass the terminal-status check above before either
  //      commits. Without it, both would re-run the receipt-generation/
  //      recompute/audit-log sequence — harmless to totalPaid (the
  //      recompute-from-rows aggregate is correct either way) but would
  //      write a duplicate audit_log row. See this slice's own concurrency
  //      test for what's actually proven, not just asserted here.
  async verifyAndApply(schoolId: string, reference: string): Promise<PaymentDto> {
    const parsed = parsePaystackReference(reference);
    if (!parsed || parsed.schoolId !== schoolId) {
      throw new NotFoundError("Payment not found.");
    }

    const existing = await withTenant(schoolId, (db) =>
      db.payment.findUnique({ where: { id: parsed.paymentId } }),
    );
    if (!existing || existing.schoolId !== schoolId) {
      throw new NotFoundError("Payment not found.");
    }
    if (existing.status === "SUCCESS" || (existing.status === "FAILED" && !recoverableCheckout(existing)) || existing.status === "REVERSED") {
      return toDto(existing as PaymentRow);
    }

    // Call Paystack verify outside a DB transaction (avoids holding connection during network I/O).
    const verifyData = await this.paystack.verifyTransaction(reference);

    let changedInvoiceId: string | undefined;
    return withTenant(schoolId, async (db) => {
      const payment = await db.payment.findUnique({
        where: { id: parsed.paymentId },
        select: {
          id: true,
          schoolId: true,
          invoiceId: true,
          purpose: true,
          studentId: true,
          installmentId: true,
          amount: true,
          method: true,
          paystackReference: true,
          publicCheckoutLinkId: true,
          idempotencyKey: true,
          status: true,
        },
      });

      if (!payment || payment.schoolId !== schoolId) {
        throw new NotFoundError("Payment not found.");
      }

      // Re-check: status may have flipped between the fast-path read above
      // and now (e.g. the webhook landed while verifyTransaction was in
      // flight).
      if (
        payment.status === "SUCCESS" ||
        (payment.status === "FAILED" && !recoverableCheckout(payment)) ||
        payment.status === "REVERSED"
      ) {
        const row = await db.payment.findUniqueOrThrow({ where: { id: payment.id } });
        return toDto(row as PaymentRow);
      }

      if (verifyData.status === "success" && verifyData.reference === reference) {
        const paidAt = verifyData.paid_at ? new Date(verifyData.paid_at) : new Date();
        const applied = await this.applyPaystackSuccess(
          db,
          payment,
          { reference, status: verifyData.status, amount: verifyData.amount, currency: verifyData.currency, paid_at: verifyData.paid_at },
          paidAt,
        );
        if (applied && payment.invoiceId) {
          await this.paymentLinkInvalidation?.markForArchive(db, schoolId, payment.invoiceId, undefined, payment.installmentId);
          changedInvoiceId = payment.invoiceId;
        }
      } else if (["failed", "abandoned"].includes(verifyData.status) && verifyData.reference === reference) {
        await this.applyPaystackFailed(db, payment);
      }

      const row = await db.payment.findUniqueOrThrow({ where: { id: payment.id } });
      return toDto(row as PaymentRow);
    }).then(async (dto) => {
      if (dto.status !== "SUCCESS") return dto;
      dto = await withTenant(schoolId, async (db) =>
        withCredit(dto, await netCreditGranted(db, schoolId, dto.id)));
      if (changedInvoiceId) await this.paymentLinkInvalidation?.archivePending(schoolId, changedInvoiceId);
      // Sent once per guardian whichever path got here first, so a poll that
      // lost the race to the webhook adds nothing.
      await this.confirmations?.onlinePaymentSucceeded(schoolId, dto.id);
      if (dto.receiptNumber) return dto;
      const receipt = await this.tryIssueReceipt(schoolId, dto.id);
      return receipt ? { ...dto, ...receipt } : dto;
    });
  }

  async verifyPaystack(authCtx: AuthContext, reference: string): Promise<PaymentDto> {
    return this.verifyAndApply(authCtx.schoolId, reference);
  }

  // ─── List payments ─────────────────────────────────────────────────────────

  async findAll(authCtx: AuthContext, input: ListPaymentsInput): Promise<PaginatedPaymentsDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const where = {
        schoolId: authCtx.schoolId,
        ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
        ...(input.studentId ? { studentId: input.studentId } : {}),
      };
      const [rows, total] = await Promise.all([
        db.payment.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (input.page - 1) * input.limit,
          take: input.limit,
        }),
        db.payment.count({ where }),
      ]);
      const granted = await netCreditGrantedByPayment(db, authCtx.schoolId, rows.map((r) => r.id));
      return {
        data: rows.map((r) => withCredit(toDto(r as PaymentRow), granted.get(r.id) ?? 0)),
        total, page: input.page, limit: input.limit,
      };
    });
  }

  // ─── Get single payment ───────────────────────────────────────────────────

  async findById(authCtx: AuthContext, id: string): Promise<PaymentDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.payment.findUnique({ where: { id } });
      if (!row || row.schoolId !== authCtx.schoolId) {
        throw new NotFoundError("Payment not found.");
      }
      return withCredit(toDto(row as PaymentRow), await netCreditGranted(db, authCtx.schoolId, row.id));
    });
  }

  // ─── Signed receipt URL ───────────────────────────────────────────────────

  async getReceiptUrl(authCtx: AuthContext, id: string): Promise<PaymentReceiptUrlDto> {
    await assertFinanceOption(authCtx, "receipts");
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.payment.findUnique({
        where: { id },
        select: { schoolId: true, receiptUrl: true },
      });
      if (!row || row.schoolId !== authCtx.schoolId) {
        throw new NotFoundError("Payment not found.");
      }
      if (!row.receiptUrl) {
        throw new ConflictError("RECEIPT_NOT_READY", "Receipt has not been generated yet.");
      }
      const url = await this.storage.signUrl(
        authCtx.schoolId,
        { kind: "payment-receipt", paymentId: id },
        RECEIPT_URL_TTL_SECONDS,
      );
      return { url, expiresAt: new Date(Date.now() + RECEIPT_URL_TTL_SECONDS * 1000) };
    });
  }

  // ─── Branded receipts: list and re-issue ─────────────────────────────────

  // GET /payments/receipts — issued receipts, newest first. Search matches the
  // student's first/last name or admission number. One query for the page
  // plus one for the students on it.
  async listReceipts(authCtx: AuthContext, query: ListReceiptsInput): Promise<ReceiptListResponse> {
    await assertFinanceOption(authCtx, "receipts");
    return withTenant(authCtx.schoolId, async (db) => {
      let studentFilter: { studentId: { in: string[] } } | Record<string, never> = {};
      if (query.search) {
        const matches = await db.student.findMany({
          where: {
            OR: [
              { firstName: { contains: query.search, mode: "insensitive" } },
              { lastName: { contains: query.search, mode: "insensitive" } },
              { admissionNumber: { contains: query.search, mode: "insensitive" } },
            ],
          },
          select: { id: true },
          take: 200,
        });
        studentFilter = { studentId: { in: matches.map((m) => m.id) } };
      }
      const rows = await db.payment.findMany({
        where: { status: "SUCCESS", receiptNumber: { not: null }, ...studentFilter },
        orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit + 1,
        select: { id: true, receiptNumber: true, amount: true, method: true, paidAt: true, studentId: true },
      });
      const page = rows.slice(0, query.limit);
      const students = await db.student.findMany({
        where: { id: { in: [...new Set(page.map((r) => r.studentId))] } },
        select: { id: true, firstName: true, lastName: true, admissionNumber: true },
      });
      const byId = new Map(students.map((st) => [st.id, st]));
      return {
        page: query.page,
        hasMore: rows.length > query.limit,
        data: page.map((r) => {
          const st = byId.get(r.studentId);
          return {
            paymentId: r.id,
            receiptNumber: r.receiptNumber as string,
            amount: r.amount,
            method: r.method as PaymentMethod,
            paidAt: r.paidAt,
            studentName: st ? `${st.firstName} ${st.lastName}` : "Unknown student",
            admissionNumber: st?.admissionNumber ?? "",
          };
        }),
      };
    });
  }

  // POST /payments/:id/receipt/reissue (D4). Regenerates the receipt in the
  // current design and branding, KEEPING its number and date — the facts on a
  // receipt never change, only how it looks. "Balance after" is recomputed as
  // it stood at this payment: every successful payment on the invoice recorded
  // up to and including this one. Audited, every time.
  async reissueReceipt(
    authCtx: AuthContext,
    id: string,
    reqCtx: { ipAddress: string | null },
  ): Promise<ReissueReceiptResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const result = await this.issueReceiptFor(authCtx.schoolId, id, {
      force: true,
      audit: { userId: authCtx.userId, ipAddress: reqCtx.ipAddress },
    });
    return { paymentId: id, receiptNumber: result.receiptNumber };
  }

  // ─── Issuing a receipt — always in its own transaction ───────────────────
  //
  // Why not inside the payment's transaction (as first shipped): a receipt
  // reads the school, student, term and recorder, downloads the logo and
  // uploads the document — enough work, on production's network, to run past
  // the 5-second transaction budget. When that happened the whole payment
  // rolled back. A receipt problem must never refuse cash that was received,
  // so the payment commits first and the receipt follows.
  //
  // Still gap-free: the number is drawn inside THIS transaction, which also
  // stores the document, so a failed receipt returns its number. And still
  // one receipt per payment: the payment row is locked (FOR UPDATE) and
  // re-checked, so the webhook and the verify-poll arriving together cannot
  // both issue one.
  //
  // "Balance after" is as it stood at this payment — every successful
  // payment on the invoice recorded up to and including it.
  private async issueReceiptFor(
    schoolId: string,
    paymentId: string,
    opts: { force?: boolean; audit?: { userId: string; ipAddress: string | null } } = {},
  ): Promise<{ receiptNumber: string; receiptUrl: string }> {
    const school = await withTenant(schoolId, (db) =>
      db.school.findUnique({ where: { id: schoolId }, select: { logoUrl: true } }),
    );
    const logoDataUri = await loadReceiptLogo(this.storage, schoolId, school?.logoUrl ?? null);

    return withTenant(
      schoolId,
      async (db) => {
        await db.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`;
        const payment = await db.payment.findUnique({
          where: { id: paymentId },
          select: {
            id: true,
            schoolId: true,
            invoiceId: true,
            status: true,
            receiptNumber: true,
            receiptUrl: true,
            allocatedKobo: true,
            createdAt: true,
          },
        });
        if (!payment || payment.schoolId !== schoolId) {
          throw new NotFoundError("Payment not found.");
        }
        if (payment.status !== "SUCCESS") {
          throw new ConflictError("RECEIPT_NOT_AVAILABLE", "Only a successful payment has a receipt.");
        }
        if (payment.allocatedKobo === 0 || !payment.invoiceId) {
          throw new ConflictError("RECEIPT_NOT_AVAILABLE", "These funds were received and are awaiting invoice allocation.");
        }
        if (!opts.force && payment.receiptNumber && payment.receiptUrl) {
          return { receiptNumber: payment.receiptNumber, receiptUrl: payment.receiptUrl };
        }
        const totalPaidAfter = await invoiceAllocatedTotal(db, schoolId, payment.invoiceId, payment.createdAt);
        const issued = await issueReceipt(db, this.storage, {
          schoolId,
          paymentId,
          totalPaidAfter,
          logoDataUri,
          ...(payment.receiptNumber ? { receiptNumber: payment.receiptNumber } : {}),
        });
        await db.payment.update({
          where: { id: paymentId },
          data: { receiptNumber: issued.receiptNumber, receiptUrl: issued.receiptUrl, receiptLastErrorClass: null },
        });
        if (opts.audit) {
          await db.auditLog.create({
            data: {
              schoolId,
              userId: opts.audit.userId,
              action: AUDIT_RECEIPT_REISSUE,
              entityType: "payment",
              entityId: paymentId,
              ipAddress: opts.audit.ipAddress,
              metadata: { receiptNumber: issued.receiptNumber, keptNumber: payment.receiptNumber !== null },
            },
          });
        }
        return issued;
      },
      // Documented override (WithTenantOptions): storage upload inside the
      // body. The payment itself is already committed; only the receipt waits.
      { timeoutMs: 20_000, label: "payments.issueReceipt" },
    );
  }

  /**
   * issueReceiptFor, for the payment paths: never throws — the payment already stands.
   * A genuine failure is recorded ON the payment (attempt count, coarse class), so the retry job
   * and every status surface can see it; an expected "no receipt for this payment" is not a failure.
   */
  async tryIssueReceipt(
    schoolId: string,
    paymentId: string,
  ): Promise<{ receiptNumber: string; receiptUrl: string } | null> {
    try {
      return await this.issueReceiptFor(schoolId, paymentId);
    } catch (err) {
      if ((err instanceof ConflictError && err.code === "RECEIPT_NOT_AVAILABLE") || err instanceof NotFoundError) {
        return null; // pending/failed/reversed or fully-unapplied: there is no receipt to issue, and that is correct
      }
      const errorClass = classifyReceiptError(err);
      this.logger.error(
        `Receipt could not be issued for payment ${paymentId} (school ${schoolId}, ${errorClass}); the payment stands and the receipt is retried automatically. ${String(err)}`,
      );
      await this.recordReceiptFailure(schoolId, paymentId, errorClass);
      return null;
    }
  }

  private async recordReceiptFailure(schoolId: string, paymentId: string, errorClass: string): Promise<void> {
    try {
      await withTenant(schoolId, (db) =>
        db.$executeRaw`UPDATE payments SET receipt_attempts = receipt_attempts + 1, receipt_last_attempt_at = now(),
          receipt_last_error_class = ${errorClass}
          WHERE id = ${paymentId} AND school_id = ${schoolId} AND receipt_number IS NULL`,
      );
    } catch (err) {
      this.logger.warn(`Could not record the receipt failure for payment ${paymentId}: ${String(err)}`);
    }
  }

  /** Staff retry (idempotent; one number per payment, ever). Returns where the receipt stands now. */
  async retryReceipt(authCtx: AuthContext, id: string) {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const exists = await withTenant(authCtx.schoolId, (db) =>
      db.payment.findUnique({ where: { id }, select: { schoolId: true } }),
    );
    if (!exists || exists.schoolId !== authCtx.schoolId) throw new NotFoundError("Payment not found.");
    await this.tryIssueReceipt(authCtx.schoolId, id);
    const row = await withTenant(authCtx.schoolId, (db) => db.payment.findUniqueOrThrow({ where: { id } }));
    return { paymentId: id, ...deriveReceiptState(row) };
  }

  // ─── Private: apply Paystack success ──────────────────────────────────────

  private async applyPaystackSuccess(
    db: PrismaClient,
    payment: PaymentCore & { publicCheckoutLinkId?: string | null; paystackReference?: string | null; idempotencyKey?: string | null },
    paystackData: Record<string, unknown>,
    paidAt: Date,
  ): Promise<boolean> {
    // Wallet top-up (purpose = WALLET, no invoice): verified success grants
    // the full amount to the student-credit ledger in this transaction.
    // Initiation was gated on the student-credit switch; the grant is not
    // re-gated, so money Paystack verified can never strand if the school
    // switched the wallet off mid-checkout (grantWalletTopUp).
    if (payment.purpose === "WALLET") {
      if (!this.studentCredit) {
        throw new Error(`Wallet top-up ${payment.id} cannot be granted: student credit service unavailable.`);
      }
      await this.studentCredit.lockStudentForCredit(db, payment.schoolId, payment.studentId);
      if (payment.method !== "PAYSTACK" || !Number.isSafeInteger(paystackData.amount) ||
          paystackData.amount !== payment.amount || paystackData.currency !== "NGN" ||
          paystackData.reference !== payment.paystackReference) {
        // No invoice to hang a reconciliation exception on: audit + Sentry
        // are the review surface, and the payment stays PENDING so a later
        // correct verification can still land it.
        await db.auditLog.create({
          data: {
            schoolId: payment.schoolId, userId: null,
            action: "payment.reconciliation.opened", entityType: "payment", entityId: payment.id,
            metadata: {
              purpose: "WALLET", reason: "VERIFICATION_MISMATCH",
              expectedKobo: payment.amount,
              observedKobo: typeof paystackData.amount === "number" && Number.isSafeInteger(paystackData.amount) ? paystackData.amount : null,
            },
          },
        });
        this.logger.warn(`Wallet top-up ${payment.id} verification mismatch (school ${payment.schoolId}); not granted.`);
        Sentry.captureMessage("Wallet top-up verification mismatch", {
          level: "warning", tags: { schoolId: payment.schoolId },
          extra: { paymentId: payment.id, expectedKobo: payment.amount },
        });
        return false;
      }
      const claim = await db.payment.updateMany({
        where: { id: payment.id, status: recoverableCheckout(payment) ? { in: ["PENDING", "FAILED"] } : "PENDING" },
        data: { status: "SUCCESS", allocatedKobo: 0, paidAt, paystackData: paystackData as object },
      });
      if (claim.count === 0) {
        this.logger.log(`Wallet top-up ${payment.id} already claimed by a concurrent apply — skipping`);
        return false;
      }
      const grant = await this.studentCredit.grantWalletTopUp(db, {
        schoolId: payment.schoolId, studentId: payment.studentId,
        paymentId: payment.id, amountKobo: payment.amount, actorUserId: null,
      });
      await db.auditLog.create({
        data: {
          schoolId: payment.schoolId, userId: null, action: AUDIT_PAYSTACK_CONFIRM,
          entityType: "payment", entityId: payment.id,
          metadata: {
            purpose: "WALLET", amount: payment.amount,
            creditGrantedKobo: payment.amount, creditEntryId: grant.entry.id,
            walletBalanceKobo: grant.balanceKobo,
          },
        },
      });
      return true;
    }
    const invoiceId = payment.invoiceId;
    if (!invoiceId) {
      // An INVOICE payment without an invoice is data corruption (the DB
      // CHECK forbids it); never guess an invoice for real money.
      throw new Error(`Payment ${payment.id} has no invoice and is not a wallet top-up.`);
    }
    // Student credit: student lock before invoice lock when the switch is on.
    let creditEnabled = false;
    if (this.studentCredit) {
      creditEnabled = await this.studentCredit.prepareExcess(db, payment.schoolId, payment.studentId);
    }
    await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${payment.schoolId} AND id = ${invoiceId} FOR UPDATE`;
    const invoice = await db.invoice.findUniqueOrThrow({
      where: { id: invoiceId }, select: { totalDue: true, totalPaid: true, status: true },
    });
    if (payment.method !== "PAYSTACK" || !Number.isSafeInteger(paystackData.amount) || paystackData.amount !== payment.amount ||
        (paystackData.currency !== undefined && paystackData.currency !== "NGN") ||
        (recoverableCheckout(payment) && (paystackData.currency !== "NGN" || paystackData.reference !== payment.paystackReference))) {
      await recordPaystackException(db, payment.schoolId, invoiceId, `PSK-${payment.schoolId}-${payment.id}`,
        "VERIFICATION_MISMATCH", payment.amount, paystackData.amount, paystackData.currency);
      return false;
    }
    const closed = invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED";
    const targetBalance = payment.installmentId
      ? await installmentOutstanding(db, payment.schoolId, invoiceId, payment.installmentId, invoice.totalPaid) ?? 0
      : payment.amount;
    const allocated = closed ? 0 : Math.min(payment.amount, targetBalance, Math.max(0, invoice.totalDue - invoice.totalPaid));
    // 1. Transition payment to SUCCESS and store Paystack payload — an
    // ATOMIC conditional update (updateMany + a status: "PENDING" filter),
    // not a plain update. This is what actually closes the race window
    // callers' own terminal-status checks can't: two concurrent calls
    // (verifyAndApply from a guardian poll, and the webhook, or two
    // overlapping polls) can both pass their own "is this already
    // terminal?" read before either commits. Only one of two concurrent
    // updateMany calls with this WHERE clause can affect the row; the
    // loser gets count: 0 and bails out here, before any of steps 2-7
    // (receipt generation, recompute, audit log) run a second time. Added
    // specifically for Slice 5's guardian-facing verifyAndApply, which
    // introduced the first caller that can genuinely race the webhook —
    // the original single staff-triggered call site never needed this.
    const claim = await db.payment.updateMany({
      where: { id: payment.id, status: recoverableCheckout(payment) ? { in: ["PENDING", "FAILED"] } : "PENDING" },
      data: {
        status: "SUCCESS",
        allocatedKobo: allocated,
        paidAt,
        paystackData: paystackData as object,
      },
    });
    if (claim.count === 0) {
      this.logger.log(`Payment ${payment.id} already claimed by a concurrent apply — skipping`);
      return false;
    }

    // 2. Recompute totalPaid aggregate (idempotent — includes this payment now it's SUCCESS).
    const newTotalPaid = allocated ? await invoiceAllocatedTotal(db, payment.schoolId, invoiceId) : invoice.totalPaid;

    // 3. The receipt is issued AFTER this transaction commits, by the caller
    //    (issueReceiptFor) — never inside it.

    const newStatus = allocated ? computeInvoiceStatus(newTotalPaid, invoice.totalDue) : invoice.status;
    if (allocated) {
      await db.invoice.update({ where: { id: invoiceId }, data: { totalPaid: newTotalPaid, status: newStatus } });
    }

    // Keep receipt and provider amounts intact. Only the outstanding balance
    // is applied to the invoice; the surplus is granted as student credit
    // when the switch is on, otherwise it remains in reconciliation.
    const excess = payment.amount - allocated;
    if (excess > 0) {
      let creditGrantedKobo = 0;
      if (creditEnabled && this.studentCredit) {
        const grant = await this.studentCredit.grantExcessIfEnabled(db, {
          schoolId: payment.schoolId, studentId: payment.studentId, paymentId: payment.id,
          amountKobo: excess, actorUserId: null,
        });
        if (grant) creditGrantedKobo = excess;
      }
      if (creditGrantedKobo === 0) {
        await recordPaystackException(db, payment.schoolId, invoiceId, `PSK-${payment.schoolId}-${payment.id}`,
          closed ? "CLOSED_INVOICE" : payment.installmentId ? "INSTALLMENT_OVERPAYMENT" : "INVOICE_OVERPAYMENT", payment.amount, paystackData.amount, paystackData.currency, excess);
      }
      await db.auditLog.create({
        data: {
          schoolId: payment.schoolId,
          userId: null,
          action: AUDIT_PAYSTACK_OVERPAYMENT,
          entityType: "payment",
          entityId: payment.id,
          metadata: {
            invoiceId: invoiceId,
            amount: payment.amount,
            excess,
            ...(creditGrantedKobo > 0 ? { creditGrantedKobo } : {}),
            totalDue: invoice.totalDue,
            newTotalPaid,
          },
        },
      });
      if (creditGrantedKobo > 0) {
        this.logger.log(
          `Paystack payment ${payment.id} overpaid invoice ${invoiceId} by ${excess} kobo (school ${payment.schoolId}); held as student credit.`,
        );
      } else {
        this.logger.warn(
          `Paystack payment ${payment.id} overpaid invoice ${invoiceId} by ${excess} kobo (school ${payment.schoolId}); review unapplied funds.`,
        );
        Sentry.captureMessage("Paystack payment overpaid an invoice", {
          level: "warning",
          tags: { schoolId: payment.schoolId },
          extra: { paymentId: payment.id, invoiceId: invoiceId, excessKobo: excess },
        });
      }
    }

    // 6. Audit log (userId null — webhook has no authenticated user).
    await db.auditLog.create({
      data: {
        schoolId: payment.schoolId,
        userId: null,
        action: AUDIT_PAYSTACK_CONFIRM,
        entityType: "payment",
        entityId: payment.id,
        metadata: {
          invoiceId: invoiceId,
          amount: payment.amount,
          newInvoiceStatus: newStatus,
          newTotalPaid,
        },
      },
    });

    // 7. Update installment paid flags if an installment plan exists.
    if (allocated) {
      await this.paymentPlan.recomputeInstallmentsPaid(db, invoiceId, newTotalPaid);
      await this.confirmations?.queuePaidConfirmation(db, payment.schoolId, payment.id, payment.studentId);
    }
    return true;
  }

  // ─── Private: apply Paystack failed ───────────────────────────────────────

  private async applyPaystackFailed(db: PrismaClient, payment: PaymentCore): Promise<void> {
    // Same atomic-claim reasoning as applyPaystackSuccess above.
    const claim = await db.payment.updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: { status: "FAILED" },
    });
    if (claim.count === 0) {
      this.logger.log(`Payment ${payment.id} already claimed by a concurrent apply — skipping`);
      return;
    }

    await db.auditLog.create({
      data: {
        schoolId: payment.schoolId,
        userId: null,
        action: AUDIT_PAYSTACK_FAILED,
        entityType: "payment",
        entityId: payment.id,
        metadata: { invoiceId: payment.invoiceId, purpose: payment.purpose ?? "INVOICE", amount: payment.amount },
      },
    });
  }
}

async function recordPaystackException(
  db: PrismaClient, schoolId: string, invoiceId: string, reference: string, reason: string,
  expectedKobo: number, observed: unknown, currency: unknown, unappliedKobo?: number,
): Promise<void> {
  const result = await db.paystackPaymentException.createMany({
    skipDuplicates: true,
    data: {
      schoolId, invoiceId, reference, reason, expectedKobo, unappliedKobo,
      observedKobo: typeof observed === "number" && Number.isSafeInteger(observed) ? BigInt(observed) : null,
      observedCurrency: typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? currency : null,
    },
  });
  if (result.count) await db.auditLog.create({
    data: {
      schoolId, userId: null, action: "payment.reconciliation.opened", entityType: "invoice", entityId: invoiceId,
      metadata: { reference, reason, expectedKobo, unappliedKobo: unappliedKobo ?? null },
    },
  });
}

/** Net credit granted from a payment (GRANT minus REVERSE_GRANT), kobo. */
async function netCreditGranted(db: PrismaClient, schoolId: string, paymentId: string): Promise<number> {
  const granted = await db.studentCreditEntry.aggregate({
    where: { schoolId, sourcePaymentId: paymentId, kind: { in: ["GRANT", "REVERSE_GRANT"] } },
    _sum: { amountKobo: true },
  });
  return Math.max(0, granted._sum.amountKobo ?? 0);
}

/** Net credit granted per payment id (GRANT minus REVERSE_GRANT), kobo. */
async function netCreditGrantedByPayment(
  db: PrismaClient, schoolId: string, paymentIds: string[],
): Promise<Map<string, number>> {
  if (paymentIds.length === 0) return new Map();
  const rows = await db.studentCreditEntry.groupBy({
    by: ["sourcePaymentId"],
    where: { schoolId, sourcePaymentId: { in: paymentIds }, kind: { in: ["GRANT", "REVERSE_GRANT"] } },
    _sum: { amountKobo: true },
  });
  return new Map(
    rows.filter((row) => row.sourcePaymentId)
      .map((row) => [row.sourcePaymentId!, Math.max(0, row._sum.amountKobo ?? 0)]),
  );
}

/** Granted credit is held for the student, not unapplied money. */
function withCredit(dto: PaymentDto, creditGrantedKobo: number): PaymentDto {
  if (creditGrantedKobo <= 0) return dto;
  return {
    ...dto,
    ...(dto.unappliedKobo !== undefined
      ? { unappliedKobo: Math.max(0, dto.unappliedKobo - creditGrantedKobo) }
      : {}),
    creditGrantedKobo,
  };
}
