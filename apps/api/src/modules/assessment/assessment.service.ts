import { Injectable } from "@nestjs/common";
import * as crypto from "node:crypto";

import { Prisma, withTenant } from "@school-kit/db";
import {
  NotFoundError,
  ValidationError,
  findRawMarkError,
  findScoreError,
  scaleRawMark,
  resolveLetterGrade,
  sumComponentScores,
  type AssessmentDto,
  type AssessmentFeedQuery,
  type AssessmentFeedResponse,
  type AssessmentScoreDto,
  type AssessmentWithScoresDto,
  type BulkAssessmentScoreInput,
  type PreviewAssessmentScoreInput,
  type ScorePreviewResponse,
  type ScorePreviewRowDto,
  type CreateAssessmentScoreInput,
  type SignOffBulkInput,
  type UpdateAssessmentScoreInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
// Slice 6 — released-card immutability gate + SUBJECT_REVIEWED cascade. Plain
// functions (not Nest providers) so there's no AssessmentModule ↔
// ReportCardsModule DI cycle; the files they live in import only db + types.
import { assertComponentsInTermScheme, classLevelsOf, createCellResolver, lockAcademicConfigShared, termColumnIds } from "../grading/grading-resolution";
import { createBoundaryResolver } from "../grading/boundary-resolution";
import { assertNoReleasedCards } from "../report-cards/workflow/released-guard";
import { cascadeSubjectReviewedIfComplete } from "../report-cards/workflow/subject-reviewed-cascade";
import { getTeacherScope } from "../teacher-scope/teacher-scope.helper";

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

// Audit-action naming — singular resource, dotted verb (locked in slice 1).
const AUDIT = {
  scoreCreate: "assessment-score.create",
  scoreUpdate: "assessment-score.update",
  signOff: "assessment.sign-off",
} as const;

/**
 * Pure scope rule (unit-tested per role): owner/admin unscoped; HOD/Exam
 * Officer unscoped only for whole-school duty READS; a teacher otherwise
 * stays scoped to their own (arm, subject), including Teacher+HOD/Exam on
 * score writes and sign-off.
 */
export function isAssessmentTeacherScoped(
  roleKeys: readonly string[],
  wholeSchoolDutyRead = false,
): boolean {
  const privileged =
    roleKeys.includes("owner") ||
    roleKeys.includes("admin") ||
    (wholeSchoolDutyRead &&
      (roleKeys.includes("hod_coordinator") || roleKeys.includes("exam_officer")));
  return !privileged && roleKeys.includes("teacher");
}

// Explicit override for bulkUpsertScores's withTenant transaction below —
// Prisma's interactive-transaction default is 5000ms. Production incident
// 2026-08-04: that transaction chains term/component/enrollment/scope/
// released-card checks, a per-row score write, and a per-student
// materialize pass, and real Neon latency pushed elapsed time past 5000ms
// even for a 2-student save — failing every save with the same
// "Transaction already closed"/"Transaction not found" error signature as
// the 2026-08-02/03 signup incident (see SIGNUP_TRANSACTION_TIMEOUT_MS in
// auth.service.ts). 15s (not signup's 20s) — this is a high-frequency,
// multi-teacher-concurrent endpoint rather than a one-time bootstrap, so
// less headroom is deliberately traded for less time holding a connection
// under contention. This is a backstop on TOP OF, not instead of, cutting
// the round-trip count itself (see materializeSummaryBatch and the raw
// multi-row score upsert below) — the round-trip cuts are what keep the
// normal case fast; this timeout only protects against a genuine cold-start
// latency spike.
const BULK_SAVE_TRANSACTION_TIMEOUT_MS = 15_000;

// The tenant-scoped Prisma handle (the `db` passed into withTenant's callback).
type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];


/** QA (2026-12-20): scores cannot be entered for a term that has not started. */
export function isFutureTermStart(startDate: Date, now = new Date()): boolean {
  const lagosToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(now);
  return startDate.toISOString().slice(0, 10) > lagosToday;
}

@Injectable()
export class AssessmentService {
  // =========================================================================
  // POST /assessment-scores — enter/correct one component's mark, then
  // materialize the summary in the SAME tx (Q1a: score + summary never diverge).
  // =========================================================================
  async createScore(
    authCtx: AuthContext,
    input: CreateAssessmentScoreInput,
    reqCtx: RequestContext,
  ): Promise<AssessmentWithScoresDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher"]);

