import { Injectable } from "@nestjs/common";

import type { PrismaClient } from "@school-kit/db";
import {
  ConflictError, ForbiddenError, NotFoundError, ValidationError,
  parseFeatureSwitches,
  STUDENT_CREDIT_AUTO_APPLY_MODES, STUDENT_WALLET_PAYMENT_PREFERENCES,
  type StudentCreditAutoApplyMode, type StudentWalletPaymentPreference,
} from "@school-kit/types";

import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { invoiceAllocatedTotal } from "./payment-invoice-allocations.js";
import { PaymentPlanService } from "./payment-plan.service.js";
import { computeInvoiceStatus } from "./invoice-status.js";

// ─── Student credit balances (docs/modules/student-credit.md) ───────────────
//
// Money held for a student — overpayment / unapplied funds granted as
// credit, applied to a later invoice, reversed, or moved to another student
// by the authorised wrong-account flow — as an append-only signed ledger
// (student_credit_entries). Balance = SUM(amount_kobo) per (school,
// student); there is no mutable balance column.
//
// Phase B hooks the excess paths (Paystack / payment link / bank transfer /
// confirmed manual overpayment), auto-apply on invoice issue, refund-after-
// grant and the controller into this service. The "student-credit" switch
// is still off by default: with it off, excess stays unapplied with an OPEN
// exception exactly as before, and only balance reads, reversals and
// refund-out of existing credit work. Bursary/parent UI is deferred (module
// doc §6); the API and parent-portal payload carry the figures.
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

export interface ManualCreditArgs extends ActorArgs {
  studentId: string;
  /** Positive kobo, except manualAdjust where it is signed. */
  amountKobo: number;
  reason: string;
}

export interface StudentCreditConfig {
  /** Effective: school toggle on and platform kill switch not disabling it. */
  enabled: boolean;
  schoolEnabled: boolean;
  platformDisabled: boolean;
  paymentPreference: StudentWalletPaymentPreference;
  autoApply: StudentCreditAutoApplyMode;
}

const AUTO_APPLY_MODES: readonly string[] = STUDENT_CREDIT_AUTO_APPLY_MODES;
const PAYMENT_PREFERENCES: readonly string[] = STUDENT_WALLET_PAYMENT_PREFERENCES;

function parseAutoApply(raw: string | null | undefined): StudentCreditAutoApplyMode {
  return (AUTO_APPLY_MODES.includes(raw ?? "") ? raw : "OFF") as StudentCreditAutoApplyMode;
}

function parsePaymentPreference(raw: string | null | undefined): StudentWalletPaymentPreference {
  return (PAYMENT_PREFERENCES.includes(raw ?? "") ? raw : "INVOICE_FIRST") as StudentWalletPaymentPreference;
}

