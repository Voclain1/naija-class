import { Injectable } from "@nestjs/common";

import type { PrismaClient } from "@school-kit/db";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@school-kit/types";

import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { invoiceAllocatedTotal } from "./payment-invoice-allocations.js";
import { PaymentPlanService } from "./payment-plan.service.js";
import { computeInvoiceStatus } from "./payments.service.js";

// ─── Student credit balances (docs/modules/student-credit.md) ───────────────
//
// Money held for a student — overpayment / unapplied funds granted as
// credit, applied to a later invoice, reversed, or moved to another student
// by the authorised wrong-account flow — as an append-only signed ledger
// (student_credit_entries). Balance = SUM(amount_kobo) per (school,
// student); there is no mutable balance column.
//
// Phase A only: this service, the schema/migration and the feature switch.
// Nothing calls it yet — no controller, no UI, no hook into the payment
// paths — and the "student-credit" switch is off by default, so merging
// this changes no behaviour. The enablement blockers before any school is
// switched on are listed in docs/modules/student-credit.md (exception
// close-down on grant, refund-after-grant, permission, UI).
//
// Contract for callers (the UnappliedFundsService pattern): every method
// runs INSIDE the caller's tenant transaction (`withTenant(schoolId, db =>
// ...)`), so the entry, the invoice recompute and the audit row commit
// together or not at all. The caller owns authentication/authorisation of
// the actor; this service re-validates every row against schoolId, checks
// the feature switch from the locked school row, and records the actor and
// (for wrong-account) the authorisation it was given.
//
// Lock order, everywhere, so concurrent money moves serialise instead of
// deadlocking or overdrawing: school row FOR SHARE (the switch check) →
// student row(s) FOR UPDATE (sorted by id when two) → payment row →
// invoice row. The student lock is what makes the balance check safe: two
// concurrent applies for one student queue on it, and the second re-reads
// the balance the first left behind.
//
// Idempotency: `reference` is unique per (school, kind). A replay with the
// same reference and the same shape returns the original entry
// (`replayed: true`) and writes nothing — including after the switch has
// been turned off, because a replay is not a new grant/apply. The same
// reference with a different shape is a conflict, never a silent second
// interpretation.
//
// The switch gates NEW grants, applies and reallocations. Balance reads and
// reversals deliberately still work with it off: turning the feature off
// must never strand credit a family already has.

/** Keep in sync with the kind CHECK in migration 20270322120000. */
export const STUDENT_CREDIT_KINDS = [
  "GRANT",
  "APPLY",
  "REVERSE_GRANT",
  "REVERSE_APPLY",
  "REFUND_OUT",
  "WRONG_ACCOUNT_OUT",
  "WRONG_ACCOUNT_IN",
  "MANUAL_GRANT",
  "MANUAL_ADJUST",
] as const;

export type StudentCreditKind = (typeof STUDENT_CREDIT_KINDS)[number];

export interface StudentCreditEntryRow {
  id: string;
  schoolId: string;
  studentId: string;
  kind: string;
  amountKobo: number;
  sourcePaymentId: string | null;
  sourceInvoiceId: string | null;
  targetInvoiceId: string | null;
  reversesEntryId: string | null;
  reference: string;
  reason: string | null;
  evidenceNote: string | null;
  createdBy: string | null;
  createdAt: Date;
}

interface ActorArgs {
  schoolId: string;
  /** The staff user performing the action; null only for system callers. */
  actorUserId: string | null;
  ipAddress?: string | null;
  /** Idempotency reference, unique per (school, kind). */
  reference: string;
  reason?: string;
}

export interface GrantFromUnappliedArgs extends ActorArgs {
  studentId: string;
  /** The SUCCESS payment whose unapplied remainder funds the grant. */
  paymentId: string;
  amountKobo: number;
}

export interface ApplyToInvoiceArgs extends ActorArgs {
  studentId: string;
  invoiceId: string;
  /** Omit to apply min(balance, invoice outstanding) — partial credit. */
  amountKobo?: number;
}

export interface ReverseEntryArgs extends ActorArgs {
  entryId: string;
}

