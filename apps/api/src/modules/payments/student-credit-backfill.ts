import type { PrismaClient } from "@school-kit/db";
import { ForbiddenError } from "@school-kit/types";

import type { StudentCreditService } from "./student-credit.service.js";

// ─── Student-credit backfill (docs/modules/student-credit.md §7) ──────────
// Existing unapplied funds — money that arrived before a school's
// `student-credit` switch was turned on, sitting on its payment row with an
// OPEN reconciliation exception — granted as student credit, one reviewed
// school per operator invocation. This is the same money movement the live
// excess paths make when the switch is on (grantExcessIfEnabled), applied
// retrospectively to the queue that predates it; nothing here invents a
// second way to move money. Every grant goes through
// StudentCreditService.grantFromUnapplied, so the switch check, the
// payment/student locks, the double-count invariant, the exception
// close-down (RESOLVED_BY_CREDIT) and the per-grant audit rows are the
// service's, not a copy of them.
//
// Safety shape (the invoice-arm backfill pattern):
//   * dry-run by default — planStudentCreditBackfill only reads, and works
//     with the switch off so a pilot school's queue can be reviewed before
//     enablement; apply refuses while the switch is off (checked here and
//     again inside grantFromUnapplied under the school row lock);
//   * conservative candidates — an exception is grantable only when it
//     resolves to exactly one SUCCESS payment of the same school/student
//     whose still-unapplied remainder (net of grants already taken from
//     it) equals the exception's unappliedKobo exactly. Anything else is
//     reported as skipped with a reason for a human, never guessed at;
//   * idempotent — the grant reference is deterministic per payment
//     (`credit-backfill:{paymentId}`), granted exceptions close and leave
//     the open queue, and a replayed reference writes nothing. A payment
//     that already carries a backfill grant (live or reversed) with its
//     exception still open is skipped for manual review instead of being
//     re-granted under a fresh reference;
//   * one tenant transaction per batch (the caller's withTenant): the
//     batch commits whole or not at all, and candidates are granted in
//     student-id order so student locks are taken in a stable order.
//     --limit bounds the batch; re-running continues where it left off
//     because granted exceptions are no longer open. Skipped rows stay at
//     the head of the queue — resolve them, or raise --limit, to reach
//     rows behind them.
//
// Exceptions without unappliedKobo (VERIFICATION_MISMATCH,
// REFERENCE_ALLOCATED_ELSEWHERE, REQUEST_TRANSACTION_UNBOUND, …) are never
// candidates: no verified surplus is recorded against them. Reasons that
// do carry unappliedKobo (INVOICE_OVERPAYMENT, INSTALLMENT_OVERPAYMENT,
// CLOSED_INVOICE, PAYMENT_LINK_EXPIRED / _INVALIDATED / _ALREADY_PAID,
// PAYMENT_TIME_UNVERIFIED) are exactly the surplus cases the live paths
// grant when the switch is on, so the backfill mirrors live behaviour.

/** Review statuses that still hold unapplied money in the queue. */
export const STUDENT_CREDIT_BACKFILL_OPEN_STATUSES = [
  "OPEN",
  "ACKNOWLEDGED",
  "PROVIDER_ESCALATED",
  "EVIDENCE_RECORDED",
] as const;

export function studentCreditBackfillReference(paymentId: string): string {
  return `credit-backfill:${paymentId}`;
}

export interface StudentCreditBackfillCandidate {
  exceptionReference: string;
  exceptionReason: string;
  /** Invoice the exception was raised against. */
  invoiceId: string;
  paymentId: string;
  /** Invoice the payment sits on now (differs after a partial re-point). */
  paymentInvoiceId: string;
  studentId: string;
  amountKobo: number;
  /** Deterministic idempotency reference for the grant. */
  reference: string;
}

export type StudentCreditBackfillSkipReason =
  | "PAYMENT_NOT_FOUND"
  | "PAYMENT_NOT_SUCCESS"
  | "STUDENT_NOT_FOUND"
  | "DUPLICATE_EXCEPTION_FOR_PAYMENT"
  | "AMOUNT_MISMATCH"
  | "BACKFILL_GRANT_EXISTS"
  | "BACKFILL_GRANT_REVERSED";

