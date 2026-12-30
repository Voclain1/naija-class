import { PaidMessagingService } from "../notifications/messaging/paid-messaging.service";
import { createHash } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";

import { Prisma, withTenant, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  invoiceKind,
  invoiceReferenceFor,
  type BillWaitingChargesInput,
  type BillWaitingChargesResponseDto,
  type GenerateInvoicesInput,
  type GenerateInvoicesResponseDto,
  type InvoiceDto,
  type InvoiceLineItemDto,
  type InvoiceStatus,
  type ListInvoicesInput,
  type PaginatedInvoicesDto,
  type PreviewInvoicesInput,
  type PreviewLineDto,
  type PreviewWaitingChargesInput,
  type HistoricalRegenerationBasis,
  type RegenerateInvoiceInput,
  type RegenerateInvoicePreviewDto,
  type WaitingChargesPreviewDto,
  type WaitingReason,
  PAYABLE_INVOICE_STATUSES,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { StudentChargeService, type OpenCharge } from "../finance/student-charge.service.js";
import {
  buildSnapshot,
  type DiscountRuleForSnapshot,
  type FeeItemForSnapshot,
} from "./invoice-snapshot.js";
import { PaymentLinkInvalidationService } from "./payment-link-invalidation.service.js";
import { StudentCreditService } from "../payments/student-credit.service.js";

interface RequestContext {
  ipAddress: string | null;
  assistantRunId?: string;
}

const AUDIT = {
  issue: "invoice.issue",
  cancel: "invoice.cancel",
} as const;

// Billing waiting charges onto supplementary invoices (CP5-D6): the roles
// that hold invoice.issue. Re-checked in the service on every call.
const BILLING_ROLES = ["owner", "admin", "bursar"] as const;

/**
 * A regenerated invoice, carrying what moved onto it (PR #605 phase 2, C5/C10):
 * the OPEN charges the cancel had released (count + total kobo) and whether the
 * cancelled invoice had an instalment plan, so staff can prompt the guardian
 * to request a new plan for the replacement. The controller reshapes this into
 * RegenerateInvoiceResponseDto; the service-level return stays an InvoiceDto
 * (extra fields only) so existing callers keep working.
 */
export interface RegeneratedInvoiceDto extends InvoiceDto {
  chargesCarried: { count: number; totalKobo: number };
  previousPlan: { hadPlan: boolean };
}

export interface InvoiceRunPreviewLine extends PreviewLineDto {
  snapshotHash: string;
}

interface ArmContext {
  classLevelId: string;
}

interface TermContext {
  academicYearId: string;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function blocksTermGeneration(
  slot: { status: string; totalPaid: number; archivedAt: Date | null } | undefined,
): boolean {
  // Restore-first (PR #605 finding 2): an archived invoice is never
  // replaceable by arm generation, billing runs or regeneration until it
  // is restored — archiving is an administrative hold, not a cancellation
  // shortcut. The final re-key UPDATE repeats this as archived_at IS NULL
  // so a concurrent archive cannot be raced.
  return !!slot && (!!slot.archivedAt || slot.status !== "CANCELLED" || slot.totalPaid !== 0);
}

/** Anchor statuses a supplementary billing run may bill against (C5): payable term invoices, plus PAID (a charge raised after full payment is a genuine new obligation, billed on a supplementary — the settled term invoice is never reopened). */
const SUPPLEMENTARY_ANCHOR_STATUSES = [...PAYABLE_INVOICE_STATUSES, "PAID"] as const;

@Injectable()
export class InvoiceGenerationService {
  constructor(
    @Optional() private readonly paymentLinkInvalidation?: PaymentLinkInvalidationService,
    // Phase 9 / CP5.1 — the only writer of student_charges. Defaulted so the
    // many specs that build this service by hand keep working.
    @Optional() private readonly charges: StudentChargeService = new StudentChargeService(),
    @Optional() private readonly paidNotifications?: PaidMessagingService,
    // Student credit auto-apply on issue (docs/modules/student-credit.md).
    // Optional for direct-construction specs; the module provides a
    // stateless instance. Absent or config OFF = no auto-apply.
    @Optional() private readonly studentCredit?: StudentCreditService,
  ) {}

  // ─── Generate ──────────────────────────────────────────────────────────────

  async generateForArm(
    authCtx: AuthContext,
    dto: GenerateInvoicesInput,
    reqCtx: RequestContext,
  ): Promise<GenerateInvoicesResponseDto> {
    return withTenant(authCtx.schoolId, (db) => this.generateForArmInTransaction(authCtx, dto, reqCtx, db));
  }

  /**
   * B5 eligibility assessment (PR #605 phase 6). The snapshot on the
   * cancelled invoice (student/term/arm/issuedAt) is context, never proof
   * by itself: a fallback obligation is only legitimate when the term
   * enrolment record (or a terminal student status dated on/after billing)
   * shows the student belonged to this term and then left/graduated/
   * transferred/completed it. An active student with no enrolment record
   * for the term is INELIGIBLE — snapshot alone must not create a bill.
   */
  private async assessRegeneration(
    db: PrismaClient, schoolId: string,
    source: { id: string; studentId: string; termId: string; classArmId: string | null; totalDue: number; issuedAt: Date | null; archivedAt: Date | null },
  ): Promise<RegenerateInvoicePreviewDto> {
    const [student, enrolments, term, hadPlan, openCharges] = await Promise.all([
      db.student.findFirst({ where: { id: source.studentId, schoolId }, select: { status: true, withdrawnAt: true, graduatedAt: true } }),
      db.enrollment.findMany({ where: { schoolId, studentId: source.studentId, termId: source.termId },
        select: { status: true, classArmId: true, withdrawnAt: true, transferredAt: true }, take: 2 }),
      db.term.findFirst({ where: { id: source.termId, schoolId }, select: { startDate: true, endDate: true, academicYearId: true } }),
      db.paymentPlan.count({ where: { schoolId, invoiceId: source.id } }).then((c) => c > 0),
      this.charges.openForBilling(db, schoolId, source.studentId, source.termId),
    ]);
    const enrolment = enrolments[0] ?? null;
    const blockers: string[] = [];
    const warnings: string[] = [];
    let eligibility: RegenerateInvoicePreviewDto["eligibility"] = "INELIGIBLE";
    let derivedBasis: HistoricalRegenerationBasis | null = null;
    let proposedClassArmId: string | null = null;

    if (!student) blockers.push("STUDENT_NOT_FOUND_IN_SCHOOL");
    if (!term) blockers.push("TERM_NOT_FOUND_IN_SCHOOL");
    if (source.archivedAt) blockers.push("INVOICE_ARCHIVED_RESTORE_FIRST");
    if (enrolments.length > 1) blockers.push("MULTIPLE_TERM_ENROLMENTS");

    const terminalStudent = student?.status === "WITHDRAWN" || student?.status === "GRADUATED";
    if (blockers.length === 0 && enrolment?.status === "ENROLLED" && !terminalStudent) {
      eligibility = "STANDARD_ENROLLED";
      proposedClassArmId = enrolment.classArmId;
    } else if (blockers.length === 0) {
      // Historical fallback: snapshot arm is the only arm that may be billed.
      if (!source.classArmId) blockers.push("SNAPSHOT_ARM_MISSING");
      if (!source.issuedAt) blockers.push("SOURCE_NEVER_ISSUED");
      const billedAt = source.issuedAt;
      const leftBeforeBilling = (at: Date | null) => !!at && !!billedAt && at < billedAt;
      if (enrolment?.status === "WITHDRAWN") {
        if (leftBeforeBilling(enrolment.withdrawnAt)) blockers.push("WITHDRAWN_BEFORE_BILLING");
        else derivedBasis = "WITHDRAWN_AFTER_BILLING";
      } else if (enrolment?.status === "GRADUATED") derivedBasis = "GRADUATED_AFTER_BILLING";
      else if (enrolment?.status === "TRANSFERRED") {
        if (leftBeforeBilling(enrolment.transferredAt)) blockers.push("TRANSFERRED_BEFORE_BILLING");
        else derivedBasis = "TRANSFERRED_AFTER_BILLING";
      } else if (enrolment?.status === "PROMOTED" || enrolment?.status === "REPEATED") {
        derivedBasis = "TERM_COMPLETED_HISTORICAL";
      } else if (!enrolment && student?.status === "WITHDRAWN") {
        if (leftBeforeBilling(student.withdrawnAt)) blockers.push("WITHDRAWN_BEFORE_BILLING");
        else { derivedBasis = "WITHDRAWN_AFTER_BILLING"; warnings.push("NO_TERM_ENROLMENT_RECORD"); }
      } else if (!enrolment && student?.status === "GRADUATED") {
        if (leftBeforeBilling(student.graduatedAt)) blockers.push("GRADUATED_BEFORE_BILLING");
        else { derivedBasis = "GRADUATED_AFTER_BILLING"; warnings.push("NO_TERM_ENROLMENT_RECORD"); }
      } else if (enrolment?.status === "ENROLLED" && terminalStudent) {
        derivedBasis = student?.status === "GRADUATED" ? "GRADUATED_AFTER_BILLING" : "WITHDRAWN_AFTER_BILLING";
        warnings.push("ENROLMENT_STILL_ENROLLED_BUT_STUDENT_TERMINAL");
      } else {
        blockers.push("NO_TERM_ENROLMENT_AND_STUDENT_NOT_TERMINAL");
      }
      if (derivedBasis && blockers.length === 0) {
        eligibility = "HISTORICAL_FALLBACK";
        proposedClassArmId = source.classArmId;
      }
    }
    if (proposedClassArmId) {
      const arm = await db.classArm.findFirst({ where: { id: proposedClassArmId, schoolId }, select: { id: true } });
      if (!arm) { blockers.push("PROPOSED_ARM_NOT_FOUND_IN_SCHOOL"); eligibility = "INELIGIBLE"; proposedClassArmId = null; }
    }
    let proposedTotalDue: number | null = null;
    if (proposedClassArmId && term && eligibility !== "INELIGIBLE") {
      const arm = await this.fetchArm(db, schoolId, proposedClassArmId);
      const [feeItems, discountRules] = await Promise.all([
        this.fetchFeeItems(db, schoolId, arm.classLevelId, proposedClassArmId, source.termId, term.academicYearId),
        this.fetchDiscountRules(db, schoolId, source.studentId, source.termId, term.academicYearId),
      ]);
      proposedTotalDue = buildSnapshot(feeItems, discountRules, openCharges).totalDue;
      if (proposedTotalDue === 0) warnings.push("PROPOSED_TOTAL_ZERO");
      if (proposedTotalDue !== source.totalDue) warnings.push("TOTAL_DIFFERS_FROM_CANCELLED_SNAPSHOT");
    }
    return {
      sourceInvoiceId: source.id, studentId: source.studentId, termId: source.termId,
      eligibility, derivedBasis,
      requiresHistoricalConfirmation: eligibility === "HISTORICAL_FALLBACK",
      snapshot: { classArmId: source.classArmId, totalDue: source.totalDue, issuedAt: source.issuedAt, archivedAt: source.archivedAt },
      studentStatus: student?.status ?? null,
      enrolmentStatus: enrolment?.status ?? null,
      enrolmentClassArmId: enrolment?.classArmId ?? null,
      proposedClassArmId,
      armChangedFromSnapshot: !!proposedClassArmId && proposedClassArmId !== source.classArmId,
      proposedTotalDue,
      totalDueDelta: proposedTotalDue === null ? null : proposedTotalDue - source.totalDue,
      chargesCarried: { count: openCharges.length, totalKobo: openCharges.reduce((sum, c) => sum + c.amount, 0) },
      previousPlan: { hadPlan }, blockers, warnings,
    };
  }

  async previewRegenerateCancelled(authCtx: AuthContext, id: string): Promise<RegenerateInvoicePreviewDto> {
    await assertUserActiveAndHasOneOf(authCtx, BILLING_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const source = await db.invoice.findFirst({ where: { id, schoolId: authCtx.schoolId, sequence: 0, status: "CANCELLED", totalPaid: 0 } });
      if (!source) throw new NotFoundError("No eligible cancelled term invoice found.");
      return this.assessRegeneration(db, authCtx.schoolId, source);
    });
  }

  async regenerateCancelled(authCtx: AuthContext, id: string, reqCtx: RequestContext, input: RegenerateInvoiceInput = {}): Promise<RegeneratedInvoiceDto> {
    await assertUserActiveAndHasOneOf(authCtx, BILLING_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const schoolId = authCtx.schoolId;
      const source = await db.invoice.findFirst({ where: { id, schoolId, sequence: 0, status: "CANCELLED", totalPaid: 0 } });
      if (!source) throw new NotFoundError("No eligible cancelled term invoice found.");
      const preview = await this.assessRegeneration(db, schoolId, source);
      if (preview.eligibility === "INELIGIBLE" || !preview.proposedClassArmId) {
        throw new ConflictError("INVOICE_REPLACEMENT_INELIGIBLE",
          `Replacement is not eligible: ${preview.blockers.join(", ") || "no eligible enrolment or historical basis"}.`);
      }
      if (preview.requiresHistoricalConfirmation) {
        if (!input.reason || input.confirm !== true || !input.historicalBasis) {
          throw new ConflictError("INVOICE_REPLACEMENT_CONFIRMATION_REQUIRED",
            "Historical replacement requires the impact preview, a reason, explicit confirmation and a historical basis.");
        }
        if (input.historicalBasis !== preview.derivedBasis) {
          throw new ConflictError("INVOICE_REPLACEMENT_BASIS_MISMATCH",
            `Historical basis does not match the record (expected ${preview.derivedBasis}).`);
        }
      }
      // The replacement keeps the cancelled bill's due date (#634): a
      // regenerated invoice silently losing it left list/CSV blank even
      // though a due date was set at generation.
      const result = await this.generateForArmInTransaction(authCtx, { termId: source.termId, classArmId: preview.proposedClassArmId, dueDate: source.dueDate ? source.dueDate.toISOString().slice(0, 10) : undefined }, reqCtx, db,
        { invoiceId: id, studentId: source.studentId, regeneration: {
          eligibility: preview.eligibility, derivedBasis: preview.derivedBasis,
          reason: input.reason ?? null, snapshotClassArmId: source.classArmId,
          studentStatus: preview.studentStatus, enrolmentStatus: preview.enrolmentStatus,
        } });
      const replacement = result.invoices[0];
      if (!replacement) throw new ConflictError("INVOICE_REPLACEMENT_CHANGED", "Invoice eligibility changed. Refresh to see the latest invoice.");
      const chargeLines = replacement.items.filter((item) => item.chargeId);
      return {
        ...replacement,
        chargesCarried: { count: chargeLines.length, totalKobo: chargeLines.reduce((sum, item) => sum + item.netAmount, 0) },
        previousPlan: preview.previousPlan,
      };
    });
  }

  // Internal composition point. Caller owns the tenant transaction and must
  // enforce permissions before using it. Existing routes still use the wrapper.
  async generateForArmInTransaction(
    authCtx: AuthContext, dto: GenerateInvoicesInput, reqCtx: RequestContext, db: PrismaClient,
    replacement?: { invoiceId: string; studentId: string; regeneration?: Prisma.InputJsonValue },
  ): Promise<GenerateInvoicesResponseDto> {
      const arm = await this.fetchArm(db, authCtx.schoolId, dto.classArmId);
      const term = await this.fetchTerm(db, authCtx.schoolId, dto.termId);

      // Different arms and billing-run callers can overlap after a student move.
      // Serialize term generation and retain the unique sequence-zero slot.
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`term-invoice:${authCtx.schoolId}:${dto.termId}`}, 0))`;
      // Replacement path: eligibility was assessed by regenerateCancelled
      // (standard enrolment OR confirmed historical fallback); the student
      // is included by that assessment, not by a current enrolment row.
      // Arm-wide generation still iterates ENROLLED enrolments only.
      const fetchedEnrollments = replacement
        ? [{ studentId: replacement.studentId }]
        : await db.enrollment.findMany({
            where: { schoolId: authCtx.schoolId, classArmId: dto.classArmId, termId: dto.termId, status: "ENROLLED" },
            select: { studentId: true },
          });
      // Student credit auto-apply takes student locks; sort by studentId so
      // bulk issue always takes them in the same order. Config OFF (the
      // default) keeps the existing enrolment order untouched.
      const autoApplyMode = this.studentCredit
        ? await this.studentCredit.autoApplyMode(db, authCtx.schoolId)
        : "OFF";
      const enrollments = autoApplyMode === "OFF"
        ? fetchedEnrollments
        : [...fetchedEnrollments].sort((a, b) => a.studentId.localeCompare(b.studentId));

      if (enrollments.length === 0) {
        return { created: 0, skipped: 0, invoices: [] };
      }

      const feeItems = await this.fetchFeeItems(
        db,
        authCtx.schoolId,
        arm.classLevelId,
        dto.classArmId,
        dto.termId,
        term.academicYearId,
      );

      const issuedAt = new Date();
      const issuerName = await this.resolveIssuerName(db, authCtx.schoolId, authCtx.userId);
      // Resolved ONCE for the whole arm, before the per-student loop — the
      // arm's roster is already in hand, so this stays a single findMany
      // however many invoices the loop goes on to create.
      const studentIdentities = await this.resolveStudentIdentities(
        db,
        authCtx.schoolId,
        enrollments.map((e) => e.studentId),
      );
      const created: InvoiceDto[] = [];
      let skipped = 0;

      const slots = await this.termInvoiceSlots(db, authCtx.schoolId, dto.termId, enrollments.map((row) => row.studentId));

      // Plan every new invoice BEFORE creating any of them. The all-₦0
      // refusal below must be atomic: a run that would bill nobody is
      // refused whole, never half-created and then reported as a failure.
      const planned: Array<{
        studentId: string;
        existing: ReturnType<typeof slots.get>;
        openCharges: OpenCharge[];
        snapshot: ReturnType<typeof buildSnapshot>;
      }> = [];
      for (const { studentId } of enrollments) {
        const existing = slots.get(studentId);
        if (blocksTermGeneration(existing) || (replacement && replacement.invoiceId !== existing?.id)) {
          skipped += 1;
          continue;
        }
        const discountRules = await this.fetchDiscountRules(
          db,
          authCtx.schoolId,
          studentId,
          dto.termId,
          term.academicYearId,
        );
        // Phase 9 / CP5.1 — the student's OPEN charges for the term ride on
        // the term invoice, and are marked BILLED in this same transaction.
        const openCharges = await this.charges.openForBilling(db, authCtx.schoolId, studentId, dto.termId);
        planned.push({ studentId, existing, openCharges, snapshot: buildSnapshot(feeItems, discountRules, openCharges) });
      }

      // No silent zeros (30 Dec setup audit): an empty fee catalogue used
      // to "succeed" billing every student ₦0, and the owner learned
      // nothing except that the product did not work. A run whose every
      // new invoice is ₦0 is now refused loudly, with the next step,
      // unless the caller explicitly confirms the ₦0 run is intended
      // (free term / full scholarships for all). A mixed run — some pay,
      // some are fully waived — is ordinary and needs no confirmation.
      // The replacement path is exempt: regenerating one named cancelled
      // invoice is already an explicit act whose preview warns
      // PROPOSED_TOTAL_ZERO. Refusal creates nothing, so retrying it is
      // idempotent; a confirmed retry after success simply skips everyone.
      if (!replacement && !dto.confirmZeroInvoices && planned.length > 0
        && planned.every((plan) => plan.snapshot.totalDue === 0)) {
        const hasPricedFees = feeItems.some((item) => item.amount > 0);
        if (!hasPricedFees) {
          throw new ConflictError(
            "INVOICE_NO_FEES_SET",
            "No school fees are set for this class and term yet, so every invoice would be ₦0. "
            + "Set the fees first in Fees & payments → School fees, then create the invoices again. "
            + "No invoices were created.",
          );
        }
        throw new ConflictError(
          "INVOICE_ALL_ZERO_CONFIRMATION_REQUIRED",
          "Every invoice in this run would be ₦0. If that is right — for example, full scholarships "
          + "or discounts for every student — confirm that these ₦0 invoices should be created. "
          + "Otherwise, check the fees and discounts first. No invoices were created.",
        );
      }

      for (const { studentId, existing, openCharges, snapshot } of planned) {

        if (existing) {
          // Re-key only the historical slot. Raw SQL also preserves updatedAt.
          const moved = await db.$executeRaw`
            UPDATE invoices SET sequence = (
              SELECT COALESCE(MIN(history.sequence), 0) - 1
              FROM invoices history
              WHERE history.school_id = ${authCtx.schoolId} AND history.student_id = ${studentId}
                AND history.term_id = ${dto.termId} AND history.sequence < 0
            )
            WHERE school_id = ${authCtx.schoolId} AND id = ${existing.id}
              AND sequence = 0 AND status = 'CANCELLED' AND total_paid = 0
              AND archived_at IS NULL`;
          if (moved !== 1) {
            skipped += 1;
            continue;
          }
        }
        const invoice = await db.invoice.create({
          data: {
            schoolId: authCtx.schoolId,
            studentId,
            termId: dto.termId,
            academicYearId: term.academicYearId,
            classArmId: dto.classArmId,
            status: "ISSUED",
            items: snapshot.items as object[],
            totalAmount: snapshot.totalAmount,
            totalDiscount: snapshot.totalDiscount,
            totalDue: snapshot.totalDue,
            dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
            issuedAt,
            issuedBy: authCtx.userId,
          },
        });

        const creditAppliedKobo = this.studentCredit
          ? await this.studentCredit.autoApplyOnInvoiceIssue(db, {
              schoolId: authCtx.schoolId, studentId, invoiceId: invoice.id,
              actorUserId: authCtx.userId, ipAddress: reqCtx.ipAddress,
            })
          : 0;

        await this.paidNotifications?.queueStudentsInTransaction(
          db, authCtx.schoolId, "messaging.invoice-issued", invoice.id, [studentId],
        );

        // audit_logs has FORCE RLS — basePrisma without the school GUC set would be
        // blocked. All audit writes in this service must go through withTenant.
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: AUDIT.issue,
            entityType: "invoice",
            entityId: invoice.id,
            ipAddress: reqCtx.ipAddress,
            metadata: {
              studentId,
              termId: dto.termId,
              totalAmount: snapshot.totalAmount,
              totalDiscount: snapshot.totalDiscount,
              totalDue: snapshot.totalDue,
              chargeCount: openCharges.length,
              ...(dto.confirmZeroInvoices && snapshot.totalDue === 0 ? { zeroInvoiceConfirmed: true } : {}),
              ...(creditAppliedKobo > 0 ? { creditAppliedKobo } : {}),
              ...(existing ? { replacesCancelledInvoiceId: existing.id } : {}),
              ...(replacement?.regeneration ? { regeneration: replacement.regeneration } : {}),
              ...(reqCtx.assistantRunId ? { via: "assistant", proposalId: reqCtx.assistantRunId } : {}),
            },
          },
        });
        await this.charges.markBilled(
          db,
          { schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: reqCtx.ipAddress, ...(reqCtx.assistantRunId ? { assistantRunId: reqCtx.assistantRunId } : {}) },
          openCharges.map((c) => c.id),
          invoice.id,
        );

        const createdDto = toDto(invoice, snapshot.items, issuerName, studentIdentities.get(studentId) ?? null);
        if (creditAppliedKobo > 0) {
          const fresh = await db.invoice.findFirst({
            where: { id: invoice.id, schoolId: authCtx.schoolId },
            select: { totalPaid: true, status: true },
          });
          if (fresh) {
            createdDto.totalPaid = fresh.totalPaid;
            createdDto.status = fresh.status as InvoiceStatus;
          }
        }
        createdDto.replacesInvoiceId = existing?.id ?? null;
        created.push(createdDto);
      }

      return { created: created.length, skipped, invoices: created };
  }

  // ─── Preview (dry-run — no persistence) ────────────────────────────────────

  async previewForArm(
    authCtx: AuthContext,
    dto: PreviewInvoicesInput,
  ): Promise<PreviewLineDto[]> {
    const rows = await withTenant(authCtx.schoolId, (db) => this.previewForArmInTransaction(authCtx, dto, db));
    return rows.map(({ snapshotHash: _snapshotHash, ...row }) => row);
  }

  async previewForArmInTransaction(
    authCtx: AuthContext, dto: PreviewInvoicesInput, db: PrismaClient,
  ): Promise<InvoiceRunPreviewLine[]> {
      const arm = await this.fetchArm(db, authCtx.schoolId, dto.classArmId);
      const term = await this.fetchTerm(db, authCtx.schoolId, dto.termId);

      const enrollments = await db.enrollment.findMany({
        where: {
          schoolId: authCtx.schoolId,
          classArmId: dto.classArmId,
          termId: dto.termId,
          status: "ENROLLED",
        },
        select: { studentId: true },
      });

      const feeItems = await this.fetchFeeItems(
        db,
        authCtx.schoolId,
        arm.classLevelId,
        dto.classArmId,
        dto.termId,
        term.academicYearId,
      );

      // Same single-batch resolution as generateForArm: the preview table is
      // read by a bursar deciding whether to issue, so it must name students
      // rather than show ids — but not at the cost of a query per row.
      const studentIdentities = await this.resolveStudentIdentities(
        db,
        authCtx.schoolId,
        enrollments.map((e) => e.studentId),
      );

      const slots = await this.termInvoiceSlots(db, authCtx.schoolId, dto.termId, enrollments.map((row) => row.studentId));

      const previews: InvoiceRunPreviewLine[] = [];
      for (const { studentId } of enrollments) {
        const discountRules = await this.fetchDiscountRules(
          db,
          authCtx.schoolId,
          studentId,
          dto.termId,
          term.academicYearId,
        );
        const openCharges = await this.charges.openForBilling(db, authCtx.schoolId, studentId, dto.termId);
        const snapshot = buildSnapshot(feeItems, discountRules, openCharges);
        const identity = studentIdentities.get(studentId) ?? null;
        previews.push({
          studentId,
          snapshotHash: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
          studentName: identity?.studentName ?? null,
          admissionNumber: identity?.admissionNumber ?? null,
          feeItemCount: feeItems.length,
          chargeCount: openCharges.length,
          totalAmount: snapshot.totalAmount,
          totalDiscount: snapshot.totalDiscount,
          totalDue: snapshot.totalDue,
          alreadyInvoiced: blocksTermGeneration(slots.get(studentId)),
        });
      }

      return previews;
  }

  private async termInvoiceSlots(db: PrismaClient, schoolId: string, termId: string, studentIds: string[]) {
    const invoices = await db.invoice.findMany({
      where: { schoolId, termId, sequence: 0, studentId: { in: studentIds } },
      select: { id: true, studentId: true, status: true, totalPaid: true, archivedAt: true },
    });
    return new Map(invoices.map((invoice) => [invoice.studentId, invoice]));
  }

  // ─── Supplementary invoices (Phase 9 / CP5.1, §13 CP5-D3) ─────────────────
  //
  // "Bill waiting charges": for every student who already has the term's
  // invoice (sequence 0) in an eligible status — ISSUED, PARTIALLY_PAID,
  // OVERDUE or PAID — and holds OPEN charges for the term, one supplementary
  // invoice carrying all of them. A student whose anchor is CANCELLED waits
  // for the replacement term invoice (the cancel released their charges to
  // OPEN for exactly that); a DRAFT anchor's charges ride on the term invoice
  // when it is generated; a REFUNDED anchor can never be regenerated, so new
  // charges wait for a fresh live term invoice. A student with no term invoice
  // is left alone; their charges ride on it when it is generated.
  // Nothing here ever runs on its own: only the bursar's press.

  async previewWaitingCharges(
    authCtx: AuthContext,
    dto: PreviewWaitingChargesInput,
  ): Promise<WaitingChargesPreviewDto> {
    await assertUserActiveAndHasOneOf(authCtx, BILLING_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      await this.fetchTerm(db, authCtx.schoolId, dto.termId);
      const { toBill, waiting, waitingDetails } = await this.waitingCharges(db, authCtx.schoolId, dto.termId);
      const identities = await this.resolveStudentIdentities(db, authCtx.schoolId, [
        ...toBill.keys(),
        ...waitingDetails.map((w) => w.studentId),
      ]);
      const rows = [...toBill.entries()].map(([studentId, list]) => ({
        studentId,
        studentName: identities.get(studentId)?.studentName ?? null,
        admissionNumber: identities.get(studentId)?.admissionNumber ?? null,
        chargeCount: list.length,
        total: list.reduce((sum, c) => sum + c.amount, 0),
      }));
      rows.sort((a, b) => (a.studentName ?? "").localeCompare(b.studentName ?? ""));
      const waitingRows = waitingDetails.map((w) => ({
        studentId: w.studentId,
        studentName: identities.get(w.studentId)?.studentName ?? null,
        admissionNumber: identities.get(w.studentId)?.admissionNumber ?? null,
        reason: w.reason,
        anchorStatus: w.anchorStatus,
      }));
      waitingRows.sort((a, b) => (a.studentName ?? "").localeCompare(b.studentName ?? ""));
      return {
        toBill: rows,
        totalToBill: rows.reduce((sum, r) => sum + r.total, 0),
        waitingForTermInvoice: waiting,
        waiting: waitingRows,
      };
    });
  }

  async billWaitingCharges(
    authCtx: AuthContext,
    dto: BillWaitingChargesInput,
    reqCtx: RequestContext,
  ): Promise<BillWaitingChargesResponseDto> {
    await assertUserActiveAndHasOneOf(authCtx, BILLING_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const term = await this.fetchTerm(db, authCtx.schoolId, dto.termId);
      // Same advisory lock as term generation (T2): supplementary billing
      // serialises against generation/regeneration for the same school+term,
      // so two overlapping billing runs cannot compute the same max+1
      // sequence and fail the second batch with a raw P2002.
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`term-invoice:${authCtx.schoolId}:${dto.termId}`}, 0))`;
      const { toBill, termInvoices, waitingDetails } = await this.waitingCharges(db, authCtx.schoolId, dto.termId);
      const actor = { schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: reqCtx.ipAddress };
      const issuedAt = new Date();
      let created = 0;
      let chargesBilled = 0;
      let total = 0;

      const autoApplyMode = this.studentCredit
        ? await this.studentCredit.autoApplyMode(db, authCtx.schoolId)
        : "OFF";
      const billEntries = autoApplyMode === "OFF"
        ? [...toBill.entries()]
        : [...toBill.entries()].sort(([a], [b]) => a.localeCompare(b));
      for (const [studentId, list] of billEntries) {
        const termInvoice = termInvoices.get(studentId)!;
        try {
          const invoice = await this.issueChargesInvoiceInTransaction(db, actor, {
            studentId,
            termId: dto.termId,
            academicYearId: term.academicYearId,
            classArmId: termInvoice.classArmId,
            charges: list,
            dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
            issuedAt,
          });
          created += 1;
          chargesBilled += list.length;
          total += invoice.totalDue;
        } catch (error) {
          // Belt and braces behind the advisory lock: a residual unique-slot
          // collision is a clean retryable conflict, never a leaked P2002.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
            throw new ConflictError(
              "SUPPLEMENTARY_SEQUENCE_CONFLICT",
              "Another billing run just issued for this student/term — refresh and retry.",
            );
          }
          throw error;
        }
      }

      return {
        created,
        chargesBilled,
        total,
        skipped: waitingDetails.map(({ studentId, reason }) => ({ studentId, reason })),
      };
    });
  }

  /**
   * One supplementary invoice carrying exactly these OPEN charges, issued now,
   * with its audit row, and the charges marked BILLED on it — all on the
   * caller's transaction. Used by "bill waiting charges" and by the Store's
   * store invoices (docs/modules/store-orders.md), so both issue invoices the
   * same way. The sequence is the student's next for the term; a store invoice
   * may come before the term invoice (sequence 0 stays the term invoice's).
   */
  async issueChargesInvoiceInTransaction(
    db: PrismaClient,
    actor: { schoolId: string; userId: string | null; ipAddress: string | null },
    args: {
      studentId: string;
      termId: string;
      academicYearId: string;
      classArmId: string | null;
      charges: Array<{ id: string; kind: OpenCharge["kind"]; description: string; amount: number }>;
      dueDate: Date | null;
      issuedAt?: Date;
      source?: string;
    },
  ): Promise<{ id: string; sequence: number; totalDue: number }> {
    const last = await db.invoice.aggregate({
      where: { schoolId: actor.schoolId, studentId: args.studentId, termId: args.termId },
      _max: { sequence: true },
    });
    const sequence = Math.max(last._max.sequence ?? 0, 0) + 1;
    const snapshot = buildSnapshot([], [], args.charges);
    const invoice = await db.invoice.create({
      data: {
        schoolId: actor.schoolId,
        studentId: args.studentId,
        termId: args.termId,
        academicYearId: args.academicYearId,
        classArmId: args.classArmId,
        sequence,
        status: "ISSUED",
        items: snapshot.items as object[],
        totalAmount: snapshot.totalAmount,
        totalDiscount: snapshot.totalDiscount,
        totalDue: snapshot.totalDue,
        dueDate: args.dueDate,
        issuedAt: args.issuedAt ?? new Date(),
        issuedBy: actor.userId,
      },
    });
    const creditAppliedKobo = this.studentCredit
      ? await this.studentCredit.autoApplyOnInvoiceIssue(db, {
          schoolId: actor.schoolId, studentId: args.studentId, invoiceId: invoice.id,
          actorUserId: actor.userId, ipAddress: actor.ipAddress,
        })
      : 0;
    await this.paidNotifications?.queueStudentsInTransaction(
      db, actor.schoolId, "messaging.invoice-issued", invoice.id, [args.studentId],
    );
    await db.auditLog.create({
      data: {
        schoolId: actor.schoolId,
        userId: actor.userId,
        action: AUDIT.issue,
        entityType: "invoice",
        entityId: invoice.id,
        ipAddress: actor.ipAddress,
        metadata: {
          studentId: args.studentId,
          termId: args.termId,
          sequence,
          supplementary: true,
          ...(args.source ? { source: args.source } : {}),
          chargeCount: args.charges.length,
          ...(creditAppliedKobo > 0 ? { creditAppliedKobo } : {}),
          totalAmount: snapshot.totalAmount,
          totalDiscount: snapshot.totalDiscount,
          totalDue: snapshot.totalDue,
        },
      },
    });
    await this.charges.markBilled(db, actor, args.charges.map((c) => c.id), invoice.id);
    return { id: invoice.id, sequence, totalDue: snapshot.totalDue };
  }

  // The term's OPEN charges, split into those whose student has an eligible
  // term invoice (billable now) and those waiting, with a per-student reason.
  // The guard lives here only — never in issueChargesInvoiceInTransaction,
  // which the Store also calls for store invoices that legitimately have no
  // term-invoice anchor. Both callers (preview + bill) go through this one
  // read, so preview and execution cannot drift apart; the bill path re-reads
  // inside its locked transaction, so an anchor cancelled between preview and
  // bill is re-guarded rather than billed.
  private async waitingCharges(db: PrismaClient, schoolId: string, termId: string) {
    const open = await db.studentCharge.findMany({
      where: { schoolId, termId, status: "OPEN" },
      select: { id: true, studentId: true, kind: true, description: true, amount: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const studentIds = [...new Set(open.map((c) => c.studentId))];
    const termInvoiceRows = studentIds.length
      ? await db.invoice.findMany({
          where: { schoolId, termId, sequence: 0, studentId: { in: studentIds } },
          select: { studentId: true, classArmId: true, status: true },
        })
      : [];
    const termInvoices = new Map(termInvoiceRows.map((r) => [r.studentId, r]));
    // A moved student gets the supplementary stamped with their CURRENT arm,
    // not the anchor row's issuance-time snapshot (C5-07). Exactly one current
    // enrolment resolves the arm; none means the student waits; two or more is
    // ambiguous, so the anchor snapshot stands.
    const currentArms = studentIds.length
      ? await db.enrollment.findMany({
          where: { schoolId, termId, studentId: { in: studentIds }, status: "ENROLLED" },
          select: { studentId: true, classArmId: true },
        })
      : [];
    const armsByStudent = new Map<string, string[]>();
    for (const row of currentArms) {
      const list = armsByStudent.get(row.studentId) ?? [];
      list.push(row.classArmId);
      armsByStudent.set(row.studentId, list);
    }
    const toBill = new Map<string, typeof open>();
    const waitingStudents = new Set<string>();
    const waitingDetails: Array<{ studentId: string; reason: WaitingReason; anchorStatus: string | null }> = [];
    const wait = (studentId: string, reason: WaitingReason, anchorStatus: string | null) => {
      if (waitingStudents.has(studentId)) return;
      waitingStudents.add(studentId);
      waitingDetails.push({ studentId, reason, anchorStatus });
    };
    for (const charge of open) {
      const anchor = termInvoices.get(charge.studentId);
      if (!anchor) {
        wait(charge.studentId, "NO_TERM_INVOICE", null);
        continue;
      }
      if (!SUPPLEMENTARY_ANCHOR_STATUSES.includes(anchor.status as (typeof SUPPLEMENTARY_ANCHOR_STATUSES)[number])) {
        const reason: WaitingReason =
          anchor.status === "CANCELLED" ? "ANCHOR_CANCELLED" : anchor.status === "DRAFT" ? "ANCHOR_DRAFT" : "ANCHOR_REFUNDED";
        wait(charge.studentId, reason, anchor.status);
        continue;
      }
      const arms = armsByStudent.get(charge.studentId) ?? [];
      if (arms.length === 0) {
        wait(charge.studentId, "NO_CURRENT_ENROLMENT", anchor.status);
        continue;
      }
      if (arms.length === 1) anchor.classArmId = arms[0]!;
      const list = toBill.get(charge.studentId) ?? [];
      list.push(charge);
      toBill.set(charge.studentId, list);
    }
    return { toBill, termInvoices, waiting: waitingStudents.size, waitingDetails };
  }

  // ─── Read operations ───────────────────────────────────────────────────────

  async findById(authCtx: AuthContext, id: string): Promise<InvoiceDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.invoice.findFirst({ where: { id, schoolId: authCtx.schoolId }, include: { adjustments: { select: { status: true, deltaKobo: true } } } });
      if (!row) throw new NotFoundError("Invoice not found.");
      const issuerName = row.issuedBy
        ? await this.resolveIssuerName(db, authCtx.schoolId, row.issuedBy)
        : null;
      const identities = await this.resolveStudentIdentities(db, authCtx.schoolId, [
        row.studentId,
      ]);
      const dto = toDto(
        row,
        row.items as unknown as InvoiceLineItemDto[],
        issuerName,
        identities.get(row.studentId) ?? null,
      );
      const issue = await db.auditLog.findFirst({
        where: { schoolId: row.schoolId, action: AUDIT.issue, entityType: "invoice", entityId: id },
        select: { metadata: true },
      });
      dto.replacesInvoiceId = null;
      dto.replacementInvoiceId = null;
      const previousId = (issue?.metadata as { replacesCancelledInvoiceId?: unknown } | null)?.replacesCancelledInvoiceId;
      if (typeof previousId === "string") {
        const source = await db.invoice.findFirst({
          where: { id: previousId, schoolId: row.schoolId, studentId: row.studentId, termId: row.termId },
          select: { id: true },
        });
        dto.replacesInvoiceId = source?.id ?? null;
      }
      if (row.status === "CANCELLED") {
        dto.canRegenerate = row.sequence === 0 && row.totalPaid === 0 && !row.archivedAt;
        const replacement = await db.auditLog.findFirst({
          where: { schoolId: row.schoolId, action: AUDIT.issue, entityType: "invoice",
            metadata: { path: ["replacesCancelledInvoiceId"], equals: id } },
          select: { entityId: true },
        });
        if (replacement?.entityId) {
          const target = await db.invoice.findFirst({
            where: { id: replacement.entityId, schoolId: row.schoolId, studentId: row.studentId, termId: row.termId },
            select: { id: true },
          });
          dto.replacementInvoiceId = target?.id ?? null;
        }
      }
      return dto;
    });
  }

  async findAll(authCtx: AuthContext, query: ListInvoicesInput): Promise<PaginatedInvoicesDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      // search: the students whose name or admission number matches, then their
      // bills (Record payment, 2026-10-30). Capped at 50 students so a two-
      // letter search cannot fan out over the whole roster.
      let searchStudentIds: string[] | null = null;
      if (query.search) {
        const terms = query.search.split(/\s+/).filter(Boolean).slice(0, 4);
        const matches = await db.student.findMany({
          where: {
            schoolId: authCtx.schoolId,
            AND: terms.map((t) => ({
              OR: [
                { firstName: { contains: t, mode: "insensitive" as const } },
                { lastName: { contains: t, mode: "insensitive" as const } },
                { middleName: { contains: t, mode: "insensitive" as const } },
                { admissionNumber: { contains: t, mode: "insensitive" as const } },
              ],
            })),
          },
          select: { id: true },
          take: 50,
        });
        searchStudentIds = matches.map((m) => m.id);
      }

      const where: Prisma.InvoiceWhereInput = {
        schoolId: authCtx.schoolId,
        archivedAt: query.archived === "true" ? { not: null } : null,
        ...(query.classArmId ? { classArmId: query.classArmId } : {}),
        ...(query.termId ? { termId: query.termId } : {}),
        ...(query.studentId ? { studentId: query.studentId } : {}),
        ...(searchStudentIds ? { studentId: { in: searchStudentIds } } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.unpaid === "true" ? { status: { in: [...PAYABLE_INVOICE_STATUSES] } } : {}),
      };

      const [rows, total] = await Promise.all([
        db.invoice.findMany({
          where,
          include: { adjustments: { select: { status: true, deltaKobo: true } } },
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.invoice.count({ where }),
      ]);

      const [issuerNames, studentIdentities] = await Promise.all([
        this.resolveIssuerNames(
          db,
          authCtx.schoolId,
          rows.flatMap((row) => (row.issuedBy ? [row.issuedBy] : [])),
        ),
        this.resolveStudentIdentities(
          db,
          authCtx.schoolId,
          rows.map((row) => row.studentId),
        ),
      ]);

      const lineage = await this.batchedLineage(db, authCtx.schoolId, rows);
      return {
        data: rows.map((r) => {
          const dto = toDto(
            r,
            r.items as unknown as InvoiceLineItemDto[],
            r.issuedBy ? (issuerNames.get(r.issuedBy) ?? null) : null,
            studentIdentities.get(r.studentId) ?? null,
          );
          dto.replacesInvoiceId = lineage.get(r.id)?.replacesInvoiceId ?? null;
          dto.replacementInvoiceId = lineage.get(r.id)?.replacementInvoiceId ?? null;
          return dto;
        }),
        total,
        page: query.page,
        limit: query.limit,
      };
    });
  }

  async manageLifecycle(
    authCtx: AuthContext,
    ids: string[],
    action: "archive" | "restore" | "delete-draft",
    reason: string | undefined,
    ipAddress: string,
  ) {
    const outcomes: Array<{ id: string; outcome: string }> = [];
    for (const id of new Set(ids)) {
      const outcome = await withTenant(authCtx.schoolId, async (db) => {
        const key = { schoolId: authCtx.schoolId, id };
        if (reason) {
          await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${key.schoolId} AND id = ${id} FOR UPDATE`;
        }
        const row = await db.invoice.findFirst({ where: key });
        if (!row) return "not_found";
        if (action === "restore") {
          if (!row.archivedAt) return "not_archived";
        } else {
          if (row.archivedAt) return "already_archived";
          if (action === "archive" && row.status !== "CANCELLED") return "requires_cancelled";
          if (action === "delete-draft" && (row.status !== "DRAFT" || row.issuedAt || row.issuedBy)) return "requires_unused_draft";
          const where = { schoolId: key.schoolId, invoiceId: id };
          const [payments, claims, exceptions] = await Promise.all([
            db.payment.count({ where }),
            db.bankTransferClaim.count({ where: { ...where, ...(action === "archive" ? { status: "PENDING" as const } : {}) } }),
            db.paystackPaymentException.count({ where: { ...where, ...(action === "archive" ? { reviewStatus: "OPEN" } : {}) } }),
          ]);
          if (row.totalPaid || payments || claims || exceptions) return "financial_dependencies";
          if (action === "delete-draft") {
            const dependencies = await Promise.all([
              db.paymentLink.count({ where }), db.publicPaymentLink.count({ where }),
              db.bankTransferCheckout.count({ where }), db.paymentPlan.count({ where }),
              db.installmentRequest.count({ where }), db.studentCharge.count({ where }),
              db.reminderCampaignSend.count({ where }), db.storeOrder.count({ where }),
              db.notificationDelivery.count({ where: { schoolId: key.schoolId, OR: [{ eventId: id }, { eventId: { startsWith: `${id}:` } }] } }),
              db.auditLog.count({ where: { schoolId: key.schoolId, action: AUDIT.issue, entityType: "invoice", entityId: id } }),
            ]);
            if (dependencies.some(Boolean)) return "invoice_dependencies";
          }
        }
        if (!reason) return "eligible";
        if (action === "delete-draft") await db.invoice.delete({ where: { id } });
        else await db.invoice.update({ where: { id }, data: { archivedAt: action === "archive" ? new Date() : null } });
        await db.auditLog.create({
          data: {
            schoolId: key.schoolId, userId: authCtx.userId, ipAddress,
            action: `invoice.${action}`, entityType: "invoice", entityId: id,
            metadata: { reason, previousStatus: row.status },
          },
        });
        return "updated";
      }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return "invoice_dependencies";
        throw error;
      });
      outcomes.push({ id, outcome });
    }
    return outcomes;
  }

  // ─── Cancel ────────────────────────────────────────────────────────────────

  async cancel(authCtx: AuthContext, id: string, reqCtx: RequestContext): Promise<InvoiceDto> {
    const result = await withTenant(authCtx.schoolId, async (db) => {
      const updated = await this.cancelInTransaction(
        db,
        { schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: reqCtx.ipAddress },
        id,
      );

      const issuerName = updated.issuedBy
        ? await this.resolveIssuerName(db, authCtx.schoolId, updated.issuedBy)
        : null;
      const identities = await this.resolveStudentIdentities(db, authCtx.schoolId, [
        updated.studentId,
      ]);
      return toDto(
        updated,
        updated.items as unknown as InvoiceLineItemDto[],
        issuerName,
        identities.get(updated.studentId) ?? null,
      );
    });
    await this.paymentLinkInvalidation?.archivePending(authCtx.schoolId, id);
    return result;
  }

  /**
   * Cancels an invoice with no payments, audits it and returns its charges to
   * OPEN, on the caller's transaction. Pending payment links are marked for
   * archiving; the caller archives them after commit (archivePendingLinks).
   * Cancel also (PR #605 phase 2): expires open bank-transfer checkouts that
   * have no PENDING claim, so no fresh claim can be submitted against the dead
   * invoice (C6); and withdraws open instalment requests (PENDING/COUNTERED →
   * WITHDRAWN, audited per request, no decision email) while keeping the plan
   * row itself as history (C10).
   */
  async cancelInTransaction(
    db: PrismaClient,
    actor: { schoolId: string; userId: string | null; ipAddress: string | null },
    id: string,
  ): Promise<Prisma.InvoiceGetPayload<object>> {
    await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${actor.schoolId} AND id = ${id} FOR UPDATE`;
    // T5: tenant-scoped read — the raw lock above does not protect the
    // subsequent findUnique, which would return a cross-tenant row if RLS
    // were ever weakened. findById was already fixed the same way in #605.
    const row = await db.invoice.findFirst({ where: { id, schoolId: actor.schoolId } });
    if (!row) throw new NotFoundError("Invoice not found.");

    if (row.status === "PARTIALLY_PAID" || row.status === "PAID") {
      throw new ConflictError(
        "INVOICE_HAS_PAYMENTS",
        "Cannot cancel an invoice that has recorded payments.",
      );
    }
    if (row.status === "CANCELLED") {
      throw new ConflictError("INVOICE_ALREADY_CANCELLED", "Invoice is already cancelled.");
    }
    if (row.status === "REFUNDED") {
      throw new ConflictError("INVOICE_REFUNDED", "Cannot cancel a refunded invoice.");
    }

    // T1: the status check above is not enough on its own. recordManualOnce
    // writes the payment row before it recomputes totalPaid/status, so a crash
    // between the two leaves a SUCCESS payment row on an ISSUED invoice with
    // totalPaid still 0. The payment rows are ground truth; check them too.
    // A SUCCESS payment with allocatedKobo 0 still counts — it is recorded
    // money, and cancelling under it would strand it. REVERSED does not count.
    const recordedPayments = await db.payment.count({
      where: { schoolId: actor.schoolId, invoiceId: id, status: "SUCCESS" },
    });
    if (recordedPayments > 0 || row.totalPaid > 0) {
      throw new ConflictError(
        "INVOICE_HAS_PAYMENTS",
        "Cannot cancel an invoice that has recorded payments.",
      );
    }

    // Student credit applied to this invoice is recorded money too, even if
    // totalPaid is stale: cancel is blocked until the application is
    // reversed (which returns the credit to the student's balance). The
    // invoice lock above makes this check race-free against a concurrent
    // apply, which must take the same lock before inserting its entry.
    const creditApplied = await db.studentCreditEntry.aggregate({
      where: { schoolId: actor.schoolId, targetInvoiceId: id, kind: { in: ["APPLY", "REVERSE_APPLY"] } },
      _sum: { amountKobo: true },
    });
    if ((creditApplied._sum.amountKobo ?? 0) < 0) {
      throw new ConflictError(
        "INVOICE_HAS_CREDIT_APPLIED",
        "Cannot cancel an invoice with student credit applied to it. Reverse the credit application first, then cancel.",
      );
    }

    const updated = await db.invoice.update({
      where: { id },
      data: { status: "CANCELLED" },
    });

    // audit_logs has FORCE RLS — basePrisma without the school GUC set would be
    // blocked. All audit writes in this service must go through withTenant.
    await db.auditLog.create({
      data: {
        schoolId: actor.schoolId,
        userId: actor.userId,
        action: AUDIT.cancel,
        entityType: "invoice",
        entityId: id,
        ipAddress: actor.ipAddress,
        metadata: { previousStatus: row.status },
      },
    });
    // Phase 9 / CP5.1 — its charges go back to OPEN, to be voided or billed
    // again on a supplementary invoice (docs/modules/phase-9.md §13 CP5-D4).
    await this.charges.releaseFromInvoice(db, actor, id);
    await this.paymentLinkInvalidation?.markForArchive(db, actor.schoolId, id);
    // C6: expire open checkouts with no PENDING claim. The parent can no
    // longer be shown this checkout as open, and the submit-time invoice
    // check is then defence-in-depth rather than the only guard. Checkouts
    // with a live claim are untouched (the claim, not the checkout, is the
    // live artefact then), and no checkout row is deleted — they are the
    // audit trail of what the parent was told to pay.
    const expiredCheckouts = await db.bankTransferCheckout.updateMany({
      where: {
        schoolId: actor.schoolId,
        invoiceId: id,
        expiresAt: { gt: new Date() },
        supersededAt: null,
        claims: { none: { status: "PENDING" } },
      },
      data: { expiresAt: new Date() },
    });
    if (expiredCheckouts.count > 0) {
      await db.auditLog.create({
        data: {
          schoolId: actor.schoolId,
          userId: actor.userId,
          action: "bank-transfer.checkout.expired-on-cancel",
          entityType: "invoice",
          entityId: id,
          ipAddress: actor.ipAddress,
          metadata: { invoiceId: id, expiredCheckoutCount: expiredCheckouts.count },
        },
      });
    }
    // C10: open instalment requests are an outstanding ask — leaving them open
    // lets staff approve-into-an-error later and lets the guardian wait on an
    // answer that will never come. WITHDRAWN says exactly what happened (the
    // invoice it was about was withdrawn); REJECTED would be a lie, and no
    // decision email is sent. The plan row itself is kept as history.
    const openRequests = await db.installmentRequest.findMany({
      where: { schoolId: actor.schoolId, invoiceId: id, status: { in: ["PENDING", "COUNTERED"] } },
      select: { id: true, status: true },
    });
    if (openRequests.length > 0) {
      await db.installmentRequest.updateMany({
        where: { id: { in: openRequests.map((r) => r.id) } },
        data: { status: "WITHDRAWN" },
      });
      await db.auditLog.createMany({
        data: openRequests.map((r) => ({
          schoolId: actor.schoolId,
          userId: actor.userId,
          action: "installment-request.withdrawn",
          entityType: "installment_request",
          entityId: r.id,
          ipAddress: actor.ipAddress,
          metadata: { invoiceId: id, previousStatus: r.status, reason: "invoice-cancelled" },
        })),
      });
    }
    return updated;
  }

  /** After a cancel commits: archive the invoice's pending payment links. */
  async archivePendingLinks(schoolId: string, invoiceId: string): Promise<void> {
    await this.paymentLinkInvalidation?.archivePending(schoolId, invoiceId);
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  /** Batched lineage for a list page: two audit queries total, tenant-scoped,
   *  and every linked invoice re-validated same school/student/term. */
  private async batchedLineage(
    db: PrismaClient, schoolId: string,
    rows: Array<{ id: string; studentId: string; termId: string }>,
  ): Promise<Map<string, { replacesInvoiceId: string | null; replacementInvoiceId: string | null }>> {
    const out = new Map(rows.map((r) => [r.id, { replacesInvoiceId: null as string | null, replacementInvoiceId: null as string | null }]));
    if (rows.length === 0) return out;
    const ids = rows.map((r) => r.id);
    const [forward, reverse] = await Promise.all([
      db.auditLog.findMany({ where: { schoolId, action: AUDIT.issue, entityType: "invoice", entityId: { in: ids } },
        select: { entityId: true, metadata: true } }),
      db.$queryRaw<Array<{ entity_id: string; replaces_id: string }>>`
        SELECT entity_id, metadata->>'replacesCancelledInvoiceId' AS replaces_id
        FROM audit_logs WHERE school_id = ${schoolId} AND action = ${AUDIT.issue}
          AND entity_type = 'invoice' AND metadata->>'replacesCancelledInvoiceId' = ANY(${ids})`,
    ]);
    const candidates = new Map<string, { replaces?: string; replacement?: string }>();
    for (const a of forward) {
      const prev = (a.metadata as { replacesCancelledInvoiceId?: unknown } | null)?.replacesCancelledInvoiceId;
      if (typeof prev === "string" && a.entityId) candidates.set(a.entityId, { ...candidates.get(a.entityId), replaces: prev });
    }
    for (const a of reverse) candidates.set(a.replaces_id, { ...candidates.get(a.replaces_id), replacement: a.entity_id });
    const linkedIds = [...new Set([...candidates.values()].flatMap((c) => [c.replaces, c.replacement].filter(Boolean) as string[]))];
    if (linkedIds.length === 0) return out;
    const linked = await db.invoice.findMany({ where: { schoolId, id: { in: linkedIds } },
      select: { id: true, studentId: true, termId: true } });
    const linkedById = new Map(linked.map((i) => [i.id, i]));
    for (const row of rows) {
      const c = candidates.get(row.id);
      if (!c) continue;
      const valid = (id?: string | null) => {
        const target = id ? linkedById.get(id) : undefined;
        return target && target.studentId === row.studentId && target.termId === row.termId ? target.id : null;
      };
      out.set(row.id, { replacesInvoiceId: valid(c.replaces), replacementInvoiceId: valid(c.replacement) });
    }
    return out;
  }

  private async fetchArm(
    db: PrismaClient,
    schoolId: string,
    classArmId: string,
  ): Promise<ArmContext> {
    const arm = await db.classArm.findUnique({
      where: { id: classArmId },
      select: { classLevelId: true, schoolId: true },
    });
    if (!arm || arm.schoolId !== schoolId) {
      throw new NotFoundError("Class arm not found.");
    }
    return { classLevelId: arm.classLevelId };
  }

  private async fetchTerm(
    db: PrismaClient,
    schoolId: string,
    termId: string,
  ): Promise<TermContext> {
    const term = await db.term.findUnique({
      where: { id: termId },
      select: { academicYearId: true, schoolId: true },
    });
    if (!term || term.schoolId !== schoolId) {
      throw new NotFoundError("Term not found.");
    }
    return { academicYearId: term.academicYearId };
  }

  private async fetchFeeItems(
    db: PrismaClient,
    schoolId: string,
    classLevelId: string,
    classArmId: string,
    termId: string,
    academicYearId: string,
  ): Promise<FeeItemForSnapshot[]> {
    const rows = await db.feeItem.findMany({
      where: {
        schoolId,
        active: true,
        // Null scope field means "applies to all" — match both null and specific value.
        AND: [
          { OR: [{ classLevelId: null }, { classLevelId }] },
          { OR: [{ classArmId: null }, { classArmId }] },
          { OR: [{ termId: null }, { termId }] },
          { OR: [{ academicYearId: null }, { academicYearId }] },
        ],
      },
      select: {
        id: true,
        name: true,
        amount: true,
        categoryId: true,
        category: { select: { name: true } },
      },
      orderBy: [{ categoryId: "asc" }, { name: "asc" }],
    });

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      amount: r.amount,
      categoryId: r.categoryId,
      categoryName: r.category.name,
    }));
  }

  private async fetchDiscountRules(
    db: PrismaClient,
    schoolId: string,
    studentId: string,
    termId: string,
    academicYearId: string,
  ): Promise<DiscountRuleForSnapshot[]> {
    return db.discountRule.findMany({
      where: {
        schoolId,
        studentId,
        active: true,
        OR: [
          { duration: "LIFETIME" },
          { duration: "TERM", termId },
          { duration: "SESSION", academicYearId },
        ],
      },
      select: {
        id: true,
        name: true,
        feeItemId: true,
        feeCategoryId: true,
        discountType: true,
        value: true,
      },
    });
  }

  private async resolveIssuerName(
    db: PrismaClient,
    schoolId: string,
    userId: string,
  ): Promise<string | null> {
    const names = await this.resolveIssuerNames(db, schoolId, [userId]);
    return names.get(userId) ?? null;
  }

  // Batched student identity for the list/detail surfaces. Mirrors
  // resolveIssuerNames exactly: ONE findMany over the de-duplicated id set,
  // never a per-row lookup, so a 200-invoice page costs two queries rather
  // than 201. Both fields are tenant-scoped by the `schoolId` filter on top
  // of RLS — a student id from another school resolves to nothing rather
  // than leaking a name.
  private async resolveStudentIdentities(
    db: PrismaClient,
    schoolId: string,
    studentIds: string[],
  ): Promise<Map<string, StudentIdentity>> {
    const uniqueIds = [...new Set(studentIds)];
    if (uniqueIds.length === 0) return new Map();

    const students = await db.student.findMany({
      where: { schoolId, id: { in: uniqueIds } },
      select: { id: true, firstName: true, lastName: true, admissionNumber: true },
    });
    return new Map(
      students.map((student) => [
        student.id,
        {
          studentName: `${student.firstName} ${student.lastName}`.trim() || null,
          admissionNumber: student.admissionNumber,
        },
      ]),
    );
  }

  private async resolveIssuerNames(
    db: PrismaClient,
    schoolId: string,
    userIds: string[],
  ): Promise<Map<string, string>> {
    const uniqueIds = [...new Set(userIds)];
    if (uniqueIds.length === 0) return new Map();

    const users = await db.user.findMany({
      where: { schoolId, id: { in: uniqueIds } },
      select: { id: true, firstName: true, lastName: true },
    });
    return new Map(
      users.map((user) => [user.id, `${user.firstName} ${user.lastName}`.trim()]),
    );
  }
}

// ---------------------------------------------------------------------------
// DTO mapping
// ---------------------------------------------------------------------------

interface StudentIdentity {
  studentName: string | null;
  admissionNumber: string | null;
}

function toDto(
  row: {
    id: string;
    schoolId: string;
    studentId: string;
    termId: string;
    academicYearId: string;
    classArmId: string | null;
    status: string;
    archivedAt?: Date | null;
    sequence: number;
    totalAmount: number;
    totalDiscount: number;
    totalDue: number;
    totalPaid: number;
    dueDate: Date | null;
    issuedAt: Date | null;
    issuedBy: string | null;
    createdAt: Date;
    updatedAt: Date;
    adjustments?: { status: string; deltaKobo: number }[];
  },
  items: InvoiceLineItemDto[],
  issuedByName: string | null,
  studentIdentity: StudentIdentity | null,
): InvoiceDto {
  return {
    id: row.id,
    reference: invoiceReferenceFor(row.id),
    schoolId: row.schoolId,
    studentId: row.studentId,
    studentName: studentIdentity?.studentName ?? null,
    admissionNumber: studentIdentity?.admissionNumber ?? null,
    termId: row.termId,
    academicYearId: row.academicYearId,
    classArmId: row.classArmId,
    status: row.status as InvoiceStatus,
    archivedAt: row.archivedAt ?? null,
    sequence: row.sequence,
    kind: invoiceKind(row.sequence),
    isHistorical: row.sequence < 0,
    canRegenerate: row.status === "CANCELLED" && row.sequence === 0 && row.totalPaid === 0 && !row.archivedAt,
    replacesInvoiceId: null,
    replacementInvoiceId: null,
    items,
    totalAmount: row.totalAmount,
    totalDiscount: row.totalDiscount,
    totalDue: row.totalDue,
    totalPaid: row.totalPaid,
    originalTotalDue: row.totalDue - (row.adjustments ?? []).filter((a) => a.status === "APPROVED").reduce((sum, a) => sum + a.deltaKobo, 0),
    approvedAdjustmentDelta: (row.adjustments ?? []).filter((a) => a.status === "APPROVED").reduce((sum, a) => sum + a.deltaKobo, 0),
    hasApprovedAdjustment: (row.adjustments ?? []).some((a) => a.status === "APPROVED"),
    hasPendingAdjustment: (row.adjustments ?? []).some((a) => a.status === "PENDING_APPROVAL"),
    dueDate: row.dueDate ? row.dueDate.toISOString().slice(0, 10) : null,
    issuedAt: row.issuedAt,
    issuedBy: row.issuedBy,
    issuedByName,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