export interface ReallocateWrongAccountArgs extends ActorArgs {
  sourceStudentId: string;
  targetStudentId: string;
  amountKobo: number;
  /**
   * The payment that was made for the wrong student, when the money is
   * still unapplied on it. The shortfall between the source student's
   * credit balance and the amount is first granted from that payment's
   * unapplied remainder (reference `${reference}:grant`), so the source
   * balance never goes negative and the payment's funds are consumed once.
   */
  sourcePaymentId?: string;
  /**
   * Wrong-account moves are never routine: the caller must supply who
   * authorised the move, why, and the payer evidence it rests on. The
   * service records all three; enforcing WHO may authorise (owner/admin,
   * or bursar with owner/admin approval) is the future controller's
   * permission check — see the module doc's enablement blockers.
   */
  authorisation: {
    authorisedBy: string;
    reason: string;
    evidenceNote: string;
  };
}

export interface StudentCreditResult {
  entry: StudentCreditEntryRow;
  /** The student's balance after this call (the original balance on replay). */
  balanceKobo: number;
  replayed: boolean;
}

export interface ApplyToInvoiceResult extends StudentCreditResult {
  appliedKobo: number;
  invoiceTotalPaid: number;
  invoiceStatus: string;
}

export interface ReallocateWrongAccountResult {
  outEntry: StudentCreditEntryRow;
  inEntry: StudentCreditEntryRow;
  /** The grant that topped the source balance up from unapplied funds, if any. */
  grantEntry: StudentCreditEntryRow | null;
  sourceBalanceKobo: number;
  targetBalanceKobo: number;
  replayed: boolean;
}

const FEATURE = "student-credit" as const;
const TERMINAL_INVOICE_STATUSES = ["CANCELLED", "DRAFT", "REFUNDED"];

@Injectable()
export class StudentCreditService {
  constructor(
    private readonly features: FeatureSwitchesService,
    private readonly paymentPlan: PaymentPlanService,
  ) {}

  /** Current credit balance. Works with the switch off (never strand credit). */
  async balance(db: PrismaClient, schoolId: string, studentId: string): Promise<number> {
    await this.requireStudent(db, schoolId, studentId, false);
    return this.balanceOf(db, schoolId, studentId);
  }

  /**
   * Grant credit from a payment's unapplied remainder. The payment row is
   * NOT mutated: allocatedKobo keeps meaning "applied to the payment's
   * invoice", and the ledger is what consumes the remainder —
   * allocatedKobo + net GRANTs from the payment can never exceed the
   * payment amount (checked here under the payment lock, and
   * UnappliedFundsService subtracts the same net grants before re-applying,
   * so grant-then-repoint cannot move the same kobo twice).
   */
  async grantFromUnapplied(db: PrismaClient, args: GrantFromUnappliedArgs): Promise<StudentCreditResult> {
    this.requireAmount(args.amountKobo);
    this.requireReference(args.reference);
    await this.lockStudent(db, args.schoolId, args.studentId);
    const existing = await this.findByReference(db, args.schoolId, "GRANT", args.reference);
    if (existing) {
      this.requireSameShape(existing, {
        studentId: args.studentId,
        amountKobo: args.amountKobo,
        sourcePaymentId: args.paymentId,
      });
      return { entry: existing, balanceKobo: await this.balanceOf(db, args.schoolId, args.studentId), replayed: true };
    }
    await this.requireFeatureOn(db, args.schoolId);
    const payment = await this.lockPayment(db, args.schoolId, args.paymentId);
    if (payment.studentId !== args.studentId) {
      throw new ConflictError("STUDENT_CREDIT_PAYMENT_MISMATCH", "This payment belongs to a different student.");
    }
    const available = await this.unappliedAvailable(db, args.schoolId, payment);
    if (args.amountKobo > available) {
      throw new ConflictError(
        "STUDENT_CREDIT_INSUFFICIENT_UNAPPLIED",
        "This payment does not have that much unapplied money left to grant as credit.",
      );
    }
    const entry = await this.insertEntry(db, {
      schoolId: args.schoolId,
      studentId: args.studentId,
      kind: "GRANT",
      amountKobo: args.amountKobo,
      sourcePaymentId: payment.id,
      sourceInvoiceId: payment.invoiceId,
      reference: args.reference,
      reason: args.reason ?? null,
      createdBy: args.actorUserId,
    });
    await this.audit(db, args, "student-credit.granted", entry, {
      studentId: args.studentId,
      paymentId: payment.id,
      amountKobo: args.amountKobo,
    });
    return { entry, balanceKobo: await this.balanceOf(db, args.schoolId, args.studentId), replayed: false };
  }