export interface StudentCreditBackfillSkipped {
  exceptionReference: string;
  exceptionReason: string;
  invoiceId: string;
  unappliedKobo: number;
  reason: StudentCreditBackfillSkipReason;
  paymentId?: string;
  /** Still-unapplied remainder on the payment, when one was resolved. */
  availableKobo?: number;
}

export interface StudentCreditBackfillPlan {
  schoolId: string;
  /** Open unapplied exceptions examined in this batch. */
  examinedCount: number;
  /** True when more open exceptions exist beyond --limit. */
  truncated: boolean;
  candidates: StudentCreditBackfillCandidate[];
  skipped: StudentCreditBackfillSkipped[];
  candidateKobo: number;
  skippedKobo: number;
}

export interface StudentCreditBackfillGrantResult {
  paymentId: string;
  studentId: string;
  amountKobo: number;
  reference: string;
  entryId: string;
  replayed: boolean;
  balanceKobo: number;
}

export interface StudentCreditBackfillApplyResult {
  plan: StudentCreditBackfillPlan;
  results: StudentCreditBackfillGrantResult[];
  grantedCount: number;
  replayedCount: number;
  grantedKobo: number;
}

interface ExceptionRow {
  reference: string;
  reason: string;
  invoiceId: string;
  unappliedKobo: number | null;
}

interface PaymentRow {
  id: string;
  invoiceId: string;
  studentId: string;
  amount: number;
  allocatedKobo: number | null;
  status: string;
  paystackReference: string | null;
}

/**
 * The payment id embedded in a reconciliation-exception reference, when it
 * has one: bank transfer `BTX-{paymentId}`, Paystack checkout
 * `PSK-{schoolId}-{paymentId}`. Payment-link exceptions carry the provider
 * reference instead and resolve through payment.paystackReference.
 */
function embeddedPaymentId(schoolId: string, reference: string): string | null {
  if (reference.startsWith("BTX-") && reference.length > 4) {
    return reference.slice(4);
  }
  const pskPrefix = `PSK-${schoolId}-`;
  if (reference.startsWith(pskPrefix) && reference.length > pskPrefix.length) {
    return reference.slice(pskPrefix.length);
  }
  return null;
}

/**
 * Read-only plan for one school. Works with the switch off (review before
 * enablement); the caller reports the switch state alongside it. Runs
 * inside the caller's tenant transaction.
 */
