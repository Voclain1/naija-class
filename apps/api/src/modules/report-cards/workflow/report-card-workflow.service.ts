import { Injectable, Optional } from "@nestjs/common";

import { Prisma, withTenant } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  ValidationError,
  planFeatureAvailableForSchool,
  readReportCardDesign,
  NotFoundError,
  type PrincipalNoteResultDto,
  type PrincipalNoteUpdateInput,
  type PromotionStatusUpdateInput,
  type ReportCardArmActionInput,
  type ReportCardArmReopenInput,
  type ReportCardCommentUpdateInput,
  type ResultAccessModeDto,
  type ReportCardDto,
  type ReportCardTransitionResultDto,
} from "@school-kit/types";

import type { AuthContext } from "../../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../../common/auth/role-check";
import { currentPlanEnforcement } from "../../../common/plans/plan-limits";
import { wakeRenderWorker } from "../render/wake-render-worker";
import { REPORT_CARD_SELECT, ReportCardService, toReportCardDto } from "../report-card.service";
import { assertOwnerAdminOrFormTeacher } from "./form-teacher-guard";
import { isFinalTerm } from "./final-term";
import { assertNoReleasedCards } from "./released-guard";
import { EventNotifierService } from "../../notifications/event-notifier.service.js";
import { isArmFullySignedOff } from "./subject-reviewed-cascade";
import { assertAllInState, distinctStatuses } from "./transitions";
import { lockAcademicConfigShared } from "../../grading/grading-resolution";
import { assertReauthenticated } from "../../academic-changes/reauthenticate";
import { archiveCardVersions, freezeIssuedSubjects } from "../report-card-revisions";

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

/**
 * Sprint 3 deputy scope + defaults (Voclain, 2026-12-18): Vice Principal /
 * Assistant Head Teacher carry the leadership functions, so they approve
 * and release report cards (including choosing the FREE/PAID accessMode at
 * release) alongside Principal / Head Teacher and owner/admin. Promotion
 * status and the principal's note are Principal/Head-only (below): a
 * deputy approving a final-term arm may therefore have to wait for the
 * Principal/Head to set promotion statuses first — that ordering is the
 * point of the default, not a bug. Reopen stays owner-only. Head Teacher
 * oversight is whole-school by default; a stage restriction applies only
 * where a school has explicitly assigned one (no narrow default, and no
 * stage model silently narrowing access here).
 */
export const REPORT_CARD_APPROVER_ROLES = [
  "owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher",
] as const;

/** Promotion status + principal's note: deputies are gated OUT. */
export const REPORT_CARD_PRINCIPAL_ONLY_ROLES = [
  "owner", "admin", "principal", "head_teacher",
] as const;

/**
 * Form review: owner/admin, the arm's form teacher, or the HOD / Level
 * Coordinator reviewing whole-school (no department/level model yet —
 * documented limitation). HOD review is the transition only; it does not
 * grant form-teacher comment editing or AI comment generation.
 */
export const REPORT_CARD_FORM_REVIEW_ROLES = [
  "owner", "admin", "teacher", "hod_coordinator",
] as const;

const AUDIT = {
  formReview: "report-card.form-review",
  // Matches the @Permissions key + the spec's audit-action list. (Renamed from
  // "report-card.approve" in slice-9 cp2 — audit action strings should match
  // permission names; the divergence was a trip hazard. A data migration
  // rewrites existing audit_logs rows.)
  approve: "report-card.principal-approve",
  release: "report-card.release",
  reopen: "report-card.reopen",
  comment: "report-card.comment",
  promotionStatus: "report-card.promotion-status",
} as const;

// ReportCardWorkflowService (Phase 2 / Slice 6) — the arm-batch approval state
// machine. Kept SEPARATE from ReportCardService (materialization/read/render) so
// the workflow concern is cohesive; the controller injects both. cp1 ships
// form-review + approve; cp2 adds release + reopen + comment editing here.
//
// Every transition is per (term, classArm): load all the arm's cards, assert
// they're all in a legal source state (else 409), then updateMany them together
// in one withTenant tx. Preconditions are re-checked INSIDE the tx (the spec's
// race answer).
@Injectable()
export class ReportCardWorkflowService {
  // ReportCardService injected for enqueueArmRenderInTx (release composes the
  // render enqueue in its own tx). No cycle: ReportCardService has no dependency
  // back on the workflow service.
  constructor(
    private readonly reportCards: ReportCardService,
    // Optional so the specs that construct this service directly keep
    // working, and because a missing notifier must never fail a release:
    // the release is the decision, the notification is about it (N7).
    @Optional() private readonly events?: EventNotifierService,
  ) {}