interface SchoolConfigRow {
  feature_switches: unknown;
  student_credit_auto_apply: string;
  student_wallet_payment_preference: string;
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
    await this.syncExceptionAfterGrant(db, args, payment);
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
    return this.reverseEntryLocked(db, args, original);
  }

  /** reverseEntry with the student lock already held (refund path). */
  private async reverseEntryLocked(
    db: PrismaClient, args: ReverseEntryArgs, original: StudentCreditEntryRow,
  ): Promise<StudentCreditResult> {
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
    if (reversalKind === "REVERSE_GRANT" && original.sourcePaymentId) {
      await this.syncExceptionAfterGrantReversal(db, args, original.sourcePaymentId);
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
      await this.syncExceptionAfterGrant(db, args, payment);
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


  // ─── Phase B: excess hooks, manual flows, refund, auto-apply ─────────────

  /** Wallet toggle + preference + auto-apply for the school. Readable off. */
  async config(db: PrismaClient, schoolId: string): Promise<StudentCreditConfig> {
    const [school] = await db.$queryRaw<SchoolConfigRow[]>`
      SELECT feature_switches, student_credit_auto_apply, student_wallet_payment_preference
      FROM schools WHERE id = ${schoolId}`;
    if (!school) throw new NotFoundError("School not found.");
    return this.configFromRow(school);
  }

  private configFromRow(school: SchoolConfigRow): StudentCreditConfig {
    return {
      enabled: this.features.isOnFromStored(FEATURE, school.feature_switches),
      schoolEnabled: parseFeatureSwitches(school.feature_switches)[FEATURE],
      platformDisabled: this.features.isPlatformDisabled(FEATURE),
      paymentPreference: parsePaymentPreference(school.student_wallet_payment_preference),
      autoApply: parseAutoApply(school.student_credit_auto_apply),
    };
  }

  /**
   * Save wallet settings in one locked, audited write. The controller owns
   * authorisation: enabled/paymentPreference are owner/admin only;
   * autoApply keeps the bursar adjust path. The stored toggle reuses the
   * `student-credit` feature switch, so every money path keeps checking
   * the same value and FEATURES_DISABLED still wins. Other/unknown switch
   * keys are preserved. Turning off never strands existing credit.
   */
  async setConfig(
    db: PrismaClient,
    args: {
      schoolId: string; actorUserId: string; ipAddress?: string | null;
      enabled?: boolean; paymentPreference?: StudentWalletPaymentPreference;
      autoApply?: StudentCreditAutoApplyMode;
    },
  ): Promise<StudentCreditConfig> {
    if (args.enabled === undefined && args.paymentPreference === undefined && args.autoApply === undefined) {
      throw new ValidationError("STUDENT_WALLET_CONFIG_EMPTY", "Choose at least one student wallet setting to save.");
    }
    if (args.autoApply !== undefined && !AUTO_APPLY_MODES.includes(args.autoApply)) {
      throw new ValidationError("STUDENT_CREDIT_INVALID_AUTO_APPLY", "Unknown auto-apply mode.");
    }
    if (args.paymentPreference !== undefined && !PAYMENT_PREFERENCES.includes(args.paymentPreference)) {
      throw new ValidationError("STUDENT_WALLET_INVALID_PAYMENT_PREFERENCE", "Unknown payment preference.");
    }
    const [school] = await db.$queryRaw<SchoolConfigRow[]>`
      SELECT feature_switches, student_credit_auto_apply, student_wallet_payment_preference
      FROM schools WHERE id = ${args.schoolId} FOR UPDATE`;
    if (!school) throw new NotFoundError("School not found.");
    const previous = this.configFromRow(school);
    const stored = school.feature_switches;
    const featureSwitches = {
      ...(stored !== null && typeof stored === "object" && !Array.isArray(stored)
        ? (stored as Record<string, unknown>) : {}),
      ...(args.enabled === undefined ? {} : { [FEATURE]: args.enabled }),
    };
    await db.school.update({
      where: { id: args.schoolId },
      data: {
        featureSwitches: featureSwitches as never,
        ...(args.paymentPreference === undefined
          ? {} : { studentWalletPaymentPreference: args.paymentPreference }),
        ...(args.autoApply === undefined ? {} : { studentCreditAutoApply: args.autoApply }),
      },
    });
    const next: StudentCreditConfig = {
      ...previous,
      schoolEnabled: args.enabled ?? previous.schoolEnabled,
      enabled: !previous.platformDisabled && (args.enabled ?? previous.schoolEnabled),
      paymentPreference: args.paymentPreference ?? previous.paymentPreference,
      autoApply: args.autoApply ?? previous.autoApply,
    };
    await db.auditLog.create({
      data: {
        schoolId: args.schoolId, userId: args.actorUserId,
        action: args.enabled === undefined && args.paymentPreference === undefined
          ? "student-credit.config" : "student-wallet.config",
        entityType: "school", entityId: args.schoolId, ipAddress: args.ipAddress ?? null,
        metadata: {
          enabled: next.schoolEnabled, previousEnabled: previous.schoolEnabled,
          paymentPreference: next.paymentPreference,
          previousPaymentPreference: previous.paymentPreference,
          autoApply: next.autoApply, previousAutoApply: previous.autoApply,
        },
      },
    });
    return next;
  }

  /** Back-compat wrapper for the auto-apply-only callers/tests. */
  async setAutoApply(
    db: PrismaClient,
    args: { schoolId: string; actorUserId: string; ipAddress?: string | null; autoApply: StudentCreditAutoApplyMode },
  ): Promise<StudentCreditConfig> {
    return this.setConfig(db, args);
  }

  /** Call after the config transaction commits, so this process sees it now. */
  invalidateConfigCache(schoolId: string): void {
    this.features.invalidate(schoolId);
  }

  /**
   * Whether the school holds any credit entry at all. Drives the bursary
   * UI's flag-off reachability: switch off + no entries = no credit UI;
   * switch off + entries = ledger/refund/reverse stay reachable so credit
   * is never stranded. Works flag-off.
   */
  async hasCreditEntries(db: PrismaClient, schoolId: string): Promise<boolean> {
    const count = await db.studentCreditEntry.count({ where: { schoolId } });
    return count > 0;
  }

  /** Ledger history, newest first. Works flag-off. */
  async listEntries(db: PrismaClient, schoolId: string, studentId: string, limit = 100): Promise<StudentCreditEntryRow[]> {
    await this.requireStudent(db, schoolId, studentId, false);
    return db.studentCreditEntry.findMany({
      where: { schoolId, studentId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: Math.min(Math.max(limit, 1), 200),
    });
  }

  /**
   * Excess-path preparation: if the switch is on, take the student lock
   * BEFORE the caller locks the invoice, preserving the global lock order
   * (school → student → payment → invoice) against a concurrent apply.
   * Flag off: no student lock, the caller's existing order is untouched.
   */
  async prepareExcess(db: PrismaClient, schoolId: string, studentId: string): Promise<boolean> {
    const state = await this.schoolState(db, schoolId);
    if (!state.enabled) return false;
    await this.lockStudent(db, schoolId, studentId);
    return true;
  }

  /** Lock the student row (refund path, before the invoice lock). */
  async lockStudentForCredit(db: PrismaClient, schoolId: string, studentId: string): Promise<void> {
    await this.lockStudent(db, schoolId, studentId);
  }

  /**
   * Grant a payment's surplus as credit when the switch is on; a no-op
   * returning null when it is off, so excess paths keep today's behaviour
   * (unapplied funds + OPEN exception) exactly. Reference
   * `credit-grant:{paymentId}` makes a webhook/approval replay grant once.
   * The caller must have run prepareExcess (student lock) before locking
   * the invoice, or accept the grant's own locking.
   */
  async grantExcessIfEnabled(
    db: PrismaClient,
    args: { schoolId: string; studentId: string; paymentId: string; amountKobo: number; actorUserId: string | null; ipAddress?: string | null },
  ): Promise<StudentCreditResult | null> {
    if (args.amountKobo <= 0) return null;
    const state = await this.schoolState(db, args.schoolId);
    if (!state.enabled) return null;
    return this.grantFromUnapplied(db, {
      schoolId: args.schoolId, actorUserId: args.actorUserId, ipAddress: args.ipAddress ?? null,
      studentId: args.studentId, paymentId: args.paymentId, amountKobo: args.amountKobo,
      reference: `credit-grant:${args.paymentId}`,
      reason: "Overpayment held as credit on the student's account",
    });
  }

  /**
   * Grant a verified wallet top-up (purpose = WALLET, no invoice) in full.
   * Called inside the Paystack success transaction, after the payment has
   * been claimed SUCCESS with allocatedKobo = 0, so the whole amount is the
   * unapplied remainder and the same cap as grantFromUnapplied applies:
   * allocated + net grants can never exceed the payment amount.
   *
   * Deliberately NO switch check: initiation is gated on the switch, but
   * once Paystack has verified the parent's money the grant must land even
   * if the school switched the wallet off mid-checkout — refusing would
   * strand real money with no invoice to reconcile against. Reference
   * `wallet-topup:{paymentId}` makes webhook/verify replays grant once.
   */
  async grantWalletTopUp(
    db: PrismaClient,
    args: { schoolId: string; studentId: string; paymentId: string; amountKobo: number; actorUserId: string | null; ipAddress?: string | null },
  ): Promise<StudentCreditResult> {
    this.requireAmount(args.amountKobo);
    const reference = `wallet-topup:${args.paymentId}`;
    await this.lockStudent(db, args.schoolId, args.studentId);
    const existing = await this.findByReference(db, args.schoolId, "GRANT", reference);
    if (existing) {
      this.requireSameShape(existing, {
        studentId: args.studentId,
        amountKobo: args.amountKobo,
        sourcePaymentId: args.paymentId,
      });
      return { entry: existing, balanceKobo: await this.balanceOf(db, args.schoolId, args.studentId), replayed: true };
    }
    const payment = await this.lockPayment(db, args.schoolId, args.paymentId);
    if (payment.purpose !== "WALLET" || payment.invoiceId !== null) {
      throw new ConflictError("STUDENT_CREDIT_PAYMENT_MISMATCH", "This payment is not a wallet top-up.");
    }
    if (payment.studentId !== args.studentId) {
      throw new ConflictError("STUDENT_CREDIT_PAYMENT_MISMATCH", "This payment belongs to a different student.");
    }
    const available = await this.unappliedAvailable(db, args.schoolId, payment);
    if (args.amountKobo > available) {
      throw new ConflictError(
        "STUDENT_CREDIT_INSUFFICIENT_UNAPPLIED",
        "This top-up does not have that much unapplied money left to grant as credit.",
      );
    }
    const entry = await this.insertEntry(db, {
      schoolId: args.schoolId,
      studentId: args.studentId,
      kind: "GRANT",
      amountKobo: args.amountKobo,
      sourcePaymentId: payment.id,
      sourceInvoiceId: null,
      reference,
      reason: "Parent wallet top-up",
      createdBy: args.actorUserId,
    });
    await this.audit(db, { ...args, reference }, "student-credit.granted", entry, {
      studentId: args.studentId,
      paymentId: payment.id,
      amountKobo: args.amountKobo,
      purpose: "WALLET",
    });
    return { entry, balanceKobo: await this.balanceOf(db, args.schoolId, args.studentId), replayed: false };
  }

  /** Manual grant (owner/admin): credit with no payment behind it. Reason required. */
  async manualGrant(db: PrismaClient, args: ManualCreditArgs): Promise<StudentCreditResult> {
    return this.manualEntry(db, args, "MANUAL_GRANT", args.amountKobo, "student-credit.manual-granted", true);
  }

  /** Signed manual adjustment (owner/admin). Never drives the balance negative. */
  async manualAdjust(db: PrismaClient, args: ManualCreditArgs): Promise<StudentCreditResult> {
    if (!Number.isInteger(args.amountKobo) || args.amountKobo === 0) {
      throw new ValidationError("STUDENT_CREDIT_INVALID_AMOUNT", "The adjustment must be a non-zero whole number of kobo.");
    }
    return this.manualEntry(db, args, "MANUAL_ADJUST", args.amountKobo, "student-credit.adjusted", true);
  }

  /**
   * Pay credit back out to the payer (owner/admin records the school's own
   * repayment; no provider movement happens here). Works flag-off: turning
   * the feature off must never strand a family's money.
   */
  async refundOut(db: PrismaClient, args: ManualCreditArgs): Promise<StudentCreditResult> {
    return this.manualEntry(db, args, "REFUND_OUT", -args.amountKobo, "student-credit.refunded-out", false);
  }

  private async manualEntry(
    db: PrismaClient, args: ManualCreditArgs, kind: StudentCreditKind,
    signedAmount: number, auditAction: string, requiresFeature: boolean,
  ): Promise<StudentCreditResult> {
    if (kind !== "MANUAL_ADJUST") this.requireAmount(args.amountKobo);
    this.requireReference(args.reference);
    if (!args.reason?.trim()) {
      throw new ValidationError("STUDENT_CREDIT_REASON_REQUIRED", "A reason is required and is recorded on the ledger.");
    }
    await this.lockStudent(db, args.schoolId, args.studentId);
    const existing = await this.findByReference(db, args.schoolId, kind, args.reference);
    if (existing) {
      this.requireSameShape(existing, { studentId: args.studentId, amountKobo: signedAmount });
      return { entry: existing, balanceKobo: await this.balanceOf(db, args.schoolId, args.studentId), replayed: true };
    }
    if (requiresFeature) await this.requireFeatureOn(db, args.schoolId);
    const balance = await this.balanceOf(db, args.schoolId, args.studentId);
    if (balance + signedAmount < 0) {
      throw new ConflictError("STUDENT_CREDIT_INSUFFICIENT_BALANCE", "This student does not have that much credit.");
    }
    const entry = await this.insertEntry(db, {
      schoolId: args.schoolId, studentId: args.studentId, kind, amountKobo: signedAmount,
      reference: args.reference, reason: args.reason, createdBy: args.actorUserId,
    });
    await this.audit(db, args, auditAction, entry, { studentId: args.studentId, amountKobo: signedAmount });
    return { entry, balanceKobo: await this.balanceOf(db, args.schoolId, args.studentId), replayed: false };
  }

  /**
   * Refund of a source payment after grant/apply (module doc §4.4): reverse
   * applications (newest first) until the balance covers the grants taken
   * from this payment, then reverse those grants — all in the caller's
   * transaction, before the payment is marked REVERSED, so a provider
   * failure rolls the whole thing back. Blocks, writing nothing, when the
   * credit was already paid out / moved wrong-account / adjusted away:
   * refunding then would pay the same money twice, so it is a manual
   * finance case. Works flag-off. No credit from this payment = no-op.
   */
  async reverseCreditForPaymentRefund(
    db: PrismaClient,
    args: { schoolId: string; paymentId: string; actorUserId: string | null; ipAddress?: string | null },
  ): Promise<{ grantKobo: number; reversedApplies: number }> {
    const payment = await db.payment.findFirst({
      where: { id: args.paymentId, schoolId: args.schoolId },
      select: { id: true, studentId: true },
    });
    if (!payment) return { grantKobo: 0, reversedApplies: 0 };
    await this.lockStudent(db, args.schoolId, payment.studentId);
    const sourced = await db.studentCreditEntry.findMany({
      where: { schoolId: args.schoolId, sourcePaymentId: args.paymentId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (sourced.some((e) => e.kind === "WRONG_ACCOUNT_OUT" || e.kind === "WRONG_ACCOUNT_IN")) {
      throw new ConflictError(
        "STUDENT_CREDIT_REFUND_BLOCKED",
        "This payment's money was moved to another student as a wrong-account correction. Refunding it needs a manual finance review first.",
      );
    }
    const reversedIds = new Set(sourced.map((e) => e.reversesEntryId).filter(Boolean));
    const grants = sourced.filter((e) => e.kind === "GRANT" && !reversedIds.has(e.id));
    const grantKobo = grants.reduce((sum, e) => sum + e.amountKobo, 0);
    if (grantKobo <= 0) return { grantKobo: 0, reversedApplies: 0 };

    const applies = (await db.studentCreditEntry.findMany({
      where: { schoolId: args.schoolId, studentId: payment.studentId, kind: "APPLY" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    })).filter((e) => !reversedIds.has(e.id));
    // An APPLY reversed by an entry that carries no source payment is not in
    // `sourced`; check reversals of these applies directly.
    const applyReversals = applies.length
      ? await db.studentCreditEntry.findMany({
          where: { schoolId: args.schoolId, reversesEntryId: { in: applies.map((e) => e.id) } },
          select: { reversesEntryId: true },
        })
      : [];
    const reversedApplyIds = new Set(applyReversals.map((e) => e.reversesEntryId));
    const reversible = applies.filter((e) => !reversedApplyIds.has(e.id));

    let balance = await this.balanceOf(db, args.schoolId, payment.studentId);
    const reversibleKobo = reversible.reduce((sum, e) => sum - e.amountKobo, 0);
    if (balance + reversibleKobo < grantKobo) {
      throw new ConflictError(
        "STUDENT_CREDIT_REFUND_BLOCKED",
        "Credit from this payment has already been refunded out or moved, so the payment cannot be refunded automatically. Escalate as a manual finance case.",
      );
    }
    let reversedApplies = 0;
    for (const apply of reversible) {
      if (balance >= grantKobo) break;
      await this.reverseEntryLocked(db, {
        schoolId: args.schoolId, actorUserId: args.actorUserId, ipAddress: args.ipAddress ?? null,
        entryId: apply.id, reference: `credit-refund:${args.paymentId}:reverse-apply:${apply.id}`,
        reason: "Source payment refunded",
      }, apply);
      balance -= apply.amountKobo; // APPLY is negative; reversing adds it back
      reversedApplies += 1;
    }
    for (const grant of grants) {
      await this.reverseEntryLocked(db, {
        schoolId: args.schoolId, actorUserId: args.actorUserId, ipAddress: args.ipAddress ?? null,
        entryId: grant.id, reference: `credit-refund:${args.paymentId}:reverse-grant:${grant.id}`,
        reason: "Source payment refunded",
      }, grant);
    }
    return { grantKobo, reversedApplies };
  }

  /**
   * Auto-apply on invoice issue (per-school config, default OFF; also needs
   * the platform switch). ON_INVOICE_ISSUE applies to the new invoice only;
   * OLDEST_ARREARS_FIRST walks the student's payable invoices oldest due
   * first (the new invoice included in that order). Partial application is
   * normal; the remainder stays as credit. Runs in the issue transaction;
   * the caller sorts bulk students by id so student locks are taken in a
   * consistent order. Returns kobo applied in total.
   */
  async autoApplyOnInvoiceIssue(
    db: PrismaClient,
    args: { schoolId: string; studentId: string; invoiceId: string; actorUserId: string | null; ipAddress?: string | null },
  ): Promise<number> {
    const state = await this.schoolState(db, args.schoolId);
    if (!state.enabled || state.autoApply === "OFF") return 0;
    await this.lockStudent(db, args.schoolId, args.studentId);
    let balance = await this.balanceOf(db, args.schoolId, args.studentId);
    if (balance <= 0) return 0;
    const targets = state.autoApply === "ON_INVOICE_ISSUE"
      ? [{ id: args.invoiceId }]
      : await db.invoice.findMany({
          where: {
            schoolId: args.schoolId, studentId: args.studentId,
            status: { in: ["ISSUED", "PARTIALLY_PAID", "OVERDUE"] },
          },
          select: { id: true, totalDue: true },
          orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }, { id: "asc" }],
          take: 50,
        });
    let appliedTotal = 0;
    for (const target of targets) {
      if (balance <= 0) break;
      const invoice = await this.requireInvoice(db, args.schoolId, target.id);
      if (invoice.studentId !== args.studentId || TERMINAL_INVOICE_STATUSES.includes(invoice.status)) continue;
      const outstanding = Math.max(0, invoice.totalDue - await invoiceAllocatedTotal(db, args.schoolId, invoice.id));
      const amount = Math.min(balance, outstanding);
      if (amount <= 0) continue;
      const result = await this.applyToInvoice(db, {
        schoolId: args.schoolId, actorUserId: args.actorUserId, ipAddress: args.ipAddress ?? null,
        studentId: args.studentId, invoiceId: invoice.id, amountKobo: amount,
        reference: `credit-auto-apply:${args.invoiceId}:${invoice.id}`,
        reason: state.autoApply === "OLDEST_ARREARS_FIRST" ? "Auto-applied to oldest arrears on invoice issue" : "Auto-applied on invoice issue",
      });
      if (!result.replayed) {
        appliedTotal += result.appliedKobo;
        balance -= result.appliedKobo;
      }
    }
    return appliedTotal;
  }

  /** Auto-apply mode if the switch is on, else OFF (bulk lock ordering). */
  async autoApplyMode(db: PrismaClient, schoolId: string): Promise<StudentCreditAutoApplyMode> {
    const state = await this.schoolState(db, schoolId);
    return state.enabled ? state.autoApply : "OFF";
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

  /** Wallet config from the school row locked FOR SHARE in this tx. */
  private async schoolState(db: PrismaClient, schoolId: string): Promise<StudentCreditConfig> {
    const [school] = await db.$queryRaw<SchoolConfigRow[]>`
      SELECT feature_switches, student_credit_auto_apply, student_wallet_payment_preference
      FROM schools WHERE id = ${schoolId} FOR SHARE`;
    if (!school) throw new NotFoundError("School not found.");
    return this.configFromRow(school);
  }

  private async requireFeatureOn(db: PrismaClient, schoolId: string): Promise<void> {
    const state = await this.schoolState(db, schoolId);
    if (!state.enabled) {
      throw new ForbiddenError("STUDENT_CREDIT_DISABLED", "The student wallet is switched off for this school.");
    }
  }

  /**
   * The reconciliation exception follows granted money (module doc §6.1):
   * fully granted closes it RESOLVED_BY_CREDIT, partly granted reduces its
   * unappliedKobo to what is still unapplied, so the queue and finance
   * totals never double-count credit. References cover every excess path:
   * bank transfer (BTX-), Paystack checkout (PSK-) and payment link (the
   * provider reference stored on the payment).
   */
  private async syncExceptionAfterGrant(
    db: PrismaClient, args: ActorArgs,
    payment: { id: string; amount: number; allocatedKobo: number | null; paystackReference?: string | null },
  ): Promise<void> {
    const remaining = await this.unappliedAvailable(db, args.schoolId, payment);
    const references = exceptionReferences(args.schoolId, payment);
    const openStatuses = ["OPEN", "ACKNOWLEDGED", "PROVIDER_ESCALATED", "EVIDENCE_RECORDED"];
    if (remaining <= 0) {
      const resolved = await db.paystackPaymentException.updateMany({
        where: { schoolId: args.schoolId, reference: { in: references }, reviewStatus: { in: openStatuses } },
        data: { reviewStatus: "RESOLVED_BY_CREDIT", unappliedKobo: 0, reviewedAt: new Date() },
      });
      if (resolved.count > 0) {
        await db.auditLog.create({
          data: {
            schoolId: args.schoolId, userId: args.actorUserId, action: "payment.reconciliation.review",
            entityType: "paystack_exception", entityId: references[0]!, ipAddress: args.ipAddress ?? null,
            metadata: { status: "RESOLVED_BY_CREDIT", paymentId: payment.id },
          },
        });
      }
    } else {
      await db.paystackPaymentException.updateMany({
        where: {
          schoolId: args.schoolId, reference: { in: references },
          reviewStatus: { in: openStatuses }, unappliedKobo: { not: null },
        },
        data: { unappliedKobo: remaining },
      });
    }
  }

  /** Reversing a grant puts money back into unapplied funds: reopen a
   * RESOLVED_BY_CREDIT exception (or re-raise its unappliedKobo). A payment
   * already REVERSED (refunded) keeps its exception closed by the refund. */
  private async syncExceptionAfterGrantReversal(
    db: PrismaClient, args: ActorArgs, paymentId: string,
  ): Promise<void> {
    const payment = await db.payment.findFirst({
      where: { id: paymentId, schoolId: args.schoolId },
      select: { id: true, amount: true, allocatedKobo: true, status: true, paystackReference: true },
    });
    if (!payment || payment.status !== "SUCCESS") return;
    const remaining = await this.unappliedAvailable(db, args.schoolId, payment);
    if (remaining <= 0) return;
    const references = exceptionReferences(args.schoolId, payment);
    const reopened = await db.paystackPaymentException.updateMany({
      where: { schoolId: args.schoolId, reference: { in: references }, reviewStatus: "RESOLVED_BY_CREDIT" },
      data: { reviewStatus: "OPEN", unappliedKobo: remaining, reviewedAt: null },
    });
    await db.paystackPaymentException.updateMany({
      where: {
        schoolId: args.schoolId, reference: { in: references },
        reviewStatus: { in: ["OPEN", "ACKNOWLEDGED", "PROVIDER_ESCALATED", "EVIDENCE_RECORDED"] },
        unappliedKobo: { not: null },
      },
      data: { unappliedKobo: remaining },
    });
    if (reopened.count > 0) {
      await db.auditLog.create({
        data: {
          schoolId: args.schoolId, userId: args.actorUserId, action: "payment.reconciliation.review",
          entityType: "paystack_exception", entityId: references[0]!, ipAddress: args.ipAddress ?? null,
          metadata: { status: "OPEN", paymentId: payment.id, reason: "credit grant reversed" },
        },
      });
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
      select: { id: true, invoiceId: true, purpose: true, studentId: true, amount: true, allocatedKobo: true, status: true, paystackReference: true },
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

/** Every reconciliation-exception reference a payment's excess can sit under. */
function exceptionReferences(
  schoolId: string, payment: { id: string; paystackReference?: string | null },
): string[] {
  return [...new Set([
    `BTX-${payment.id}`,
    `PSK-${schoolId}-${payment.id}`,
    ...(payment.paystackReference ? [payment.paystackReference] : []),
  ])];
}