export async function planStudentCreditBackfill(
  db: PrismaClient,
  schoolId: string,
  limit: number,
): Promise<StudentCreditBackfillPlan> {
  const rows = await db.paystackPaymentException.findMany({
    where: {
      schoolId,
      reviewStatus: { in: [...STUDENT_CREDIT_BACKFILL_OPEN_STATUSES] },
      unappliedKobo: { gt: 0 },
    },
    select: { reference: true, reason: true, invoiceId: true, unappliedKobo: true },
    orderBy: [{ createdAt: "asc" }, { reference: "asc" }, { reason: "asc" }],
    take: limit + 1,
  });
  const truncated = rows.length > limit;
  const exceptions = rows.slice(0, limit) as ExceptionRow[];

  const embeddedIds = exceptions
    .map((row) => embeddedPaymentId(schoolId, row.reference))
    .filter((id): id is string => id !== null);
  const providerReferences = exceptions.map((row) => row.reference);
  const payments = exceptions.length === 0 ? [] : await db.payment.findMany({
    where: {
      schoolId,
      OR: [
        ...(embeddedIds.length > 0 ? [{ id: { in: embeddedIds } }] : []),
        { paystackReference: { in: providerReferences } },
      ],
    },
    select: {
      id: true, invoiceId: true, studentId: true, amount: true,
      allocatedKobo: true, status: true, paystackReference: true,
    },
  }) as PaymentRow[];
  const paymentById = new Map(payments.map((payment) => [payment.id, payment]));
  const paymentByProviderReference = new Map(
    payments
      .filter((payment) => payment.paystackReference !== null)
      .map((payment) => [payment.paystackReference!, payment]),
  );
  const resolve = (row: ExceptionRow): PaymentRow | undefined => {
    const embedded = embeddedPaymentId(schoolId, row.reference);
    return (embedded ? paymentById.get(embedded) : undefined)
      ?? paymentByProviderReference.get(row.reference);
  };

  const resolved = exceptions.map((row) => ({ row, payment: resolve(row) }));
  const exceptionsPerPayment = new Map<string, number>();
  for (const { payment } of resolved) {
    if (payment) {
      exceptionsPerPayment.set(payment.id, (exceptionsPerPayment.get(payment.id) ?? 0) + 1);
    }
  }

  const paymentIds = [...exceptionsPerPayment.keys()];
  const grantEntries = paymentIds.length === 0 ? [] : await db.studentCreditEntry.findMany({
    where: {
      schoolId,
      sourcePaymentId: { in: paymentIds },
      kind: { in: ["GRANT", "REVERSE_GRANT"] },
    },
    select: {
      id: true, kind: true, amountKobo: true,
      sourcePaymentId: true, reference: true, reversesEntryId: true,
    },
  });
  const netGrantedByPayment = new Map<string, number>();
  const backfillGrantByPayment = new Map<string, { id: string }>();
  const reversedEntryIds = new Set<string>();
  for (const entry of grantEntries) {
    if (!entry.sourcePaymentId) continue;
    netGrantedByPayment.set(
      entry.sourcePaymentId,
      (netGrantedByPayment.get(entry.sourcePaymentId) ?? 0) + entry.amountKobo,
    );
    if (entry.kind === "GRANT"
      && entry.reference === studentCreditBackfillReference(entry.sourcePaymentId)) {
      backfillGrantByPayment.set(entry.sourcePaymentId, { id: entry.id });
    }
    if (entry.kind === "REVERSE_GRANT" && entry.reversesEntryId) {
      reversedEntryIds.add(entry.reversesEntryId);
    }
  }

  const studentIds = [...new Set(payments.map((payment) => payment.studentId))];
  const students = studentIds.length === 0 ? [] : await db.student.findMany({
    where: { schoolId, id: { in: studentIds } },
    select: { id: true },
  });
  const knownStudentIds = new Set(students.map((student) => student.id));

  const candidates: StudentCreditBackfillCandidate[] = [];
  const skipped: StudentCreditBackfillSkipped[] = [];
  for (const { row, payment } of resolved) {
    const unappliedKobo = row.unappliedKobo ?? 0;
    const skip = (
      reason: StudentCreditBackfillSkipReason,
      extra: Partial<StudentCreditBackfillSkipped> = {},
    ) => {
      skipped.push({
        exceptionReference: row.reference,
        exceptionReason: row.reason,
        invoiceId: row.invoiceId,
        unappliedKobo,
        reason,
        ...extra,
      });
    };
    if (!payment) {
      skip("PAYMENT_NOT_FOUND");
      continue;
    }
    // Still-unapplied remainder, net of grants already taken from this
    // payment — the same arithmetic grantFromUnapplied enforces under the
    // payment lock (NULL allocatedKobo = fully allocated, nothing held).
    const availableKobo = payment.amount
      - (payment.allocatedKobo ?? payment.amount)
      - (netGrantedByPayment.get(payment.id) ?? 0);
    if ((exceptionsPerPayment.get(payment.id) ?? 0) > 1) {
      skip("DUPLICATE_EXCEPTION_FOR_PAYMENT", { paymentId: payment.id, availableKobo });
      continue;
    }
    if (payment.status !== "SUCCESS") {
      skip("PAYMENT_NOT_SUCCESS", { paymentId: payment.id, availableKobo });
      continue;
    }
    if (!knownStudentIds.has(payment.studentId)) {
      skip("STUDENT_NOT_FOUND", { paymentId: payment.id, availableKobo });
      continue;
    }
    const priorBackfillGrant = backfillGrantByPayment.get(payment.id);
    if (priorBackfillGrant) {
      skip(
        reversedEntryIds.has(priorBackfillGrant.id)
          ? "BACKFILL_GRANT_REVERSED"
          : "BACKFILL_GRANT_EXISTS",
        { paymentId: payment.id, availableKobo },
      );
      continue;
    }
    if (availableKobo !== unappliedKobo) {
      skip("AMOUNT_MISMATCH", { paymentId: payment.id, availableKobo });
      continue;
    }
    candidates.push({
      exceptionReference: row.reference,
      exceptionReason: row.reason,
      invoiceId: row.invoiceId,
      paymentId: payment.id,
      paymentInvoiceId: payment.invoiceId,
      studentId: payment.studentId,
      amountKobo: unappliedKobo,
      reference: studentCreditBackfillReference(payment.id),
    });
  }

  return {
    schoolId,
    examinedCount: exceptions.length,
    truncated,
    candidates,
    skipped,
    candidateKobo: candidates.reduce((sum, candidate) => sum + candidate.amountKobo, 0),
    skippedKobo: skipped.reduce((sum, row) => sum + row.unappliedKobo, 0),
  };
}

