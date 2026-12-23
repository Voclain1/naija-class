import { Injectable, Logger, Optional } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  type CreateRefundInput,
  type RefundDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { PaystackService } from "../../common/paystack/paystack.service.js";
import { PaymentLinkInvalidationService } from "../invoices/payment-link-invalidation.service.js";
import { PaymentPlanService } from "./payment-plan.service.js";
import { invoiceAllocatedTotal } from "./payment-invoice-allocations.js";
import { computeInvoiceStatus } from "./invoice-status.js";
import { StudentCreditService } from "./student-credit.service.js";

const AUDIT_REFUND_CREATE = "refund.create";

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    private readonly paystack: PaystackService,
    private readonly paymentPlan: PaymentPlanService,
    @Optional() private readonly paymentLinkInvalidation?: PaymentLinkInvalidationService,
    // Student credit (docs/modules/student-credit.md §4.4): credit granted
    // from this payment is reversed before the refund, or the refund blocks.
    // Optional for direct-construction specs; Nest provides it.
    @Optional() private readonly studentCredit?: StudentCreditService,
  ) {}

  async create(authCtx: AuthContext, dto: CreateRefundInput): Promise<RefundDto> {
    const result = await withTenant(authCtx.schoolId, async (db) => {
      // Student credit lock order: student before invoice, so reversing
      // credit applications cannot deadlock a concurrent apply.
      if (this.studentCredit) {
        const target = await db.payment.findFirst({
          where: { id: dto.paymentId, schoolId: authCtx.schoolId }, select: { studentId: true },
        });
        if (target) await this.studentCredit.lockStudentForCredit(db, authCtx.schoolId, target.studentId);
      }
      // Lock the invoice before rereading the payment and calling the provider.
      // This matches the payment and link paths and serializes competing reversals.
      await db.$queryRaw`
        SELECT i.id FROM invoices i JOIN payments p ON p.invoice_id = i.id AND p.school_id = i.school_id
        WHERE i.school_id = ${authCtx.schoolId} AND p.id = ${dto.paymentId} FOR UPDATE OF i`;
      // 1. Load the payment — RLS ensures school_id matches.
      const payment = await db.payment.findUnique({
        where: { id: dto.paymentId },
        select: {
          id: true,
          schoolId: true,
          invoiceId: true,
          purpose: true,
          studentId: true,
          amount: true,
          allocatedKobo: true,
          method: true,
          status: true,
          paystackReference: true,
        },
      });
      if (!payment || payment.schoolId !== authCtx.schoolId) {
        throw new NotFoundError("Payment not found.");
      }
      if (payment.status === "REVERSED") {
        throw new ConflictError("PAYMENT_ALREADY_REVERSED", "This payment has already been reversed.");
      }
      if (payment.status !== "SUCCESS") {
        throw new ConflictError(
          "PAYMENT_NOT_REVERSIBLE",
          `Only confirmed (SUCCESS) payments can be reversed. Current status: ${payment.status}.`,
        );
      }

      // 2. Full-reversal-only guard (D2 — partial refunds deferred).
      if (dto.amount !== payment.amount) {
        throw new ConflictError(
          "PARTIAL_REFUND_NOT_SUPPORTED",
          "Partial refunds are not yet supported. The refund amount must equal the full payment amount.",
        );
      }

      // 3. Load the invoice — verify it is not already terminal. A wallet
      // top-up has no invoice: its credit is reversed below (or the refund
      // blocks if already spent/paid out) and the provider refund returns
      // the money; no invoice total moves.
      const invoice = payment.invoiceId
        ? await db.invoice.findUniqueOrThrow({
            where: { id: payment.invoiceId },
            select: { id: true, totalDue: true, totalPaid: true, status: true, dueDate: true },
          })
        : null;
      const affectsInvoice = !!invoice && (payment.allocatedKobo ?? payment.amount) > 0;
      if (affectsInvoice && invoice && (invoice.status === "CANCELLED" || invoice.status === "REFUNDED")) {
        throw new ConflictError(
          "INVOICE_NOT_REVERSIBLE",
          `Invoice is in terminal status ${invoice.status} and cannot have payments reversed.`,
        );
      }

      // 3b. Student credit granted from this payment: reverse applications
      // then grants in this transaction (or block if already paid out), so
      // the refund below cannot pay the same money twice. A provider
      // failure throws and rolls these reversals back with everything else.
      const creditReversal = this.studentCredit
        ? await this.studentCredit.reverseCreditForPaymentRefund(db, {
            schoolId: authCtx.schoolId, paymentId: payment.id, actorUserId: authCtx.userId,
          })
        : { grantKobo: 0, reversedApplies: 0 };

      // 4. For Paystack payments, call the Paystack refund API before any DB writes.
      //    On API failure: create a FAILED Refund record (audit trail), do NOT
      //    mark the payment REVERSED, do NOT change the invoice.
      let paystackRefundRef: string | null = null;
      if (payment.method === "PAYSTACK") {
        if (!payment.paystackReference) {
          throw new ConflictError(
            "PAYSTACK_REFERENCE_MISSING",
            "Paystack reference is missing on this payment — cannot initiate refund.",
          );
        }
        try {
          const refundData = await this.paystack.refundTransaction(
            payment.paystackReference,
            dto.amount,
          );
          paystackRefundRef = String(refundData.id);
        } catch (err) {
          this.logger.error(`Paystack refund API failed for payment ${payment.id}: ${String(err)}`);
          // Create FAILED refund record as audit trail, then surface the error.
          await db.refund.create({
            data: {
              schoolId: authCtx.schoolId,
              paymentId: payment.id,
              amount: dto.amount,
              reason: dto.reason,
              status: "FAILED",
              paystackRefundRef: null,
              processedBy: authCtx.userId,
            },
          });
          await db.auditLog.create({
            data: {
              schoolId: authCtx.schoolId,
              userId: authCtx.userId,
              action: AUDIT_REFUND_CREATE,
              entityType: "refund",
              entityId: payment.id,
              metadata: {
                paymentId: payment.id,
                amount: dto.amount,
                status: "FAILED",
                error: String(err),
              },
            },
          });
          throw new ConflictError(
            "PAYSTACK_REFUND_FAILED",
            "Paystack refund API rejected the request. No changes were made to the payment or invoice.",
          );
        }
      }

      // 5. Create the Refund record (PROCESSED).
      const refund = await db.refund.create({
        data: {
          schoolId: authCtx.schoolId,
          paymentId: payment.id,
          amount: dto.amount,
          reason: dto.reason,
          status: "PROCESSED",
          paystackRefundRef,
          processedBy: authCtx.userId,
        },
      });

      // 6. Mark the payment as REVERSED.
      await db.payment.update({
        where: { id: payment.id },
        data: { status: "REVERSED" },
      });

      // A return of entirely unapplied funds never changes the invoice or
      // its replacement eligibility. The original receipt remains auditable.
      let newTotalPaid = invoice?.totalPaid ?? 0;
      let newStatus: string = invoice?.status ?? "WALLET";
      if (affectsInvoice && invoice && payment.invoiceId) {
        newTotalPaid = await invoiceAllocatedTotal(db, authCtx.schoolId, payment.invoiceId);
        const invoiceStatus = newTotalPaid === 0 ? "REFUNDED" as const : computeInvoiceStatus(newTotalPaid, invoice.totalDue, invoice.dueDate);
        newStatus = invoiceStatus;
        await db.invoice.update({
          where: { id: payment.invoiceId },
          data: { totalPaid: newTotalPaid, status: invoiceStatus },
        });
        await this.paymentPlan.recomputeInstallmentsPaid(db, payment.invoiceId, newTotalPaid);
        await this.paymentLinkInvalidation?.markForArchive(db, authCtx.schoolId, payment.invoiceId);
      }

      // Funds this payment left UNAPPLIED (or granted as credit, reversed
      // above) are returned by this same full reversal, so their
      // reconciliation rows close here rather than staying OPEN forever.
      // Every reference this payment's excess can sit under: bank transfer
      // (BTX-), Paystack checkout (PSK-) and payment link (provider ref).
      const exceptionRefs = [...new Set([
        `BTX-${payment.id}`,
        `PSK-${authCtx.schoolId}-${payment.id}`,
        ...(payment.paystackReference ? [payment.paystackReference] : []),
      ])];
      const resolved = await db.paystackPaymentException.updateMany({
        where: { schoolId: authCtx.schoolId, reference: { in: exceptionRefs }, NOT: { reviewStatus: "RESOLVED_BY_REFUND" } },
        data: { reviewStatus: "RESOLVED_BY_REFUND", reviewedAt: new Date() },
      });
      if (resolved.count > 0) {
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: "payment.reconciliation.review",
            entityType: "paystack_exception",
            entityId: exceptionRefs[0]!,
            metadata: { status: "RESOLVED_BY_REFUND", paymentId: payment.id, refundId: refund.id },
          },
        });
      }

      // 11. Audit log.
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT_REFUND_CREATE,
          entityType: "refund",
          entityId: refund.id,
          metadata: {
            paymentId: payment.id,
            amount: dto.amount,
            method: payment.method,
            paystackRefundRef,
            ...(payment.purpose === "WALLET" ? { purpose: "WALLET" } : {}),
            ...(creditReversal.grantKobo > 0
              ? { creditReversedKobo: creditReversal.grantKobo, creditAppliesReversed: creditReversal.reversedApplies }
              : {}),
            newInvoiceStatus: newStatus,
            newTotalPaid,
          },
        },
      });

      return {
        id: refund.id,
        schoolId: refund.schoolId,
        paymentId: refund.paymentId,
        amount: refund.amount,
        reason: refund.reason,
        status: refund.status as "PROCESSED",
        paystackRefundRef: refund.paystackRefundRef,
        processedBy: refund.processedBy,
        createdAt: refund.createdAt,
      };
    });
    await this.paymentLinkInvalidation?.archivePending(authCtx.schoolId);
    return result;
  }
}
