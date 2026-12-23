import { Injectable } from "@nestjs/common";

import { type PrismaClient } from "@school-kit/db";
import { ConflictError, NotFoundError } from "@school-kit/types";

import { invoiceAllocatedTotal } from "./payment-invoice-allocations.js";
import { PaymentPlanService } from "./payment-plan.service.js";
import { computeInvoiceStatus } from "./invoice-status.js";

// ─── The shared re-apply primitive (PR #605 phase 2, §6) ────────────────────
//
// Money that arrived but could not be applied — a bank transfer approved
// against a cancelled invoice, a Paystack payment that outran its invoice —
// sits as UNAPPLIED funds on its payment row (allocatedKobo < amount) with an
// OPEN reconciliation exception. This is the ONE place that moves such funds
// onto a live invoice. Both callers go through it so the ledger can never be
// moved two different ways:
//
//   * BankTransferStaffService.repoint — a finance officer moves a claim's
//     held funds onto the replacement invoice (allowPartial: false — re-point
//     the whole verified amount or refund it).
//   * Paystack late-payment application (P2-RP tests) — a Paystack payment
//     that arrived after its invoice died is applied to the live invoice
//     (allowPartial: true — whatever the target can take).
//
// The payment ROW moves: invoiceAllocatedTotal sums payments by invoice_id,
// so changing sourceInvoiceId (under a conditional update) IS the ledger
// move. The source invoice's total is recomputed down, the target's up, and
// both statuses are re-derived. A CANCELLED/DRAFT/REFUNDED source keeps its
// terminal status — only its totalPaid moves.
//
// Runs INSIDE the caller's tenant transaction: the payment move, both invoice
// recomputes, the exception close-down and the audit rows commit together or
// not at all. The caller owns the outer lock order (claim → payment →
// invoices); this method locks payment, then target invoice, then source.

export interface ReapplyUnappliedFundsArgs {
  schoolId: string;
  paymentId: string;
  targetInvoiceId: string;
  userId: string | null;
  ipAddress: string | null;
  /** false = the whole unapplied remainder must fit on the target, else refuse. */
  allowPartial: boolean;
  /** Free-text reason, carried into the audit rows (e.g. "claim re-point"). */
  reason?: string;
  /** The claim this move is for, if any — carried into the audit rows. */
  claimId?: string;
}

export interface ReapplyUnappliedFundsResult {
  paymentId: string;
  sourceInvoiceId: string;
  appliedToInvoiceId: string;
  movedKobo: number;
  remainderKobo: number;
  targetTotalPaid: number;
  targetStatus: string;
}

const TERMINAL_INVOICE_STATUSES = ["CANCELLED", "DRAFT", "REFUNDED"];

@Injectable()
export class UnappliedFundsService {
  constructor(private readonly paymentPlan: PaymentPlanService) {}