    return withTenant(authCtx.schoolId, async (db) => {
      // Score writes share a lock with each other and exclude an academic-
      // configuration change (a grading change, a scores reset) for the length
      // of this transaction.
      await lockAcademicConfigShared(db, authCtx.schoolId);
      const scoped = this.isTeacherScoped(await this.resolveRoleKeys(db, authCtx.userId));

      await this.assertTermStarted(db, input.termId);
      // a) component (RLS-scoped) → live weight is the strict ceiling.
      const weight = await this.requireComponentWeight(db, authCtx.schoolId, input.componentId, input.termId, { subjectId: input.subjectId, studentId: input.studentId });
      // b) strict 0..weight against the live component.
      this.assertScore(input.score, weight);
      // c) the student's enrollment for the term → classArmId + academicYearId.
      const enrollment = await this.requireEnrollment(db, authCtx.schoolId, input.studentId, input.termId);
      // c') released-card immutability (slice 6): a RELEASED card is frozen.
      await assertNoReleasedCards(db, input.termId, [input.studentId]);
      // d) teacher scope (admins/owners skip).
      if (scoped) {
        await this.assertSubjectInScope(
          db,
          authCtx.userId,
          enrollment.classArmId,
          input.subjectId,
          enrollment.academicYearId,
        );
      }

      // e) upsert the score on its unique key.
      const saved = await db.assessmentScore.upsert({
        where: {
          schoolId_studentId_subjectId_termId_componentId: {
            schoolId: authCtx.schoolId,
            studentId: input.studentId,
            subjectId: input.subjectId,
            termId: input.termId,
            componentId: input.componentId,
          },
        },
        create: {
          schoolId: authCtx.schoolId,
          studentId: input.studentId,
          subjectId: input.subjectId,
          termId: input.termId,
          componentId: input.componentId,
          score: input.score,
          enteredBy: authCtx.userId,
        },
        // A score typed directly replaces any raw "out of" mark it came from
        // (CP5a): leaving 37/60 beside a hand-edited 15 would contradict it.
        update: { score: input.score, rawScore: null, rawOutOf: null, enteredBy: authCtx.userId, enteredAt: new Date() },
        select: SCORE_SELECT,
      });

      // f) materialize the summary (same tx — a throw here rolls back the score).
      const { assessment, clearedSignOff } = await this.materializeSummary(db, authCtx.schoolId, {
        studentId: input.studentId,
        subjectId: input.subjectId,
        termId: input.termId,
        classArmId: enrollment.classArmId,
        academicYearId: enrollment.academicYearId,
      });

      // h) audit (one row; the implicit sign-off unlock rides as metadata).
      await this.writeAudit(db, authCtx, reqCtx, AUDIT.scoreCreate, "assessment_score", saved.id, {
        studentId: input.studentId,
        subjectId: input.subjectId,
        termId: input.termId,
        componentId: input.componentId,
        ...(clearedSignOff ? { clearedSignOff: true } : {}),
      });

      // i) return the materialized summary + the full component breakdown.
      return this.composeResult(db, assessment, input.studentId, input.subjectId, input.termId);
    });
  }

  // =========================================================================
  // PATCH /assessment-scores/:id — correct one score, re-materialize.
  // =========================================================================
  async updateScore(
    authCtx: AuthContext,
    id: string,
    input: UpdateAssessmentScoreInput,
    reqCtx: RequestContext,
  ): Promise<AssessmentWithScoresDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher"]);

    return withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId);
      const scoped = this.isTeacherScoped(await this.resolveRoleKeys(db, authCtx.userId));

      const existing = await db.assessmentScore.findUnique({
        where: { id },
        select: { id: true, studentId: true, subjectId: true, termId: true, componentId: true },
      });
      if (!existing) throw new NotFoundError("Assessment score not found.");

      const weight = await this.requireComponentWeight(db, authCtx.schoolId, existing.componentId, existing.termId, { subjectId: existing.subjectId, studentId: existing.studentId });
      this.assertScore(input.score, weight);
      const enrollment = await this.requireEnrollment(db, authCtx.schoolId, existing.studentId, existing.termId);
      // Released-card immutability (slice 6).
      await assertNoReleasedCards(db, existing.termId, [existing.studentId]);
      if (scoped) {
        await this.assertSubjectInScope(
          db,
          authCtx.userId,
          enrollment.classArmId,
          existing.subjectId,
          enrollment.academicYearId,
        );
      }

      const saved = await db.assessmentScore.update({
        where: { id },
        data: { score: input.score, rawScore: null, rawOutOf: null, enteredBy: authCtx.userId, enteredAt: new Date() },
        select: SCORE_SELECT,
      });

      const { assessment, clearedSignOff } = await this.materializeSummary(db, authCtx.schoolId, {
        studentId: existing.studentId,
        subjectId: existing.subjectId,
        termId: existing.termId,
        classArmId: enrollment.classArmId,
        academicYearId: enrollment.academicYearId,
      });

      await this.writeAudit(db, authCtx, reqCtx, AUDIT.scoreUpdate, "assessment_score", saved.id, {
        studentId: existing.studentId,
        subjectId: existing.subjectId,
        termId: existing.termId,
        componentId: existing.componentId,
        ...(clearedSignOff ? { clearedSignOff: true } : {}),
      });

      return this.composeResult(db, assessment, existing.studentId, existing.subjectId, existing.termId);
    });
  }

  // =========================================================================
  // GET /assessments/:id — one summary + component breakdown.
  // =========================================================================
  async getById(authCtx: AuthContext, id: string): Promise<AssessmentWithScoresDto> {
    // Sprint 3: HOD/Exam Officer read scores whole-school for review/collation
    // (isTeacherScoped exempts them below); score writes stay teacher/admin.
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher", "hod_coordinator", "exam_officer"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.assessment.findUnique({ where: { id }, select: ASSESSMENT_SELECT });
      if (!row) throw new NotFoundError("Assessment not found.");

      if (this.isTeacherScoped(await this.resolveRoleKeys(db, authCtx.userId), true)) {
        await this.assertSubjectInScope(
          db,
          authCtx.userId,
          row.classArmId,
          row.subjectId,
          row.academicYearId,
        );
      }

      return this.composeResult(db, toAssessmentDto(row), row.studentId, row.subjectId, row.termId);
    });
  }

  // =========================================================================
  // GET /assessments?termId=&classArmId=&subjectId= — gradebook column feed.
  // =========================================================================
  async getFeed(authCtx: AuthContext, query: AssessmentFeedQuery): Promise<AssessmentFeedResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher", "hod_coordinator", "exam_officer"]);

    return withTenant(authCtx.schoolId, async (db) => {
      if (this.isTeacherScoped(await this.resolveRoleKeys(db, authCtx.userId), true)) {
        const term = await db.term.findUnique({
          where: { id: query.termId },
          select: { academicYearId: true },
        });
        await this.assertSubjectInScope(
          db,
          authCtx.userId,
          query.classArmId,
          query.subjectId,
          term?.academicYearId,
        );
      }

      return this.buildColumnFeed(db, query);
    });
  }

  // =========================================================================
  // POST /assessment-scores/bulk — one gradebook column save. ATOMIC
  // all-or-nothing (Q2a): pre-validate every row, then upsert all + materialize
  // one summary per distinct student in a single tx. Unlike the Phase-1 CSV
  // import (deliberately per-row, partial-success), this is one interactive
  // edit — any failure rolls the whole batch back.
  // =========================================================================
  async bulkUpsertScores(
    authCtx: AuthContext,
    input: BulkAssessmentScoreInput,
    reqCtx: RequestContext,
  ): Promise<AssessmentFeedResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher"]);

    return withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId);
      const scoped = this.isTeacherScoped(await this.resolveRoleKeys(db, authCtx.userId));

      // b) term once → academicYearId for the scope check.
      const term = await db.term.findUnique({
        where: { id: input.termId },
        select: { academicYearId: true, startDate: true, name: true },
      });
      if (!term) {
        throw new ValidationError("Unknown term.", {
          issues: [{ path: ["termId"], code: "unknown_term", message: "Unknown term." }],
        });
      }

      if (isFutureTermStart(term.startDate)) {
        throw new ValidationError(`Scores cannot be entered yet — ${term.name} has not started.`, {
          issues: [{ path: ["termId"], code: "future_term", message: "This term has not started yet." }],
        });
      }
      // c) components: a column save spans several components (CA1/CA2/Exam) —
      // resolve every referenced one ONCE; RLS scopes the lookup to this school.
      const componentIds = [...new Set(input.rows.map((r) => r.componentId))];
      await assertComponentsInTermScheme(db, input.termId, componentIds, { subjectId: input.subjectId, studentIds: input.rows.map((r) => r.studentId) });
      const components = await db.gradingComponent.findMany({
        where: { id: { in: componentIds } },
        select: { id: true, weight: true },
      });
      const weightById = new Map(components.map((c) => [c.id, c.weight]));

      // d) strict 0..weight across ALL rows up front — collect every issue, bind
      // to the offending row. No writes attempted until all rows are valid.
      const resolved = resolveRowScores(input.rows, weightById);

      // e) enrollments for ALL students in one query → classArmId + academicYearId.
      const studentIds = [...new Set(input.rows.map((r) => r.studentId))];
      const enrollByStudent = await this.loadEnrollmentsForTerm(db, input.termId, studentIds);

      const enrollIssues: Array<{ path: (string | number)[]; code: string; message: string }> = [];
      input.rows.forEach((r, i) => {
        if (!enrollByStudent.has(r.studentId)) {
          enrollIssues.push({
            path: ["rows", i, "studentId"],
            code: "not_enrolled",
            message: "Student is not enrolled this term.",
          });
        }
      });
      if (enrollIssues.length > 0) {
        throw new ValidationError("One or more students are not enrolled this term.", {
          issues: enrollIssues,
        });
      }

      // e') bulk teacher-scope pre-check (Q3b): one getTeacherScope call total.
      if (scoped) {
        const scope = await this.loadTeacherScope(db, authCtx.userId, term.academicYearId);
        const scopeIssues: Array<{ path: (string | number)[]; code: string; message: string }> = [];
        input.rows.forEach((r, i) => {
          const arm = enrollByStudent.get(r.studentId)!.classArmId;
          const subjects = scope.subjectsByArm.get(arm) ?? [];
          if (!subjects.some((s) => s.id === input.subjectId)) {
            scopeIssues.push({
              path: ["rows", i],
              code: "out_of_scope",
              message: "This class or subject is not in your assigned scope.",
            });
          }
        });
        if (scopeIssues.length > 0) {
          throw new NotFoundError("This class or subject is not in your assigned scope.", {
            issues: scopeIssues,
          });
        }
      }

      // e'') released-card immutability (slice 6): no student in the batch may
      // have a RELEASED card for the term.
      await assertNoReleasedCards(db, input.termId, studentIds);

      // f) all validation passed — atomic write of every row, ONE round-trip
      // regardless of row count (2026-08-04 perf fix — see
      // BULK_SAVE_TRANSACTION_TIMEOUT_MS above for the incident this closes).
      // Was a per-row upsert() loop (N round-trips); collapsed into a single
      // multi-row INSERT ... ON CONFLICT DO UPDATE. Every interpolated value
      // is a Prisma.sql tagged-template parameter (never string-concatenated
      // into the SQL text), so this carries the same injection safety as an
      // ordinary Prisma call — see the raw-SQL correctness/safety tests in
      // assessment.service.spec.ts.
      const now = new Date();
      const scoreRows = input.rows.map(
        (r, i) =>
          Prisma.sql`(${crypto.randomUUID()}, ${authCtx.schoolId}, ${r.studentId}, ${input.subjectId}, ${input.termId}, ${r.componentId}, ${resolved[i]!.score}, ${resolved[i]!.raw?.mark ?? null}::int, ${resolved[i]!.raw?.outOf ?? null}::int, ${authCtx.userId}, ${now}, ${now})`,
      );
      // raw_score / raw_out_of are written on EVERY row, NULL for a score
      // typed in weight units, so re-entering a column directly clears the
      // "out of" record it replaced (CP5a).
      await db.$executeRaw`
        INSERT INTO assessment_scores
          (id, school_id, student_id, subject_id, term_id, component_id, score, raw_score, raw_out_of, entered_by, entered_at, updated_at)
        VALUES ${Prisma.join(scoreRows)}
        ON CONFLICT (school_id, student_id, subject_id, term_id, component_id)
        DO UPDATE SET
          score = EXCLUDED.score,
          raw_score = EXCLUDED.raw_score,
          raw_out_of = EXCLUDED.raw_out_of,
          entered_by = EXCLUDED.entered_by,
          entered_at = EXCLUDED.entered_at,
          updated_at = EXCLUDED.updated_at
      `;

      // materialize ONE summary per distinct student (not per row) — batched,
      // not looped: materializeSummary (used by the single-score endpoints)
      // re-fetches grade boundaries and does a per-student existing-signoff
      // lookup on EVERY call, which is a real N+1 across a whole class when
      // called in a loop. materializeSummaryBatch hoists the parts that are
      // identical (boundaries) or batchable (current scores, prior sign-off
      // state) across every student in the batch out of the loop, and only
      // loops for the one thing that's genuinely per-student: the
      // assessment.upsert() write itself.
      const { clearedSignOffCount } = await this.materializeSummaryBatch(
        db,
        authCtx.schoolId,
        input.subjectId,
        input.termId,
        studentIds,
        enrollByStudent,
      );

      // g) single audit row (Phase-1 bulk convention).
      const classArmIds = [...new Set([...enrollByStudent.values()].map((e) => e.classArmId))];
      await this.writeAudit(db, authCtx, reqCtx, AUDIT.scoreCreate, "assessment_score", input.termId, {
        bulk: true,
        termId: input.termId,
        subjectId: input.subjectId,
        classArmId: classArmIds[0] ?? null,
        count: input.rows.length,
        clearedSignOffCount,
      });

      // h) return the refreshed column feed (one arm — a column is one arm).
      return this.buildColumnFeed(db, {
        termId: input.termId,
        classArmId: classArmIds[0]!,
        subjectId: input.subjectId,
      });
    }, { timeoutMs: BULK_SAVE_TRANSACTION_TIMEOUT_MS });
  }

  // =========================================================================
  // POST /assessment-scores/preview — Phase 8c / CP5a (D60). What a bulk
  // save of these rows WOULD store, raw marks scaled on the server, without
  // writing anything. Same role gate and the same per-row validation as the
  // save, so a preview that succeeds is a save that will.
  // =========================================================================
  async previewScores(authCtx: AuthContext, input: PreviewAssessmentScoreInput): Promise<ScorePreviewResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const componentIds = [...new Set(input.rows.map((r) => r.componentId))];
      const components = await db.gradingComponent.findMany({
        where: { id: { in: componentIds } },
        select: { id: true, weight: true },
      });
      return { rows: resolveRowScores(input.rows, new Map(components.map((c) => [c.id, c.weight]))) };
    });
  }

  // =========================================================================
  // POST /assessments/:id/sign-off — subject teacher signs off one
  // (student × subject). Requires the column fully scored.
  // =========================================================================
  async signOff(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<AssessmentDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher"]);

    return withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId); // results work and academic changes never interleave
      const scoped = this.isTeacherScoped(await this.resolveRoleKeys(db, authCtx.userId));

      const row = await db.assessment.findUnique({
        where: { id },
        select: {
          id: true,
          studentId: true,
          subjectId: true,
          termId: true,
          classArmId: true,
          academicYearId: true,
        },
      });
      if (!row) throw new NotFoundError("Assessment not found.");

      if (scoped) {
        await this.assertSubjectInScope(db, authCtx.userId, row.classArmId, row.subjectId, row.academicYearId);
      }

      // Released-card immutability (slice 6) — can't re-sign a released card.
      await assertNoReleasedCards(db, row.termId, [row.studentId]);
      await this.assertColumnFullyScored(db, row.studentId, row.subjectId, row.termId);

      const updated = await db.assessment.update({
        where: { id },
        data: { subjectSignedOffAt: new Date(), subjectSignedOffBy: authCtx.userId },
        select: ASSESSMENT_SELECT,
      });

      await this.writeAudit(db, authCtx, reqCtx, AUDIT.signOff, "assessment", id, {
        studentId: row.studentId,
        subjectId: row.subjectId,
        termId: row.termId,
      });

      // SUBJECT_REVIEWED eager cascade (slice 6): if the arm is now fully signed
      // off, advance its DRAFT cards. Same tx; no own audit (rides on sign-off).
      await cascadeSubjectReviewedIfComplete(db, row.termId, row.classArmId);

      return toAssessmentDto(updated);
    });
  }

  // =========================================================================
  // POST /assessments/sign-off/bulk — sign off a whole column at once.
  // =========================================================================
  async signOffColumn(
    authCtx: AuthContext,
    input: SignOffBulkInput,
    reqCtx: RequestContext,
  ): Promise<AssessmentDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher"]);

    return withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId); // results work and academic changes never interleave
      const scoped = this.isTeacherScoped(await this.resolveRoleKeys(db, authCtx.userId));

      if (scoped) {
        const term = await db.term.findUnique({
          where: { id: input.termId },
          select: { academicYearId: true },
        });
        await this.assertSubjectInScope(
          db,
          authCtx.userId,
          input.classArmId,
          input.subjectId,
          term?.academicYearId,
        );
      }

      const enrollments = await db.enrollment.findMany({
        where: { termId: input.termId, classArmId: input.classArmId },
        select: { studentId: true },
      });
      const studentIds = enrollments.map((e) => e.studentId);

      // Released-card immutability (slice 6).
      await assertNoReleasedCards(db, input.termId, studentIds);

      // Every enrolled student's column must be fully scored before sign-off.
      const [armLevelId] = await classLevelsOf(db, input.termId, { classArmId: input.classArmId });
      const componentIds = await termColumnIds(db, input.termId, { classLevelId: armLevelId ?? null, subjectId: input.subjectId });
      const scores = await db.assessmentScore.findMany({
        where: { termId: input.termId, subjectId: input.subjectId, studentId: { in: studentIds } },
        select: { studentId: true, componentId: true },
      });
      const scoredByStudent = new Map<string, Set<string>>();
      for (const s of scores) {
        const set = scoredByStudent.get(s.studentId) ?? new Set<string>();
        set.add(s.componentId);
        scoredByStudent.set(s.studentId, set);
      }

      const issues: Array<{ path: (string | number)[]; code: string; message: string }> = [];
      for (const studentId of studentIds) {
        const scored = scoredByStudent.get(studentId) ?? new Set<string>();
        for (const componentId of componentIds) {
          if (!scored.has(componentId)) {
            issues.push({
              path: ["students", studentId, "componentId"],
              code: "missing_component",
              message: "All components must be scored before sign-off.",
            });
          }
        }
      }
      if (issues.length > 0) {
        throw new ValidationError("All students must be fully scored before sign-off.", { issues });
      }

      const now = new Date();
      await db.assessment.updateMany({
        where: { termId: input.termId, classArmId: input.classArmId, subjectId: input.subjectId },
        data: { subjectSignedOffAt: now, subjectSignedOffBy: authCtx.userId },
      });

      const updated = await db.assessment.findMany({
        where: { termId: input.termId, classArmId: input.classArmId, subjectId: input.subjectId },
        select: ASSESSMENT_SELECT,
      });

      await this.writeAudit(db, authCtx, reqCtx, AUDIT.signOff, "assessment", input.classArmId, {
        bulk: true,
        termId: input.termId,
        classArmId: input.classArmId,
        subjectId: input.subjectId,
        count: updated.length,
      });

      // SUBJECT_REVIEWED eager cascade (slice 6).
      await cascadeSubjectReviewedIfComplete(db, input.termId, input.classArmId);

      return updated.map(toAssessmentDto);
    });
  }

  // =========================================================================
  // Internals
  // =========================================================================

  // Build the (arm × subject × term) gradebook column: one row per enrolled
  // student with their summary + per-component scores. Shared by GET /assessments
  // and the bulk score save's response. No N+1: one enrollment query + one
  // assessment query + one score query.
  private async buildColumnFeed(
    db: TenantDb,
    query: { termId: string; classArmId: string; subjectId: string },
  ): Promise<AssessmentFeedResponse> {
    const enrollments = await db.enrollment.findMany({
      where: { termId: query.termId, classArmId: query.classArmId },
      select: { student: { select: FEED_STUDENT_SELECT } },
    });
    const studentIds = enrollments.map((e) => e.student.id);

    const [assessments, scores] = await Promise.all([
      db.assessment.findMany({
        where: { termId: query.termId, subjectId: query.subjectId, studentId: { in: studentIds } },
        select: ASSESSMENT_SELECT,
      }),
      db.assessmentScore.findMany({
        where: { termId: query.termId, subjectId: query.subjectId, studentId: { in: studentIds } },
        select: SCORE_SELECT,
      }),
    ]);

    const assessmentByStudent = new Map(assessments.map((a) => [a.studentId, a]));
    const scoresByStudent = new Map<string, typeof scores>();
    for (const s of scores) {
      const list = scoresByStudent.get(s.studentId) ?? [];
      list.push(s);
      scoresByStudent.set(s.studentId, list);
    }

    const rows = enrollments
      .map((e) => e.student)
      .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName))
      .map((student) => {
        const a = assessmentByStudent.get(student.id);
        return {
          student: {
            id: student.id,
            admissionNumber: student.admissionNumber,
            firstName: student.firstName,
            middleName: student.middleName,
            lastName: student.lastName,
          },
          assessment: a ? toAssessmentDto(a) : null,
          scores: (scoresByStudent.get(student.id) ?? []).map(toScoreDto),
        };
      });

    // #628: show the exact scale these letter grades come from during score
    // entry — resolved for this term/class/subject, the same set the report
    // card prints, so gradebook and report notation cannot drift apart.
    // A school with no grading scheme yet still gets its feed; the scale is
    // simply absent rather than invented.
    let gradingScale: AssessmentFeedResponse["gradingScale"];
    try {
      const bounds = await createBoundaryResolver(db).forArm(query.termId, query.classArmId, query.subjectId);
      gradingScale = bounds.rows.map(({ letter, minScore, maxScore, remark }) => ({ letter, minScore, maxScore, remark }));
    } catch {
      gradingScale = undefined;
    }
    return { data: rows, gradingScale };
  }

  private async resolveRoleKeys(db: TenantDb, userId: string): Promise<string[]> {
    const grants = await db.userRole.findMany({
      where: { userId },
      select: { role: { select: { key: true } } },
    });
    return grants.map((g) => g.role.key);
  }

  // A teacher who is NOT also an owner/admin is scope-restricted; owners/admins
  // are unscoped overrides (Phase 1 roster precedent — enteredBy captures the
  // override in audit). Sprint 3: the HOD/Level Coordinator and Exam Officer
  // appointments review/collate results whole-school (no department scoping is
  // modelled yet — documented limitation, guide/journal slice), so holding
  // either lifts the teacher scope on READS only. Their bundles carry no
  // score-write/sign-off permission, so a Teacher+HOD/Exam writing or signing
  // off stays held to their own subjects: the duty must not widen the write.
  private isTeacherScoped(roleKeys: string[], wholeSchoolDutyRead = false): boolean {
    return isAssessmentTeacherScoped(roleKeys, wholeSchoolDutyRead);
  }

  // Thin seams the bulk path uses ONCE each — extracted so the N+1-prevention
  // test can spy and assert exactly one call regardless of batch size.
  private async loadTeacherScope(db: TenantDb, userId: string, academicYearId?: string) {
    return getTeacherScope(db, userId, academicYearId);
  }

  private async loadEnrollmentsForTerm(
    db: TenantDb,
    termId: string,
    studentIds: string[],
  ): Promise<Map<string, { classArmId: string; academicYearId: string }>> {
    const enrollments = await db.enrollment.findMany({
      where: { termId, studentId: { in: studentIds } },
      select: { studentId: true, classArmId: true, academicYearId: true },
    });
    return new Map(
      enrollments.map((e) => [e.studentId, { classArmId: e.classArmId, academicYearId: e.academicYearId }]),
    );
  }

  // Sign-off gate: every component in the school's scheme must have a score for
  // this (student, subject, term). Missing components → ValidationError listing
  // each gap.
  private async assertColumnFullyScored(
    db: TenantDb,
    studentId: string,
    subjectId: string,
    termId: string,
  ): Promise<void> {
    const [levelId] = await classLevelsOf(db, termId, { studentIds: [studentId] });
    const componentIds = await termColumnIds(db, termId, { classLevelId: levelId ?? null, subjectId });
    const scored = new Set(
      (
        await db.assessmentScore.findMany({
          where: { studentId, subjectId, termId },
          select: { componentId: true },
        })
      ).map((s) => s.componentId),
    );
    const missing = componentIds.filter((id) => !scored.has(id));
    if (missing.length > 0) {
      throw new ValidationError("All components must be scored before sign-off.", {
        issues: missing.map((componentId) => ({
          path: ["rows", componentId],
          code: "missing_component",
          message: "All components must be scored before sign-off.",
        })),
      });
    }
  }

  private async assertTermStarted(db: TenantDb, termId: string): Promise<void> {
    const term = await db.term.findUnique({ where: { id: termId }, select: { startDate: true, name: true } });
    if (term && isFutureTermStart(term.startDate)) {
      throw new ValidationError(`Scores cannot be entered yet — ${term.name} has not started.`, {
        issues: [{ path: ["termId"], code: "future_term", message: "This term has not started yet." }],
      });
    }
  }

  private async requireComponentWeight(
    db: TenantDb,
    schoolId: string,
    componentId: string,
    termId: string,
    scope?: { subjectId: string; studentId: string },
  ): Promise<number> {
    await assertComponentsInTermScheme(db, termId, [componentId], scope ? { subjectId: scope.subjectId, studentIds: [scope.studentId] } : undefined);
    const component = await db.gradingComponent.findUnique({
      where: { id: componentId },
      select: { schoolId: true, weight: true },
    });
    // RLS already scopes the lookup to this school (a cross-tenant id returns
    // null); the schoolId assert is the documented belt-and-braces second line.
    if (!component || component.schoolId !== schoolId) {
      throw new ValidationError("Unknown grading component.", {
        issues: [{ path: "componentId", code: "unknown_component", message: "Unknown grading component." }],
      });
    }
    return component.weight;
  }

  private assertScore(score: number, weight: number): void {
    const error = findScoreError(score, weight);
    if (error) {
      throw new ValidationError(error, {
        issues: [{ path: "score", code: "score_range", message: error }],
      });
    }
  }

  private async requireEnrollment(
    db: TenantDb,
    schoolId: string,
    studentId: string,
    termId: string,
  ): Promise<{ classArmId: string; academicYearId: string }> {
    const enrollment = await db.enrollment.findUnique({
      where: { schoolId_studentId_termId: { schoolId, studentId, termId } },
      select: { classArmId: true, academicYearId: true },
    });
    if (!enrollment) {
      throw new ValidationError("Student is not enrolled this term.", {
        issues: [{ path: "studentId", code: "not_enrolled", message: "Student is not enrolled this term." }],
      });
    }
    return enrollment;
  }

  // Teacher-scope authorization: the subject must be one the teacher teaches in
  // the arm where the student is enrolled this term. Out-of-scope → 404 (the
  // resource appears not to exist; matches the teacher-roster 404 posture).
  private async assertSubjectInScope(
    db: TenantDb,
    teacherId: string,
    classArmId: string,
    subjectId: string,
    academicYearId?: string,
  ): Promise<void> {
    const scope = await getTeacherScope(db, teacherId, academicYearId);
    const subjects = scope.subjectsByArm.get(classArmId) ?? [];
    if (!subjects.some((s) => s.id === subjectId)) {
      throw new NotFoundError("This class or subject is not in your assigned scope.");
    }
  }

  // Materialize the denormalized summary from the raw scores. Runs inside the
  // caller's tx, so a throw here rolls the whole score write back. Returns
  // whether an existing sign-off was cleared (the implicit unlock).
  private async materializeSummary(
    db: TenantDb,
    schoolId: string,
    params: {
      studentId: string;
      subjectId: string;
      termId: string;
      classArmId: string;
      academicYearId: string;
    },
  ): Promise<{ assessment: AssessmentDto; clearedSignOff: boolean }> {
    const { studentId, subjectId, termId, classArmId, academicYearId } = params;

    const scores = await db.assessmentScore.findMany({
      where: { studentId, subjectId, termId },
      select: { score: true },
    });
    const bounds = await createBoundaryResolver(db).forArm(termId, classArmId, subjectId);
    const { totalScore, letterGrade, remark } = computeSummaryFields(scores, bounds.rows);

    const existing = await db.assessment.findUnique({
      where: { schoolId_studentId_subjectId_termId: { schoolId, studentId, subjectId, termId } },
      select: { subjectSignedOffAt: true },
    });
    const clearedSignOff = Boolean(existing?.subjectSignedOffAt);

    const stamp = await createCellResolver(db).revisionForArm(termId, classArmId, subjectId);
    const assessment = await this.upsertAssessment(db, {
      schoolId,
      studentId,
      subjectId,
      termId,
      classArmId,
      academicYearId,
      totalScore,
      letterGrade,
      remark,
      gradingRevisionId: stamp.revisionId,
      boundarySetId: bounds.setId,
    });

    return { assessment: toAssessmentDto(assessment), clearedSignOff };
  }

  // Bulk materialization (2026-08-04 perf fix — see BULK_SAVE_TRANSACTION_
  // TIMEOUT_MS above for the incident this closes). Same end result as
  // calling materializeSummary once per student, but hoists the two reads
  // that materializeSummary redundantly repeats on EVERY call — grade
  // boundaries (identical for every student; re-fetching per student is a
  // straight N+1) and the current score set / prior sign-off state (both
  // batchable across students in one `studentId: { in }` query each) — out
  // of the loop. The only genuinely per-student work left is the
  // assessment.upsert() write itself, whose create/update data differs per
  // student. Returns only what the bulk caller needs (a count, for the audit
  // row) — the full AssessmentDto per student isn't needed here because
  // bulkUpsertScores's response comes from buildColumnFeed's fresh read
  // afterward, not from this method's return value.
  private async materializeSummaryBatch(
    db: TenantDb,
    schoolId: string,
    subjectId: string,
    termId: string,
    studentIds: string[],
    enrollByStudent: Map<string, { classArmId: string; academicYearId: string }>,
  ): Promise<{ clearedSignOffCount: number }> {
    const boundaryResolver = createBoundaryResolver(db);
    const [allScores, existingAssessments] = await Promise.all([
      db.assessmentScore.findMany({
        where: { subjectId, termId, studentId: { in: studentIds } },
        select: { studentId: true, score: true },
      }),
      db.assessment.findMany({
        where: { schoolId, subjectId, termId, studentId: { in: studentIds } },
        select: { studentId: true, subjectSignedOffAt: true },
      }),
    ]);

    const scoresByStudent = new Map<string, { score: number }[]>();
    for (const s of allScores) {
      const list = scoresByStudent.get(s.studentId) ?? [];
      list.push({ score: s.score });
      scoresByStudent.set(s.studentId, list);
    }
    const wasSignedOffByStudent = new Map(
      existingAssessments.map((a) => [a.studentId, Boolean(a.subjectSignedOffAt)]),
    );

    const resolver = createCellResolver(db);
    let clearedSignOffCount = 0;
    for (const studentId of studentIds) {
      const { classArmId, academicYearId } = enrollByStudent.get(studentId)!;
      // Letter grades follow the boundary set of this student's own cell (class level, subject).
      const bounds = await boundaryResolver.forArm(termId, classArmId, subjectId);
      const { totalScore, letterGrade, remark } = computeSummaryFields(
        scoresByStudent.get(studentId) ?? [],
        bounds.rows,
      );
      if (wasSignedOffByStudent.get(studentId)) clearedSignOffCount += 1;

      await this.upsertAssessment(db, {
        schoolId,
        studentId,
        subjectId,
        termId,
        classArmId,
        academicYearId,
        totalScore,
        letterGrade,
        remark,
        gradingRevisionId: (await resolver.revisionForArm(termId, classArmId, subjectId)).revisionId,
        boundarySetId: bounds.setId,
      });
    }

    return { clearedSignOffCount };
  }

  // The one write materializeSummary and materializeSummaryBatch share —
  // extracted so the create/update shape (including the implicit sign-off
  // unlock, Q6) can never drift between the single-score and bulk paths.
  private async upsertAssessment(
    db: TenantDb,
    params: {
      schoolId: string;
      studentId: string;
      subjectId: string;
      termId: string;
      classArmId: string;
      academicYearId: string;
      totalScore: number;
      letterGrade: string | null;
      remark: string | null;
      gradingRevisionId: string | null;
      boundarySetId: string | null;
    },
  ): Promise<AssessmentRow> {
    const { schoolId, studentId, subjectId, termId, classArmId, academicYearId, totalScore, letterGrade, remark, gradingRevisionId, boundarySetId } =
      params;
    return db.assessment.upsert({
      where: { schoolId_studentId_subjectId_termId: { schoolId, studentId, subjectId, termId } },
      create: {
        schoolId,
        studentId,
        subjectId,
        termId,
        academicYearId,
        classArmId,
        totalScore,
        letterGrade,
        remark,
        gradingRevisionId,
        boundarySetId,
        computedAt: new Date(),
      },
      update: {
        totalScore,
        letterGrade,
        remark,
        gradingRevisionId,
        boundarySetId,
        classArmId,
        academicYearId,
        computedAt: new Date(),
        // The implicit unlock (Q6): any score change clears a prior sign-off.
        // Positions are deliberately untouched — slice 4 owns them.
        subjectSignedOffAt: null,
        subjectSignedOffBy: null,
      },
      select: ASSESSMENT_SELECT,
    });
  }

  // Compose the (summary + component breakdown) response from the current rows.
  private async composeResult(
    db: TenantDb,
    assessment: AssessmentDto,
    studentId: string,
    subjectId: string,
    termId: string,
  ): Promise<AssessmentWithScoresDto> {
    const scores = await db.assessmentScore.findMany({
      where: { studentId, subjectId, termId },
      select: SCORE_SELECT,
      orderBy: { enteredAt: "asc" },
    });
    return { assessment, scores: scores.map(toScoreDto) };
  }

  private async writeAudit(
    db: TenantDb,
    authCtx: AuthContext,
    reqCtx: RequestContext,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Prisma.InputJsonValue,
  ): Promise<void> {
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action,
        entityType,
        entityId,
        ipAddress: reqCtx.ipAddress,
        metadata,
      },
    });
  }
}