  /**
   * Apply credit to an invoice: APPLY entry (negative), then the invoice's
   * totalPaid/status/instalments are recomputed from the ledger
   * (invoiceAllocatedTotal counts APPLY/REVERSE_APPLY), never incremented
   * blindly. Partial credit is normal: apply less than the balance, or
   * omit the amount to apply min(balance, outstanding).
   */
  async applyToInvoice(db: PrismaClient, args: ApplyToInvoiceArgs): Promise<ApplyToInvoiceResult> {
    if (args.amountKobo !== undefined) this.requireAmount(args.amountKobo);
    this.requireReference(args.reference);
    await this.lockStudent(db, args.schoolId, args.studentId);
    const existing = await this.findByReference(db, args.schoolId, "APPLY", args.reference);
    if (existing) {
      this.requireSameShape(existing, {
        studentId: args.studentId,
        ...(args.amountKobo !== undefined ? { amountKobo: -args.amountKobo } : {}),
        targetInvoiceId: args.invoiceId,
      });
      const invoice = await this.requireInvoice(db, args.schoolId, args.invoiceId);
      return {
        entry: existing,
        balanceKobo: await this.balanceOf(db, args.schoolId, args.studentId),
        replayed: true,
        appliedKobo: -existing.amountKobo,
        invoiceTotalPaid: invoice.totalPaid,
        invoiceStatus: invoice.status,
      };
    }
    await this.requireFeatureOn(db, args.schoolId);
    const invoice = await this.lockInvoice(db, args.schoolId, args.invoiceId);
    if (invoice.studentId !== args.studentId) {
      throw new ConflictError("STUDENT_CREDIT_INVOICE_MISMATCH", "This invoice belongs to a different student.");
    }
    if (TERMINAL_INVOICE_STATUSES.includes(invoice.status)) {
      throw new ConflictError("STUDENT_CREDIT_INVOICE_NOT_PAYABLE", "This invoice cannot take payments.");
    }
    const balance = await this.balanceOf(db, args.schoolId, args.studentId);
    const allocated = await invoiceAllocatedTotal(db, args.schoolId, invoice.id);
    const outstanding = Math.max(0, invoice.totalDue - allocated);
    const applied = args.amountKobo ?? Math.min(balance, outstanding);
    if (applied <= 0) {
      throw new ConflictError(
        balance <= 0 ? "STUDENT_CREDIT_INSUFFICIENT_BALANCE" : "STUDENT_CREDIT_INVOICE_SETTLED",
        balance <= 0 ? "This student has no credit balance to apply." : "This invoice has no balance outstanding.",
      );
    }
    if (applied > balance) {
      throw new ConflictError("STUDENT_CREDIT_INSUFFICIENT_BALANCE", "This student does not have that much credit.");
    }
    if (applied > outstanding) {
      throw new ConflictError(
        "STUDENT_CREDIT_EXCEEDS_INVOICE_BALANCE",
        "That is more than this invoice still owes. Apply the outstanding balance or less; the rest stays as credit.",
      );
    }
    const entry = await this.insertEntry(db, {
      schoolId: args.schoolId,
      studentId: args.studentId,
      kind: "APPLY",
      amountKobo: -applied,
      targetInvoiceId: invoice.id,
      reference: args.reference,
      reason: args.reason ?? null,
      createdBy: args.actorUserId,
    });
    const { totalPaid, status } = await this.recomputeInvoice(db, args.schoolId, invoice);
    await this.audit(db, args, "student-credit.applied", entry, {
      studentId: args.studentId,
      invoiceId: invoice.id,
      amountKobo: applied,
      invoiceTotalPaid: totalPaid,
    });
    await db.auditLog.create({
      data: {
        schoolId: args.schoolId,
        userId: args.actorUserId,
        action: "invoice.payment-applied",
        entityType: "invoice",
        entityId: invoice.id,
        ipAddress: args.ipAddress ?? null,
        metadata: { studentCreditEntryId: entry.id, appliedKobo: applied, newTotalPaid: totalPaid },
      },
    });
    return {
      entry,
      balanceKobo: await this.balanceOf(db, args.schoolId, args.studentId),
      replayed: false,
      appliedKobo: applied,
      invoiceTotalPaid: totalPaid,
      invoiceStatus: status,
    };
  }