  // POST /report-cards/arm/form-review — owner/admin, the arm's FORM teacher,
  // or the HOD/Level Coordinator (whole-school review, see const above).
  // DRAFT/SUBJECT_REVIEWED → FORM_REVIEWED. Re-verifies all subjects signed off
  // (so a stale SUBJECT_REVIEWED, after an un-sign-off, 409s here).
  async formReview(
    authCtx: AuthContext,
    input: ReportCardArmActionInput,
    reqCtx: RequestContext,
  ): Promise<ReportCardTransitionResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, REPORT_CARD_FORM_REVIEW_ROLES);

    return withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId); // results work and academic changes never interleave
      // HOD whole-school review bypasses the form-teacher guard HERE only.
      // The shared guard itself stays owner/admin/form-teacher because the
      // AI form-comment generator also uses it, and HOD holds no
      // report-card-comment.generate permission (AI spend).
      const roleKeys = (
        await db.userRole.findMany({
          where: { userId: authCtx.userId },
          select: { role: { select: { key: true } } },
        })
      ).map((g) => g.role.key);
      if (roleKeys.includes("hod_coordinator")) {
        const arm = await db.classArm.findUnique({
          where: { id: input.classArmId },
          select: { id: true },
        });
        if (!arm) throw new NotFoundError("Class arm not found.");
      } else {
        await this.assertOwnerAdminOrFormTeacher(db, authCtx, input.classArmId);
      }

      const cards = await this.loadArmCards(db, input);
      assertAllInState(cards, ["DRAFT", "SUBJECT_REVIEWED"], "submit for form review");

      // Belt-and-braces precondition: every subject signed off RIGHT NOW. The
      // stored SUBJECT_REVIEWED can be stale (a subject got un-signed after the
      // eager cascade); this is where that 409s.
      if (!(await isArmFullySignedOff(db, input.termId, input.classArmId))) {
        throw new ConflictError(
          "SUBJECTS_NOT_SIGNED_OFF",
          "Every subject must be signed off before the arm can go to form review.",
        );
      }

      const fromStatus = distinctStatuses(cards).join(",");
      await db.reportCard.updateMany({
        where: { termId: input.termId, classArmId: input.classArmId },
        data: { status: "FORM_REVIEWED", formReviewedAt: new Date(), formReviewedBy: authCtx.userId },
      });

      await this.writeAudit(db, authCtx, reqCtx, AUDIT.formReview, input, fromStatus, "FORM_REVIEWED", cards.length);
      return { status: "FORM_REVIEWED", cardCount: cards.length };
    });
  }

  // POST /report-cards/arm/approve — owner/admin/Principal/Head Teacher/deputies.
  // FORM_REVIEWED → PRINCIPAL_APPROVED.
  async approve(
    authCtx: AuthContext,
    input: ReportCardArmActionInput,
    reqCtx: RequestContext,
  ): Promise<ReportCardTransitionResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, REPORT_CARD_APPROVER_ROLES);

    return withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId); // results work and academic changes never interleave
      const arm = await db.classArm.findUnique({ where: { id: input.classArmId }, select: { id: true } });
      if (!arm) throw new NotFoundError("Class arm not found.");

      const cards = await this.loadArmCards(db, input);
      assertAllInState(cards, ["FORM_REVIEWED"], "approve");

      // D53: a final-term arm cannot be approved until every card carries the
      // end-of-year decision. Blocking here, at the principal's step, is what
      // keeps a released final-term card from ever reaching a family with the
      // one line they open it for left blank.
      if (await isFinalTerm(db, input.termId)) {
        const missing = cards.filter((card) => card.promotionStatus === null).length;
        if (missing > 0) {
          throw new ConflictError(
            "PROMOTION_STATUS_MISSING",
            `${missing} ${missing === 1 ? "student has" : "students have"} no promotion status yet. ` +
              "Set one for every student before approving the final term.",
            { missing },
          );
        }
      }

      const fromStatus = distinctStatuses(cards).join(",");
      await db.reportCard.updateMany({
        where: { termId: input.termId, classArmId: input.classArmId },
        data: {
          status: "PRINCIPAL_APPROVED",
          principalApprovedAt: new Date(),
          principalApprovedBy: authCtx.userId,
        },
      });

      await this.writeAudit(db, authCtx, reqCtx, AUDIT.approve, input, fromStatus, "PRINCIPAL_APPROVED", cards.length);
      return { status: "PRINCIPAL_APPROVED", cardCount: cards.length };
    });
  }

  // POST /report-cards/arm/release — owner/admin/Principal/Head Teacher/deputies
  // (accessMode FREE/PAID is chosen here by whoever releases). PRINCIPAL_APPROVED →
  // RELEASED + enqueue per-card render jobs, ALL IN ONE TX. If the enqueue throws
  // (Redis down), the whole transition rolls back — no RELEASED-with-no-pending-
  // render window. Render FAILURES after commit do NOT roll back RELEASED:
  // release is the academic decision, the PDF is its artifact (the worker flips
  // pdfStatus → FAILED individually and the UI offers Regenerate).
  async release(
    authCtx: AuthContext,
    // accessMode optional here too, defaulting to FREE like the HTTP schema.
    input: ReportCardArmActionInput & { accessMode?: ResultAccessModeDto },
    reqCtx: RequestContext,
  ): Promise<ReportCardTransitionResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, REPORT_CARD_APPROVER_ROLES);
    const accessMode: ResultAccessModeDto = input.accessMode ?? "FREE";

    const result: ReportCardTransitionResultDto = await withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId); // results work and academic changes never interleave
      const term = await db.term.findUnique({ where: { id: input.termId }, select: { id: true } });
      if (!term) throw new NotFoundError("Term not found.");
      const arm = await db.classArm.findUnique({ where: { id: input.classArmId }, select: { id: true } });
      if (!arm) throw new NotFoundError("Class arm not found.");

      const cards = await this.loadArmCards(db, input);
      assertAllInState(cards, ["PRINCIPAL_APPROVED"], "release");

      await db.reportCard.updateMany({
        where: { termId: input.termId, classArmId: input.classArmId },
        // accessMode (CP6b, D48): one choice for the whole arm, fixed until a
        // reopen (D18).
        data: { status: "RELEASED", releasedAt: new Date(), pdfStatus: "PENDING", accessMode },
      });

      // Freeze exactly what is being issued, in the same transaction.
      await freezeIssuedSubjects(db, authCtx.schoolId, input.termId, input.classArmId);

      // Compose the slice-5 enqueue in THIS tx. Throws here roll the release back.
      const enqueuedCount = await this.reportCards.enqueueArmRenderInTx(
        db,
        authCtx.schoolId,
        authCtx.userId,
        input.termId,
        input.classArmId,
      );

      await this.writeAuditMeta(db, authCtx, reqCtx, AUDIT.release, input.classArmId, {
        termId: input.termId,
        classArmId: input.classArmId,
        fromStatus: "PRINCIPAL_APPROVED",
        toStatus: "RELEASED",
        cardCount: cards.length,
        enqueuedCount,
        accessMode,
      });
      if (accessMode === "FREE") await this.events?.queuePaidResults?.(
        db, authCtx.schoolId, input.termId, input.classArmId, cards.map(({ studentId }) => studentId),
      );
      return { status: "RELEASED", cardCount: cards.length };
    });

    // Tell the families, after the tx commits and never inside it (N7): the
    // release is the academic decision, the notification is about it.
    await this.events?.resultsReleased({
      schoolId: authCtx.schoolId,
      termId: input.termId,
      classArmId: input.classArmId,
      accessMode,
    });

    // Wake the render worker machine after the tx commits (Fly scale-to-zero).
    // Jobs wait in the BullMQ queue during cold start (~21 s measured);
    // acceptable for batch rendering. See wake-render-worker.ts for why this
    // is required at all, and why it must be after commit rather than inside
    // enqueueArmRenderInTx() where both callers share code.
    wakeRenderWorker("report-card release");

    return result;
  }

  // POST /report-cards/arm/reopen — OWNER ONLY (admin excluded per spec; the
  // dedicated principal role is deferred). Audited rollback to DRAFT from ANY
  // non-DRAFT state. Clears the workflow timestamps for a clean re-walk;
  // PRESERVES the PDF artifact (generatedAt / artifactUrl / pdfStatus) — the R2
  // blob stays at its deterministic path and a re-release overwrites it.
  async reopen(
    authCtx: AuthContext,
    input: ReportCardArmReopenInput,
    reqCtx: RequestContext,
  ): Promise<ReportCardTransitionResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner"]);

    return withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId); // results work and academic changes never interleave
      const arm = await db.classArm.findUnique({ where: { id: input.classArmId }, select: { id: true } });
      if (!arm) throw new NotFoundError("Class arm not found.");

      const cards = await db.reportCard.findMany({
        where: { termId: input.termId, classArmId: input.classArmId },
        select: { id: true, status: true, pdfStatus: true },
      });
      if (cards.length === 0) {
        throw new ConflictError("NO_REPORT_CARDS", "No report cards to reopen — build the arm first.");
      }

      // A release is what families see. Withdrawing it needs the same Danger Zone
      // confirmation as the reviewed change, so this older endpoint cannot be the
      // easy way around it.
      if (cards.some((c) => c.status === "RELEASED")) {
        if (input.typedPhrase !== "REOPEN RESULTS" || input.reason.length < 3) {
          throw new ConflictError("DANGER_ZONE_CONFIRMATION_REQUIRED", 'Reopening released results needs the typed phrase "REOPEN RESULTS" and a reason of at least 3 characters.');
        }
        await assertReauthenticated(authCtx, input.currentPassword);
      }

      // Race guard: never reopen while a render is mid-flight (the worker would
      // otherwise write GENERATED onto a card we just rolled to DRAFT).
      if (cards.some((c) => c.pdfStatus === "GENERATING")) {
        throw new ConflictError(
          "ARM_RENDER_IN_FLIGHT",
          "Cannot reopen while a PDF render is in progress; retry shortly.",
        );
      }

      const fromStatuses = [...new Set(cards.map((c) => c.status))].sort();
      // Keep the version the card held before it goes back to draft.
      await archiveCardVersions(db, {
        schoolId: authCtx.schoolId, termId: input.termId, classArmId: input.classArmId, actorId: authCtx.userId,
        reason: input.reason ?? null, operationId: null,
        statuses: ["SUBJECT_REVIEWED", "FORM_REVIEWED", "PRINCIPAL_APPROVED", "RELEASED"],
      });
      await db.reportCard.updateMany({
        where: { termId: input.termId, classArmId: input.classArmId },
        data: {
          status: "DRAFT",
          formReviewedAt: null,
          formReviewedBy: null,
          principalApprovedAt: null,
          principalApprovedBy: null,
          releasedAt: null,
          // CP6b (D18): the access mode is chosen again at the next release.
          // Unlocks families already paid for are kept (result_unlocks).
          accessMode: null,
          // PRESERVE: generatedAt, artifactUrl, pdfStatus — not touched.
        },
      });

      await this.writeAuditMeta(db, authCtx, reqCtx, AUDIT.reopen, input.classArmId, {
        termId: input.termId,
        classArmId: input.classArmId,
        fromStatuses,
        toStatus: "DRAFT",
        reason: input.reason,
        cardCount: cards.length,
      });
      return { status: "DRAFT", cardCount: cards.length };
    });
  }

  // PATCH /report-cards/:id — per-card form-teacher comment. owner/admin OR the
  // arm's form teacher. Editable ONLY in DRAFT / SUBJECT_REVIEWED (Q5 matrix).
  async editFormTeacherComment(
    authCtx: AuthContext,
    reportCardId: string,
    input: ReportCardCommentUpdateInput,
    reqCtx: RequestContext,
  ): Promise<ReportCardDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const card = await db.reportCard.findUnique({
        where: { id: reportCardId },
        select: { id: true, studentId: true, termId: true, classArmId: true, status: true },
      });
      if (!card) throw new NotFoundError("Report card not found.");
      await this.assertOwnerAdminOrFormTeacher(db, authCtx, card.classArmId);

      if (card.status !== "DRAFT" && card.status !== "SUBJECT_REVIEWED") {
        throw new ConflictError(
          "COMMENT_NOT_EDITABLE",
          "Report details and the form teacher's comment can only be edited while the arm is in DRAFT or SUBJECT_REVIEWED.",
        );
      }
      // Defence-in-depth: the state gate already excludes RELEASED, but run the
      // immutability guard too so a future state-gate bug can't slip an edit
      // onto a released card.
      await assertNoReleasedCards(db, card.termId, [card.studentId]);

      const profile = input.reportProfile;
      if (profile && profile.customFields.length > 0) {
        const school = await db.school.findUniqueOrThrow({ where: { id: authCtx.schoolId }, select: { plan: true, pioneerGrantedAt: true, pioneerEndsAt: true, reportCardDesign: true } });
        if (!planFeatureAvailableForSchool(school, "reportCardBranding", currentPlanEnforcement())) {
          throw new ForbiddenError("PLAN_FEATURE_UNAVAILABLE", "Custom report card fields require a paid plan.");
        }
        const definitions = readReportCardDesign(school.reportCardDesign).customFields;
        profile.customFields = profile.customFields.map((field) => {
          const definition = definitions.find((d) => d.key === field.key);
          if (!definition) throw new ValidationError("Unknown custom report card field.");
          return { ...definition, value: field.value };
        });
      }
      // Recheck state in the UPDATE itself: a concurrent form review must
      // not allow a write that read the old editable state to land afterwards.
      const changed = await db.reportCard.updateMany({
        where: { id: reportCardId, status: { in: ["DRAFT", "SUBJECT_REVIEWED"] } },
        data: {
          ...(input.formTeacherComment !== undefined ? { formTeacherComment: input.formTeacherComment } : {}),
          ...(profile ? { reportProfile: profile as Prisma.InputJsonValue } : {}),
        },
      });
      if (changed.count !== 1) {
        throw new ConflictError("COMMENT_NOT_EDITABLE", "This report card has moved past form review. Reload before making changes.");
      }
      const updated = await db.reportCard.findUniqueOrThrow({ where: { id: reportCardId }, select: REPORT_CARD_SELECT });

      await this.writeAuditMeta(db, authCtx, reqCtx, AUDIT.comment, reportCardId, {
        reportCardId,
        field: input.reportProfile ? "reportProfile" : "formTeacherComment",
        termId: card.termId,
        classArmId: card.classArmId,
      });
      return toReportCardDto(updated);
    });
  }

  // PUT /report-cards/arm/principal-note — owner/admin/Principal/Head Teacher ONLY
  // (deputies gated out, Sprint 3 defaults). The arm-term note,
  // fanned out identically onto EVERY card in (term, arm). Editable ONLY in
  // FORM_REVIEWED (Q5 matrix).
  async editPrincipalNote(
    authCtx: AuthContext,
    input: PrincipalNoteUpdateInput,
    reqCtx: RequestContext,
  ): Promise<PrincipalNoteResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, REPORT_CARD_PRINCIPAL_ONLY_ROLES);

    return withTenant(authCtx.schoolId, async (db) => {
      const arm = await db.classArm.findUnique({ where: { id: input.classArmId }, select: { id: true } });
      if (!arm) throw new NotFoundError("Class arm not found.");

      const cards = await this.loadArmCards(db, input);
      // State gate (Q5): FORM_REVIEWED only. Uses COMMENT_NOT_EDITABLE (a comment
      // edit, not a workflow transition) — consistent with formTeacherComment.
      if (cards.length === 0) {
        throw new ConflictError("NO_REPORT_CARDS", "No report cards to annotate — build the arm first.");
      }
      if (cards.some((card) => card.status !== "FORM_REVIEWED")) {
        throw new ConflictError(
          "COMMENT_NOT_EDITABLE",
          "The principal's note can only be edited while the arm is in FORM_REVIEWED.",
        );
      }
      // Defence-in-depth immutability guard (RELEASED excluded by the gate above).
      const studentIds = await this.armStudentIds(db, input);
      await assertNoReleasedCards(db, input.termId, studentIds);

      await db.reportCard.updateMany({
        where: { termId: input.termId, classArmId: input.classArmId },
        data: { principalNote: input.principalNote },
      });

      await this.writeAuditMeta(db, authCtx, reqCtx, AUDIT.comment, input.classArmId, {
        termId: input.termId,
        classArmId: input.classArmId,
        field: "principalNote",
        cardCount: cards.length,
      });
      return { cardCount: cards.length };
    });
  }

  // PATCH /report-cards/:id/promotion-status — owner/admin/Principal/Head Teacher ONLY
  // (deputies gated out, Sprint 3 defaults; Phase 8 /
  // CP6a, §20.3). The end-of-year decision for one student, set at the
  // principal's step: FORM_REVIEWED only, final term only. A reopen keeps it
  // (it is a decision about the student, not about the marks), and RELEASED
  // freezes it like everything else on the card.
  async setPromotionStatus(
    authCtx: AuthContext,
    reportCardId: string,
    input: PromotionStatusUpdateInput,
    reqCtx: RequestContext,
  ): Promise<ReportCardDto> {
    await assertUserActiveAndHasOneOf(authCtx, REPORT_CARD_PRINCIPAL_ONLY_ROLES);

    return withTenant(authCtx.schoolId, async (db) => {
      const card = await db.reportCard.findUnique({
        where: { id: reportCardId },
        select: { id: true, studentId: true, termId: true, classArmId: true, status: true, promotionStatus: true },
      });
      if (!card) throw new NotFoundError("Report card not found.");

      if (!(await isFinalTerm(db, card.termId))) {
        throw new ConflictError(
          "PROMOTION_NOT_FINAL_TERM",
          "A promotion status can only be set on the last term of the academic year.",
        );
      }
      if (card.status !== "FORM_REVIEWED") {
        throw new ConflictError(
          "PROMOTION_STATUS_NOT_EDITABLE",
          "The promotion status can only be set while the arm is in FORM_REVIEWED.",
        );
      }
      // Defence-in-depth, as for the comments: the state gate already excludes
      // RELEASED.
      await assertNoReleasedCards(db, card.termId, [card.studentId]);

      const updated = await db.reportCard.update({
        where: { id: reportCardId },
        data: { promotionStatus: input.promotionStatus },
        select: REPORT_CARD_SELECT,
      });

      await this.writeAuditMeta(db, authCtx, reqCtx, AUDIT.promotionStatus, reportCardId, {
        reportCardId,
        studentId: card.studentId,
        termId: card.termId,
        classArmId: card.classArmId,
        from: card.promotionStatus,
        to: input.promotionStatus,
      });
      return toReportCardDto(updated);
    });
  }

  // =========================================================================
  // Internals
  // =========================================================================

  private loadArmCards(db: TenantDb, input: { termId: string; classArmId: string }) {
    return db.reportCard.findMany({
      where: { termId: input.termId, classArmId: input.classArmId },
      select: { id: true, status: true, promotionStatus: true, studentId: true },
    });
  }

  private async armStudentIds(db: TenantDb, input: { termId: string; classArmId: string }): Promise<string[]> {
    const rows = await db.reportCard.findMany({
      where: { termId: input.termId, classArmId: input.classArmId },
      select: { studentId: true },
    });
    return rows.map((r) => r.studentId);
  }

  // owner/admin manage any arm; a teacher only the arm they FORM-teach. A
  // stranger teacher gets 404 (mirrors ReportCardService.assertCanReadArm — we
  // don't reveal arms outside the caller's scope).
  // Moved to ./form-teacher-guard.ts in Phase 5 slice 4 so the AI form-comment
  // generator enforces the identical rule instead of a second copy. Kept as a
  // thin private wrapper: every call site in this service reads unchanged.
  private async assertOwnerAdminOrFormTeacher(
    db: TenantDb,
    authCtx: AuthContext,
    classArmId: string,
  ): Promise<void> {
    return assertOwnerAdminOrFormTeacher(db, authCtx, classArmId);
  }

  private async writeAudit(
    db: TenantDb,
    authCtx: AuthContext,
    reqCtx: RequestContext,
    action: string,
    input: ReportCardArmActionInput,
    fromStatus: string,
    toStatus: string,
    cardCount: number,
  ): Promise<void> {
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action,
        entityType: "report_card",
        entityId: input.classArmId,
        ipAddress: reqCtx.ipAddress,
        metadata: {
          termId: input.termId,
          classArmId: input.classArmId,
          fromStatus,
          toStatus,
          cardCount,
        } satisfies Prisma.InputJsonValue,
      },
    });
  }

  // Generic audit writer for the cp2 actions whose metadata shapes differ from
  // the form-review/approve pair (release adds enqueuedCount; reopen adds
  // reason + fromStatuses; comment adds field).
  private async writeAuditMeta(
    db: TenantDb,
    authCtx: AuthContext,
    reqCtx: RequestContext,
    action: string,
    entityId: string,
    metadata: Prisma.InputJsonValue,
  ): Promise<void> {
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action,
        entityType: "report_card",
        entityId,
        ipAddress: reqCtx.ipAddress,
        metadata,
      },
    });
  }
}