// -------------------------------------------------------------------------
// Selects + mappers
// -------------------------------------------------------------------------

const SCORE_SELECT = {
  id: true,
  studentId: true,
  subjectId: true,
  termId: true,
  componentId: true,
  score: true,
  rawScore: true,
  rawOutOf: true,
  enteredBy: true,
  enteredAt: true,
  updatedAt: true,
} satisfies Prisma.AssessmentScoreSelect;

const ASSESSMENT_SELECT = {
  id: true,
  studentId: true,
  subjectId: true,
  termId: true,
  academicYearId: true,
  classArmId: true,
  totalScore: true,
  letterGrade: true,
  remark: true,
  subjectPosition: true,
  classPosition: true,
  subjectComment: true,
  subjectSignedOffAt: true,
  subjectSignedOffBy: true,
  computedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.AssessmentSelect;

const FEED_STUDENT_SELECT = {
  id: true,
  admissionNumber: true,
  firstName: true,
  middleName: true,
  lastName: true,
} satisfies Prisma.StudentSelect;

type ScoreRow = Prisma.AssessmentScoreGetPayload<{ select: typeof SCORE_SELECT }>;
type AssessmentRow = Prisma.AssessmentGetPayload<{ select: typeof ASSESSMENT_SELECT }>;

// Pure: total + letter grade + remark from a set of component scores and the
// school's grade-boundary bands. Shared by materializeSummary (single-score
// path) and materializeSummaryBatch (bulk path) so the grading math can never
// diverge between them — see the "single vs batch produce identical output"
// spec in assessment.service.spec.ts.
function computeSummaryFields(
  scores: { score: number }[],
  boundaries: { letter: string; minScore: number; maxScore: number; remark: string | null }[],
): { totalScore: number; letterGrade: string | null; remark: string | null } {
  const totalScore = sumComponentScores(scores.map((s) => s.score));
  const letterGrade = resolveLetterGrade(totalScore, boundaries);
  const remark = letterGrade ? boundaries.find((b) => b.letter === letterGrade)?.remark ?? null : null;
  return { totalScore, letterGrade, remark };
}

function toScoreDto(row: ScoreRow): AssessmentScoreDto {
  return {
    id: row.id,
    studentId: row.studentId,
    subjectId: row.subjectId,
    termId: row.termId,
    componentId: row.componentId,
    score: row.score,
    rawScore: row.rawScore,
    rawOutOf: row.rawOutOf,
    enteredBy: row.enteredBy,
    enteredAt: row.enteredAt,
    updatedAt: row.updatedAt,
  };
}

function toAssessmentDto(row: AssessmentRow): AssessmentDto {
  return {
    id: row.id,
    studentId: row.studentId,
    subjectId: row.subjectId,
    termId: row.termId,
    academicYearId: row.academicYearId,
    classArmId: row.classArmId,
    totalScore: row.totalScore,
    letterGrade: row.letterGrade,
    remark: row.remark,
    subjectPosition: row.subjectPosition,
    classPosition: row.classPosition,
    subjectComment: row.subjectComment,
    subjectSignedOffAt: row.subjectSignedOffAt,
    subjectSignedOffBy: row.subjectSignedOffBy,
    computedAt: row.computedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Phase 8c / CP5a (phase-8.md §22.1, D60) — every row of a bulk save or a
// preview, resolved to the score that would be stored. A row carries EITHER a
// score already in weight units (checked against the weight, as always) OR a
// raw mark out of some total, which is scaled HERE, on the server, half up.
// Every problem in the batch is collected and bound to its row before
// anything is written, the bulk convention.
function resolveRowScores(
  rows: BulkAssessmentScoreInput["rows"],
  weightById: ReadonlyMap<string, number>,
): ScorePreviewRowDto[] {
  const issues: Array<{ path: (string | number)[]; code: string; message: string }> = [];
  const out: ScorePreviewRowDto[] = [];
  rows.forEach((r, i) => {
    const weight = weightById.get(r.componentId);
    if (weight === undefined) {
      issues.push({ path: ["rows", i, "componentId"], code: "unknown_component", message: "Unknown grading component." });
      return;
    }
    if (r.raw) {
      const error = findRawMarkError(r.raw.mark, r.raw.outOf);
      if (error) {
        issues.push({ path: ["rows", i, "raw"], code: "raw_mark_range", message: error });
        return;
      }
      out.push({
        studentId: r.studentId,
        componentId: r.componentId,
        score: scaleRawMark(r.raw.mark, r.raw.outOf, weight),
        raw: { mark: r.raw.mark, outOf: r.raw.outOf },
      });
      return;
    }
    const score = r.score as number; // the schema guarantees exactly one of score/raw
    const error = findScoreError(score, weight);
    if (error) {
      issues.push({ path: ["rows", i, "score"], code: "score_range", message: error });
      return;
    }
    out.push({ studentId: r.studentId, componentId: r.componentId, score, raw: null });
  });
  if (issues.length > 0) {
    throw new ValidationError("One or more scores are invalid.", { issues });
  }
  return out;
}