  /**
   * Reverse a GRANT or APPLY entry with its opposite entry. The original
   * row never changes; an entry is reversed at most once (partial unique
   * index on reverses_entry_id, checked here first for a clean error).
   * Works with the switch off — reversing is how stranded credit is freed.
   * Wrong-account legs are not reversed here: move the money back with a
   * new authorised reallocation so both students keep a dual-entry trail.
   */
  async reverseEntry(db: PrismaClient, args: ReverseEntryArgs): Promise<StudentCreditResult> {
    this.requireReference(args.reference);
    const original = await db.studentCreditEntry.findFirst({
      where: { id: args.entryId, schoolId: args.schoolId },
    });
    if (!original) throw new NotFoundError("Credit entry not found.");
    await this.lockStudent(db, args.schoolId, original.studentId);
    const reversalKind: StudentCreditKind | null =
      original.kind === "GRANT" || original.kind === "MANUAL_GRANT"
        ? "REVERSE_GRANT"
        : original.kind === "APPLY"
          ? "REVERSE_APPLY"
          : null;
    if (!reversalKind) {
      throw new ConflictError(
        "STUDENT_CREDIT_NOT_REVERSIBLE",
        "Only a grant or an application can be reversed. Move wrong-account money back with a new authorised reallocation.",
      );
    }
    const existing = await this.findByReference(db, args.schoolId, reversalKind, args.reference);
    if (existing) {
      this.requireSameShape(existing, { studentId: original.studentId, reversesEntryId: original.id });
      return { entry: existing, balanceKobo: await this.balanceOf(db, args.schoolId, original.studentId), replayed: true };
    }
    const already = await db.studentCreditEntry.findFirst({
      where: { schoolId: args.schoolId, reversesEntryId: original.id },
    });
    if (already) {
      throw new ConflictError("STUDENT_CREDIT_ALREADY_REVERSED", "This credit entry has already been reversed.");
    }
    if (reversalKind === "REVERSE_GRANT") {
      const balance = await this.balanceOf(db, args.schoolId, original.studentId);
      if (balance < original.amountKobo) {
        throw new ConflictError(
          "STUDENT_CREDIT_ALREADY_SPENT",
          "This credit has already been applied or moved, so the grant cannot be reversed. Reverse the application first.",
        );
      }
    }
    const entry = await this.insertEntry(db, {
      schoolId: args.schoolId,
      studentId: original.studentId,
      kind: reversalKind,
      amountKobo: -original.amountKobo,
      sourcePaymentId: original.sourcePaymentId,
      sourceInvoiceId: original.sourceInvoiceId,
      targetInvoiceId: original.targetInvoiceId,
      reversesEntryId: original.id,
      reference: args.reference,
      reason: args.reason ?? null,
      createdBy: args.actorUserId,
    });
    if (reversalKind === "REVERSE_APPLY" && original.targetInvoiceId) {
      const invoice = await this.lockInvoice(db, args.schoolId, original.targetInvoiceId);
      await this.recomputeInvoice(db, args.schoolId, invoice);
    }
    await this.audit(db, args, "student-credit.reversed", entry, {
      studentId: original.studentId,
      reversedEntryId: original.id,
      reversedKind: original.kind,
      amountKobo: entry.amountKobo,
    });
    return { entry, balanceKobo: await this.balanceOf(db, args.schoolId, original.studentId), replayed: false };
  }