/**
 * Apply one batch inside the caller's tenant transaction. Refuses while
 * the school's `student-credit` switch is off — the backfill never turns
 * the feature on, and grantFromUnapplied re-checks the switch under the
 * school row lock for every grant. The plan is re-read inside this
 * transaction, so what is granted is what the queue holds now, not what a
 * stale dry-run showed; any grant failure rolls the whole batch back.
 */
export async function applyStudentCreditBackfill(
  db: PrismaClient,
  credit: Pick<StudentCreditService, "config" | "grantFromUnapplied">,
  args: { schoolId: string; actorUserId: string; limit: number },
): Promise<StudentCreditBackfillApplyResult> {
  const config = await credit.config(db, args.schoolId);
  if (!config.enabled) {
    throw new ForbiddenError(
      "STUDENT_CREDIT_DISABLED",
      "The student wallet is switched off for this school. An owner/admin must turn it on (or the operator enable the student-credit switch) before applying the backfill; a dry run can still review the queue.",
    );
  }

  const plan = await planStudentCreditBackfill(db, args.schoolId, args.limit);
  // Student-id order: student row locks are taken in a stable order across
  // the batch, matching the service's lock-order rule.
  const ordered = [...plan.candidates].sort(
    (a, b) => a.studentId.localeCompare(b.studentId) || a.paymentId.localeCompare(b.paymentId),
  );

  const results: StudentCreditBackfillGrantResult[] = [];
  for (const candidate of ordered) {
    const grant = await credit.grantFromUnapplied(db, {
      schoolId: args.schoolId,
      actorUserId: args.actorUserId,
      studentId: candidate.studentId,
      paymentId: candidate.paymentId,
      amountKobo: candidate.amountKobo,
      reference: candidate.reference,
      reason: `Backfill: existing unapplied funds granted as student credit (exception ${candidate.exceptionReference}, ${candidate.exceptionReason})`,
    });
    results.push({
      paymentId: candidate.paymentId,
      studentId: candidate.studentId,
      amountKobo: candidate.amountKobo,
      reference: candidate.reference,
      entryId: grant.entry.id,
      replayed: grant.replayed,
      balanceKobo: grant.balanceKobo,
    });
  }

  const granted = results.filter((result) => !result.replayed);
  const grantedKobo = granted.reduce((sum, result) => sum + result.amountKobo, 0);
  if (granted.length > 0) {
    // Batch summary alongside the per-grant student-credit.granted and
    // exception close-down audits grantFromUnapplied already wrote.
    await db.auditLog.create({
      data: {
        schoolId: args.schoolId,
        userId: args.actorUserId,
        action: "student-credit.backfilled",
        entityType: "school",
        entityId: args.schoolId,
        metadata: {
          examinedCount: plan.examinedCount,
          grantedCount: granted.length,
          grantedKobo,
          replayedCount: results.length - granted.length,
          skippedCount: plan.skipped.length,
          skippedKobo: plan.skippedKobo,
          truncated: plan.truncated,
        },
      },
    });
  }

  return {
    plan,
    results,
    grantedCount: granted.length,
    replayedCount: results.length - granted.length,
    grantedKobo,
  };
}