  async reapplyUnappliedFunds(
    db: PrismaClient,
    args: ReapplyUnappliedFundsArgs,
  ): Promise<ReapplyUnappliedFundsResult> {
    // Lock the payment first: two re-points of the same funds serialise here.
    await db.$queryRaw`SELECT id FROM payments WHERE school_id = ${args.schoolId} AND id = ${args.paymentId} FOR UPDATE`;
    const payment = await db.payment.findFirst({
      where: { id: args.paymentId, schoolId: args.schoolId },
      select: { id: true, invoiceId: true, studentId: true, amount: true, allocatedKobo: true, installmentId: true, status: true, method: true },
    });
    if (!payment) throw new NotFoundError("Payment not found.");
    if (!payment.invoiceId) {
      // Wallet top-up money lives on the student-credit ledger; it reaches
      // an invoice by applying credit, never by re-pointing the payment.
      throw new ConflictError(
        "WALLET_TOP_UP_NOT_REALLOCATABLE",
        "Wallet top-up money is held as student credit. Apply the credit to the invoice instead.",
      );
    }
    const sourceInvoiceId = payment.invoiceId;
    if (payment.status !== "SUCCESS") {
      // Reversed (refunded) money is gone — there is nothing to move.
      throw new ConflictError("PAYMENT_REVERSED", "This payment was reversed and cannot be re-applied.");
    }
    if (payment.installmentId !== null) {
      // Instalment-targeted funds carry an instalment promise; moving them
      // onto another invoice would silently break the plan. Hold or refund.
      throw new ConflictError(
        "PAYMENT_INSTALLMENT_REALLOCATION_UNSUPPORTED",
        "Funds targeted at an instalment cannot be moved to another invoice. Hold them or refund them.",
      );
    }
    // Older payments predate allocatedKobo: NULL means "fully allocated by
    // definition" (payment-invoice-allocations.ts), so there is nothing
    // unapplied to move.
    const allocated = payment.allocatedKobo ?? payment.amount;
    // Student credit (docs/modules/student-credit.md): funds granted as
    // credit from this payment are consumed even though allocatedKobo does
    // not move, so they are no longer unapplied here. Without this, a
    // grant-then-repoint would move the same kobo twice. REVERSE_GRANT
    // rows carry the source payment with a negative amount, so the net
    // granted is a plain sum. No credit entries (feature off) = no change.
    const granted = await db.studentCreditEntry.aggregate({
      where: { schoolId: args.schoolId, sourcePaymentId: payment.id, kind: { in: ["GRANT", "REVERSE_GRANT"] } },
      _sum: { amountKobo: true },
    });
    const unapplied = payment.amount - allocated - (granted._sum.amountKobo ?? 0);
    if (unapplied <= 0) {
      throw new ConflictError("PAYMENT_ALREADY_APPLIED", "These funds have already been applied.");
    }
    if (sourceInvoiceId === args.targetInvoiceId) {
      throw new ConflictError("PAYMENT_ALREADY_APPLIED", "These funds are already on the target invoice.");
    }

    // The source invoice, for the same-term check below and the recompute
    // after the move (loaded here, re-read after the move for fresh totals).
    const source = await db.invoice.findFirst({
      where: { id: sourceInvoiceId, schoolId: args.schoolId },
      select: { id: true, termId: true, status: true, totalDue: true, dueDate: true },
    });
    if (!source) throw new NotFoundError("Source invoice not found.");

    // Lock and validate the target: same school, same student, same term, a
    // live sequence-0 invoice (the term invoice, never a supplementary).
    await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${args.schoolId} AND id = ${args.targetInvoiceId} FOR UPDATE`;
    const target = await db.invoice.findFirst({
      where: { id: args.targetInvoiceId, schoolId: args.schoolId },
      select: { id: true, studentId: true, termId: true, sequence: true, status: true, totalDue: true, totalPaid: true, dueDate: true },
    });
    if (!target || target.studentId !== payment.studentId) {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_MISMATCH",
        "The replacement invoice is not this student's invoice.",
      );
    }
    // Precedence: a dead target is NOT_PAYABLE whatever its term — the
    // officer chose an invoice that cannot take payments. A live target in
    // the wrong term is a MISMATCH. (Same order as resolveApproveTarget.)
    if (TERMINAL_INVOICE_STATUSES.includes(target.status)) {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_NOT_PAYABLE",
        "The replacement invoice cannot take payments.",
      );
    }
    if (target.termId !== source.termId || target.sequence !== 0) {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_MISMATCH",
        "The replacement invoice is not the same student's term invoice for the same term.",
      );
    }
    const targetAllocated = await invoiceAllocatedTotal(db, args.schoolId, target.id);
    const targetBalance = Math.max(0, target.totalDue - targetAllocated);
    if (targetBalance <= 0) {
      throw new ConflictError(
        "BANK_TRANSFER_TARGET_INSUFFICIENT_BALANCE",
        "The replacement invoice has no balance outstanding.",
      );
    }
    if (!args.allowPartial && targetBalance < unapplied) {
      // Claim re-point: the whole verified amount moves or nothing does.
      // A shortfall is the officer's call — re-point in full or refund.
      throw new ConflictError(
        "BANK_TRANSFER_REPOINT_PARTIAL",
        "The replacement invoice cannot take the whole amount. Re-point in full or refund it.",
      );
    }
    const moved = Math.min(unapplied, targetBalance);
    const remainder = unapplied - moved;

    // The conditional claim: only the row we just read, with the allocation
    // we just read, moves. A concurrent re-point wins the race and this
    // update touches zero rows — never a double move.
    const claimed = await db.payment.updateMany({
      where: { id: payment.id, schoolId: args.schoolId, invoiceId: sourceInvoiceId, allocatedKobo: payment.allocatedKobo },
      data: { invoiceId: target.id, allocatedKobo: allocated + moved },
    });
    if (claimed.count !== 1) {
      throw new ConflictError("PAYMENT_ALREADY_APPLIED", "These funds were just applied by another call. Refresh to see where they landed.");
    }

    // Recompute BOTH totals from the ledger, never from the stale columns.
    const sourceNow = await db.invoice.findFirst({
      where: { id: sourceInvoiceId, schoolId: args.schoolId },
      select: { id: true, status: true, totalDue: true, dueDate: true },
    });
    // The re-read may return null only if the source row vanished mid-flight
    // (it cannot be deleted while a payment references it under RESTRICT);
    // the fallback keeps the terminal-source behaviour deterministic.
    const sourceAfter = sourceNow ?? { id: sourceInvoiceId, status: "CANCELLED", totalDue: 0, dueDate: null };
    const targetTotalPaid = await invoiceAllocatedTotal(db, args.schoolId, target.id);
    const targetStatus = computeInvoiceStatus(targetTotalPaid, target.totalDue, target.dueDate);
    await db.invoice.update({ where: { id: target.id }, data: { totalPaid: targetTotalPaid, status: targetStatus } });
    await this.paymentPlan.recomputeInstallmentsPaid(db, target.id, targetTotalPaid);
    {
      const sourceTotalPaid = await invoiceAllocatedTotal(db, args.schoolId, sourceAfter.id);
      // A terminal source keeps its status — only its total moves down.
      // A live source (Paystack late payment) re-derives its status.
      if (TERMINAL_INVOICE_STATUSES.includes(sourceAfter.status)) {
        await db.invoice.update({ where: { id: sourceAfter.id }, data: { totalPaid: sourceTotalPaid } });
      } else {
        const sourceStatus = computeInvoiceStatus(sourceTotalPaid, sourceAfter.totalDue, sourceAfter.dueDate);
        await db.invoice.update({ where: { id: sourceAfter.id }, data: { totalPaid: sourceTotalPaid, status: sourceStatus } });
        await this.paymentPlan.recomputeInstallmentsPaid(db, sourceAfter.id, sourceTotalPaid);
      }
    }

    // The reconciliation exception follows the money. Fully moved: close it.
    // Partly moved: it stays OPEN with the remainder still unapplied.
    const references = [`BTX-${payment.id}`, `PSK-${args.schoolId}-${payment.id}`];
    if (remainder === 0) {
      const resolved = await db.paystackPaymentException.updateMany({
        where: { schoolId: args.schoolId, reference: { in: references }, reviewStatus: "OPEN" },
        data: { reviewStatus: "RESOLVED_BY_REALLOCATION", reviewedAt: new Date() },
      });
      if (resolved.count > 0) {
        await db.auditLog.create({
          data: {
            schoolId: args.schoolId,
            userId: args.userId,
            action: "payment.reconciliation.review",
            entityType: "paystack_exception",
            entityId: references[0]!,
            ipAddress: args.ipAddress,
            metadata: { status: "RESOLVED_BY_REALLOCATION", paymentId: payment.id, targetInvoiceId: target.id },
          },
        });
      }
    } else {
      await db.paystackPaymentException.updateMany({
        where: { schoolId: args.schoolId, reference: { in: references }, reviewStatus: "OPEN" },
        data: { unappliedKobo: remainder },
      });
    }

    await db.auditLog.create({
      data: {
        schoolId: args.schoolId,
        userId: args.userId,
        action: "payment.reallocated",
        entityType: "payment",
        entityId: payment.id,
        ipAddress: args.ipAddress,
        metadata: {
          sourceInvoiceId: sourceInvoiceId,
          targetInvoiceId: target.id,
          movedKobo: moved,
          remainderKobo: remainder,
          ...(args.claimId ? { claimId: args.claimId } : {}),
          ...(args.reason ? { reason: args.reason } : {}),
        },
      },
    });
    await db.auditLog.create({
      data: {
        schoolId: args.schoolId,
        userId: args.userId,
        action: "invoice.payment-applied",
        entityType: "invoice",
        entityId: target.id,
        ipAddress: args.ipAddress,
        metadata: {
          paymentId: payment.id,
          appliedKobo: moved,
          sourceInvoiceId: sourceInvoiceId,
          newTotalPaid: targetTotalPaid,
          ...(args.claimId ? { claimId: args.claimId } : {}),
        },
      },
    });

    return {
      paymentId: payment.id,
      sourceInvoiceId: sourceInvoiceId,
      appliedToInvoiceId: target.id,
      movedKobo: moved,
      remainderKobo: remainder,
      targetTotalPaid,
      targetStatus,
    };
  }
}

// Re-exported for callers that run the primitive outside a Nest context.
export async function reapplyUnappliedFundsInTransaction(
  db: PrismaClient,
  paymentPlan: PaymentPlanService,
  args: ReapplyUnappliedFundsArgs,
): Promise<ReapplyUnappliedFundsResult> {
  return new UnappliedFundsService(paymentPlan).reapplyUnappliedFunds(db, args);
}