  /**
   * Wrong-account correction: a parent paid student A, meant student B.
   * Dual entry in one transaction — WRONG_ACCOUNT_OUT (−) on A,
   * WRONG_ACCOUNT_IN (+) on B, one shared reference, net zero across the
   * school. Same school only; authorisation, reason and payer evidence are
   * required and recorded. If the money is still unapplied on the source
   * payment, the shortfall is granted to A first (see sourcePaymentId), so
   * A's balance never goes negative. If A's credit was already applied to
   * A's invoice, reverse that application first — this method refuses
   * rather than silently unpicking an invoice.
   */
  async reallocateWrongAccount(
    db: PrismaClient,
    args: ReallocateWrongAccountArgs,
  ): Promise<ReallocateWrongAccountResult> {
    this.requireAmount(args.amountKobo);
    this.requireReference(args.reference);
    if (args.sourceStudentId === args.targetStudentId) {
      throw new ValidationError("STUDENT_CREDIT_SAME_STUDENT", "The source and target students are the same.");
    }
    const { authorisedBy, reason, evidenceNote } = args.authorisation ?? ({} as ReallocateWrongAccountArgs["authorisation"]);
    if (!authorisedBy?.trim() || !reason?.trim() || !evidenceNote?.trim()) {
      throw new ValidationError(
        "STUDENT_CREDIT_AUTHORISATION_REQUIRED",
        "A wrong-account move needs who authorised it, the reason, and the payer evidence it rests on.",
      );
    }
    // Both student rows, sorted, before payment/invoice: the global lock
    // order, and two opposite reallocations cannot deadlock each other.
    for (const studentId of [args.sourceStudentId, args.targetStudentId].sort()) {
      await this.lockStudent(db, args.schoolId, studentId);
    }
    const existingOut = await this.findByReference(db, args.schoolId, "WRONG_ACCOUNT_OUT", args.reference);
    if (existingOut) {
      this.requireSameShape(existingOut, { studentId: args.sourceStudentId, amountKobo: -args.amountKobo });
      const existingIn = await this.findByReference(db, args.schoolId, "WRONG_ACCOUNT_IN", args.reference);
      if (!existingIn) {
        // Cannot happen: both legs commit in one transaction. Refuse rather
        // than guess if the ledger ever disagrees.
        throw new ConflictError("STUDENT_CREDIT_LEDGER_INCONSISTENT", "This reallocation is incomplete. Escalate before retrying.");
      }
      this.requireSameShape(existingIn, { studentId: args.targetStudentId, amountKobo: args.amountKobo });
      return {
        outEntry: existingOut,
        inEntry: existingIn,
        grantEntry: await this.findByReference(db, args.schoolId, "GRANT", `${args.reference}:grant`),
        sourceBalanceKobo: await this.balanceOf(db, args.schoolId, args.sourceStudentId),
        targetBalanceKobo: await this.balanceOf(db, args.schoolId, args.targetStudentId),
        replayed: true,
      };
    }
    await this.requireFeatureOn(db, args.schoolId);

    let grantEntry: StudentCreditEntryRow | null = null;
    const sourceBalance = await this.balanceOf(db, args.schoolId, args.sourceStudentId);
    if (sourceBalance < args.amountKobo) {
      if (!args.sourcePaymentId) {
        throw new ConflictError(
          "STUDENT_CREDIT_INSUFFICIENT_BALANCE",
          "The source student does not have that much credit. If the money is still unapplied on the payment, pass the payment; if it was applied to an invoice, reverse that application first.",
        );
      }
      const payment = await this.lockPayment(db, args.schoolId, args.sourcePaymentId);
      if (payment.studentId !== args.sourceStudentId) {
        throw new ConflictError("STUDENT_CREDIT_PAYMENT_MISMATCH", "This payment belongs to a different student.");
      }
      const shortfall = args.amountKobo - sourceBalance;
      const available = await this.unappliedAvailable(db, args.schoolId, payment);
      if (shortfall > available) {
        throw new ConflictError(
          "STUDENT_CREDIT_INSUFFICIENT_UNAPPLIED",
          "The source student's credit plus this payment's unapplied money do not cover the amount.",
        );
      }
      grantEntry = await this.insertEntry(db, {
        schoolId: args.schoolId,
        studentId: args.sourceStudentId,
        kind: "GRANT",
        amountKobo: shortfall,
        sourcePaymentId: payment.id,
        sourceInvoiceId: payment.invoiceId,
        reference: `${args.reference}:grant`,
        reason,
        evidenceNote,
        createdBy: args.actorUserId,
      });
      await this.audit(db, args, "student-credit.granted", grantEntry, {
        studentId: args.sourceStudentId,
        paymentId: payment.id,
        amountKobo: shortfall,
        wrongAccountReference: args.reference,
      });
    }

    const shared = {
      schoolId: args.schoolId,
      sourcePaymentId: args.sourcePaymentId ?? null,
      reference: args.reference,
      reason,
      evidenceNote,
      createdBy: args.actorUserId,
    };
    const outEntry = await this.insertEntry(db, {
      ...shared,
      studentId: args.sourceStudentId,
      kind: "WRONG_ACCOUNT_OUT",
      amountKobo: -args.amountKobo,
    });
    const inEntry = await this.insertEntry(db, {
      ...shared,
      studentId: args.targetStudentId,
      kind: "WRONG_ACCOUNT_IN",
      amountKobo: args.amountKobo,
    });
    await this.audit(db, args, "student-credit.wrong-account-out", outEntry, {
      studentId: args.sourceStudentId,
      targetStudentId: args.targetStudentId,
      amountKobo: args.amountKobo,
      authorisedBy,
      ...(args.sourcePaymentId ? { paymentId: args.sourcePaymentId } : {}),
    });
    await this.audit(db, args, "student-credit.wrong-account-in", inEntry, {
      studentId: args.targetStudentId,
      sourceStudentId: args.sourceStudentId,
      amountKobo: args.amountKobo,
      authorisedBy,
      ...(args.sourcePaymentId ? { paymentId: args.sourcePaymentId } : {}),
    });
    return {
      outEntry,
      inEntry,
      grantEntry,
      sourceBalanceKobo: await this.balanceOf(db, args.schoolId, args.sourceStudentId),
      targetBalanceKobo: await this.balanceOf(db, args.schoolId, args.targetStudentId),
      replayed: false,
    };
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private requireAmount(amountKobo: number): void {
    if (!Number.isInteger(amountKobo) || amountKobo <= 0) {
      throw new ValidationError("STUDENT_CREDIT_INVALID_AMOUNT", "The amount must be a positive whole number of kobo.");
    }
  }

  private requireReference(reference: string): void {
    if (!reference?.trim()) {
      throw new ValidationError("STUDENT_CREDIT_REFERENCE_REQUIRED", "An idempotency reference is required.");
    }
  }

  /** The switch check, from the school row locked FOR SHARE in this tx. */
  private async requireFeatureOn(db: PrismaClient, schoolId: string): Promise<void> {
    const [school] = await db.$queryRaw<{ feature_switches: unknown }[]>`
      SELECT feature_switches FROM schools WHERE id = ${schoolId} FOR SHARE`;
    if (!school) throw new NotFoundError("School not found.");
    if (!this.features.isOnFromStored(FEATURE, school.feature_switches)) {
      throw new ForbiddenError("STUDENT_CREDIT_DISABLED", "Student credit balances are switched off for this school.");
    }
  }

  private async requireStudent(
    db: PrismaClient,
    schoolId: string,
    studentId: string,
    lock: boolean,
  ): Promise<void> {
    const rows = lock
      ? await db.$queryRaw<{ id: string }[]>`
          SELECT id FROM students WHERE school_id = ${schoolId} AND id = ${studentId} FOR UPDATE`
      : await db.$queryRaw<{ id: string }[]>`
          SELECT id FROM students WHERE school_id = ${schoolId} AND id = ${studentId}`;
    if (!rows[0]) throw new NotFoundError("Student not found.");
  }

  private lockStudent(db: PrismaClient, schoolId: string, studentId: string): Promise<void> {
    return this.requireStudent(db, schoolId, studentId, true);
  }

  private async lockPayment(db: PrismaClient, schoolId: string, paymentId: string) {
    await db.$queryRaw`SELECT id FROM payments WHERE school_id = ${schoolId} AND id = ${paymentId} FOR UPDATE`;
    const payment = await db.payment.findFirst({
      where: { id: paymentId, schoolId },
      select: { id: true, invoiceId: true, studentId: true, amount: true, allocatedKobo: true, status: true },
    });
    if (!payment) throw new NotFoundError("Payment not found.");
    if (payment.status !== "SUCCESS") {
      throw new ConflictError("STUDENT_CREDIT_PAYMENT_REVERSED", "This payment was reversed; there is no money to grant.");
    }
    return payment;
  }

  private async requireInvoice(db: PrismaClient, schoolId: string, invoiceId: string) {
    const invoice = await db.invoice.findFirst({
      where: { id: invoiceId, schoolId },
      select: { id: true, studentId: true, status: true, totalDue: true, totalPaid: true, dueDate: true },
    });
    if (!invoice) throw new NotFoundError("Invoice not found.");
    return invoice;
  }

  private async lockInvoice(db: PrismaClient, schoolId: string, invoiceId: string) {
    await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${schoolId} AND id = ${invoiceId} FOR UPDATE`;
    return this.requireInvoice(db, schoolId, invoiceId);
  }

  private async balanceOf(db: PrismaClient, schoolId: string, studentId: string): Promise<number> {
    const result = await db.studentCreditEntry.aggregate({
      where: { schoolId, studentId },
      _sum: { amountKobo: true },
    });
    return result._sum.amountKobo ?? 0;
  }

  /**
   * Unapplied money still available on a payment: the unapplied remainder
   * (NULL allocatedKobo = fully allocated, so nothing) minus net grants
   * already taken from it. REVERSE_GRANT rows carry the source payment and
   * a negative amount, so the net is a plain sum over both kinds.
   */
  private async unappliedAvailable(
    db: PrismaClient,
    schoolId: string,
    payment: { id: string; amount: number; allocatedKobo: number | null },
  ): Promise<number> {
    const unapplied = payment.amount - (payment.allocatedKobo ?? payment.amount);
    if (unapplied <= 0) return 0;
    const granted = await db.studentCreditEntry.aggregate({
      where: { schoolId, sourcePaymentId: payment.id, kind: { in: ["GRANT", "REVERSE_GRANT"] } },
      _sum: { amountKobo: true },
    });
    return unapplied - (granted._sum.amountKobo ?? 0);
  }

  private findByReference(
    db: PrismaClient,
    schoolId: string,
    kind: StudentCreditKind,
    reference: string,
  ): Promise<StudentCreditEntryRow | null> {
    return db.studentCreditEntry.findFirst({ where: { schoolId, kind, reference } });
  }

  private requireSameShape(
    existing: StudentCreditEntryRow,
    expected: Partial<Pick<StudentCreditEntryRow, "studentId" | "amountKobo" | "sourcePaymentId" | "targetInvoiceId" | "reversesEntryId">>,
  ): void {
    for (const [key, value] of Object.entries(expected)) {
      if (existing[key as keyof typeof expected] !== value) {
        throw new ConflictError(
          "STUDENT_CREDIT_REFERENCE_REUSED",
          "This reference was already used for a different credit entry. Use a new reference.",
        );
      }
    }
  }

  private insertEntry(
    db: PrismaClient,
    data: {
      schoolId: string;
      studentId: string;
      kind: StudentCreditKind;
      amountKobo: number;
      sourcePaymentId?: string | null;
      sourceInvoiceId?: string | null;
      targetInvoiceId?: string | null;
      reversesEntryId?: string | null;
      reference: string;
      reason?: string | null;
      evidenceNote?: string | null;
      createdBy: string | null;
    },
  ): Promise<StudentCreditEntryRow> {
    return db.studentCreditEntry.create({
      data: {
        schoolId: data.schoolId,
        studentId: data.studentId,
        kind: data.kind,
        amountKobo: data.amountKobo,
        sourcePaymentId: data.sourcePaymentId ?? null,
        sourceInvoiceId: data.sourceInvoiceId ?? null,
        targetInvoiceId: data.targetInvoiceId ?? null,
        reversesEntryId: data.reversesEntryId ?? null,
        reference: data.reference,
        reason: data.reason ?? null,
        evidenceNote: data.evidenceNote ?? null,
        createdBy: data.createdBy,
      },
    });
  }

  /** Recompute totalPaid/status/instalments from the ledger. A terminal
   * invoice keeps its status; only its total moves (the unapplied-funds
   * rule), so reversing an application on a since-cancelled invoice still
   * frees the credit without resurrecting the invoice. */
  private async recomputeInvoice(
    db: PrismaClient,
    schoolId: string,
    invoice: { id: string; status: string; totalDue: number; dueDate: Date | null },
  ): Promise<{ totalPaid: number; status: string }> {
    const totalPaid = await invoiceAllocatedTotal(db, schoolId, invoice.id);
    if (TERMINAL_INVOICE_STATUSES.includes(invoice.status)) {
      await db.invoice.update({ where: { id: invoice.id }, data: { totalPaid } });
      return { totalPaid, status: invoice.status };
    }
    const status = computeInvoiceStatus(totalPaid, invoice.totalDue, invoice.dueDate);
    await db.invoice.update({ where: { id: invoice.id }, data: { totalPaid, status } });
    await this.paymentPlan.recomputeInstallmentsPaid(db, invoice.id, totalPaid);
    return { totalPaid, status };
  }

  private async audit(
    db: PrismaClient,
    args: ActorArgs,
    action: string,
    entry: StudentCreditEntryRow,
    metadata: Record<string, string | number>,
  ): Promise<void> {
    await db.auditLog.create({
      data: {
        schoolId: args.schoolId,
        userId: args.actorUserId,
        action,
        entityType: "student_credit_entry",
        entityId: entry.id,
        ipAddress: args.ipAddress ?? null,
        metadata: { reference: entry.reference, kind: entry.kind, ...metadata },
      },
    });
  }
}
