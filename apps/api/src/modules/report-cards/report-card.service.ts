import type { StorageObjectKey } from "../../common/storage/storage.types";
import { currentPdfKey } from "./report-card-pdf-key";
import { InjectQueue } from "@nestjs/bullmq";
import { Injectable } from "@nestjs/common";
import type { Queue } from "bullmq";

import { Prisma, withTenant } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  cumulativeAverage,
  cumulativeSubjects,
  rankSparse,
  planFeatureAvailableForSchool,
  readCumulativeSubjects,
  readReportProfile,
  withDerivedReportLevel,
  readReportCardDesign,
  type CumulativeSubject,
  type PlanEnforcement,
  type BuildReportCardsInput,
  type BuildReportCardsResultDto,
  type RenderArmInput,
  type RenderArmResultDto,
  type ReportCardBoardQuery,
  type ReportCardBoardResponse,
  type ReportCardDetailDto,
  type ReportCardDto,
  type ReportCardPdfUrlDto,
  type ReportCardRenderData,
  type ReportCardStudentDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { currentPlanEnforcement } from "../../common/plans/plan-limits";
import { REPORT_CARDS_JOB_RENDER, REPORT_CARDS_QUEUE } from "../../common/queue";
import { StorageService } from "../../common/storage";
import { AggregationService } from "../assessment/aggregation.service";
import { wakeRenderWorker } from "./render/wake-render-worker";
import { isFinalTerm } from "./workflow/final-term";
import { cascadeSubjectReviewedIfComplete } from "./workflow/subject-reviewed-cascade";
import { hiddenSubjectIds } from "../subject-hides/hidden-subjects";
import { boundariesOfSet, columnsOfRevision, loadResolutionContext, lockAcademicConfigShared, resolveCellIn, termBoundaries, termColumns } from "../grading/grading-resolution";
import { loadBoundaryContext, resolveBoundaryCellIn } from "../grading/boundary-resolution";

interface CumulativeSnapshot {
  average: number;
  terms: number;
  position: number | null;
  subjects: CumulativeSubject[];
}

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

const AUDIT_BUILD = "report-card.build";
const AUDIT_RENDER_BATCH = "report-card.render-batch";
const PDF_URL_TTL_SECONDS = 3600; // 1 hour (Q6) — re-issued per download click

// Phase 2 / Slice 5 cp1 — report-card BUILD + read surface (no PDF; cp2 renders).
// Build runs the slice-4 full aggregation IN-TX, then snapshots the term rollup
// onto one DRAFT ReportCard per enrolled student (so the PDF reads a frozen
// rollup, not a live recompute).
@Injectable()
export class ReportCardService {
  constructor(
    private readonly aggregation: AggregationService,
    private readonly storage: StorageService,
    @InjectQueue(REPORT_CARDS_QUEUE) private readonly renderQueue: Queue,
  ) {}

  // POST /report-cards/arm/build — owner/admin only.
  async build(
    authCtx: AuthContext,
    input: BuildReportCardsInput,
    reqCtx: RequestContext,
  ): Promise<BuildReportCardsResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId); // results work and academic changes never interleave
      const term = await db.term.findUnique({ where: { id: input.termId }, select: { id: true } });
      if (!term) throw new NotFoundError("Term not found.");
      const arm = await db.classArm.findUnique({ where: { id: input.classArmId }, select: { id: true } });
      if (!arm) throw new NotFoundError("Class arm not found.");

      const enrollments = await db.enrollment.findMany({
        where: { termId: input.termId, classArmId: input.classArmId, status: "ENROLLED" },
        select: { studentId: true, academicYearId: true },
      });
      const studentIds = enrollments.map((e) => e.studentId);

      // 0. Slice 6 guard: rebuild only while the arm is fully DRAFT (or has no
      //    cards yet). A non-DRAFT card means the workflow has started —
      //    rebuilding would re-snapshot the frozen rollup AND mix statuses
      //    (new students would arrive DRAFT alongside advanced cards). Reopen →
      //    DRAFT first. (This is stricter than the RELEASED-only edit gate; the
      //    invariant "all cards in an arm share a status" is worth protecting.)
      const nonDraft = await db.reportCard.count({
        where: {
          termId: input.termId,
          status: { not: "DRAFT" },
          // The unique key is student+term, not arm. A transferred student's
          // frozen card in another arm must not be overwritten by this upsert.
          OR: [{ classArmId: input.classArmId }, { studentId: { in: studentIds } }],
        },
      });
      if (nonDraft > 0) {
        throw new ConflictError(
          "ARM_NOT_DRAFT",
          "A report card for this class or an enrolled student is past DRAFT. Ask the school owner to reopen its class before rebuilding.",
        );
      }

      // 1. Fresh positions FIRST, atomically in this tx (Q1b). The full pass sets
      //    subjectPosition + classPosition on every Assessment row in the arm.
      await this.aggregation.aggregateArmInTx(db, input.termId, input.classArmId);

      // The configuration this card is built under, stamped on it so a later
      // change to the scheme or the grade bands never silently rewrites it.
      // Resolved for this class level: a level with its own scheme or grading system is stamped with it.
      const armLevel = await db.classArm.findUnique({ where: { id: input.classArmId }, select: { classLevelId: true } });
      const revisionStamp = resolveCellIn(await loadResolutionContext(db), { termId: input.termId, classLevelId: armLevel?.classLevelId ?? null });
      const boundaryStamp = resolveBoundaryCellIn(await loadBoundaryContext(db), { termId: input.termId, classLevelId: armLevel?.classLevelId ?? null });

      // 3. Each student's Assessment rows → the rollup snapshot.
      //    A subject hidden from this arm's results counts in no total.
      const hidden = await hiddenSubjectIds(db, input.termId, input.classArmId);
      const assessments = await db.assessment.findMany({
        where: { termId: input.termId, classArmId: input.classArmId, studentId: { in: studentIds } },
        select: { studentId: true, subjectId: true, totalScore: true, classPosition: true },
      });
      const byStudent = new Map<string, { totals: number[]; classPosition: number | null }>();
      for (const a of assessments) {
        if (hidden.has(a.subjectId)) continue;
        const entry = byStudent.get(a.studentId) ?? { totals: [], classPosition: null };
        entry.totals.push(a.totalScore);
        // classPosition is denormalized identically across a student's subject
        // rows after the full pass — take it from any of them.
        if (a.classPosition !== null) entry.classPosition = a.classPosition;
        byStudent.set(a.studentId, entry);
      }

      // 3b. Attendance snapshot (Phase 8c / CP6a, phase-8.md §20.2), frozen
      //     with the rest of the rollup. The SAME rule as GET
      //     /attendance/summary (Phase 2 Q7 policy i): PRESENT + LATE attended,
      //     ABSENT + EXCUSED not — a report card must never disagree with the
      //     attendance screen. A student's own days are counted by (student,
      //     term), not by arm, so a mid-term move keeps their whole term; "days
      //     opened" is the card's arm's distinct marked dates.
      const studentDays = await db.attendanceRecord.groupBy({
        by: ["studentId", "status"],
        where: { termId: input.termId, studentId: { in: studentIds } },
        _count: { _all: true },
      });
      const attendanceByStudent = new Map<string, { present: number; absent: number }>();
      for (const row of studentDays) {
        const entry = attendanceByStudent.get(row.studentId) ?? { present: 0, absent: 0 };
        if (row.status === "PRESENT" || row.status === "LATE") entry.present += row._count._all;
        else entry.absent += row._count._all;
        attendanceByStudent.set(row.studentId, entry);
      }
      const armDays = await db.attendanceRecord.findMany({
        where: { termId: input.termId, classArmId: input.classArmId },
        distinct: ["date"],
        select: { date: true },
      });
      const daysOpened = armDays.length;

      // 3c. Cumulative results (Phase 8c / CP5a, phase-8.md §22.1, D61) —
      //     the FINAL term only, snapshotted with the rest of the rollup. Every
      //     other term stores NULL, so a term that stops being final (a school
      //     adds a later one) loses its cumulative block on the next rebuild.
      const cumulativeByStudent = (await isFinalTerm(db, input.termId))
        ? await this.computeCumulative(db, input.termId, enrollments, byStudent, hidden)
        : new Map<string, CumulativeSnapshot>();

      let cardCount = 0;
      for (const enrollment of enrollments) {
        const rollup = byStudent.get(enrollment.studentId) ?? { totals: [], classPosition: null };
        const subjectsCount = rollup.totals.length;
        const overallTotal = subjectsCount > 0 ? rollup.totals.reduce((s, t) => s + t, 0) : null;
        const overallAverage =
          overallTotal !== null && subjectsCount > 0
            ? Math.round((overallTotal * 100) / subjectsCount) // Int hundredths (kobo rule)
            : null;
        // A school that has never marked this arm has no attendance to report:
        // NULL, which renders as no line — not "0 of 0", which would read as a
        // statement about the child.
        const days = attendanceByStudent.get(enrollment.studentId) ?? { present: 0, absent: 0 };
        const attendance =
          daysOpened > 0
            ? { attendanceDaysOpened: daysOpened, attendancePresent: days.present, attendanceAbsent: days.absent }
            : { attendanceDaysOpened: null, attendancePresent: null, attendanceAbsent: null };
        const snapshot = cumulativeByStudent.get(enrollment.studentId);
        const cumulative = snapshot
          ? {
              cumulativeAverage: snapshot.average,
              cumulativeTerms: snapshot.terms,
              cumulativePosition: snapshot.position,
              cumulativeSubjects: snapshot.subjects as unknown as Prisma.InputJsonValue,
            }
          : {
              cumulativeAverage: null,
              cumulativeTerms: null,
              cumulativePosition: null,
              cumulativeSubjects: Prisma.DbNull,
            };

        const stamp = { gradingRevisionId: revisionStamp.revisionId, boundarySetId: boundaryStamp.setId, configStampBasis: "BUILT" };
        await db.reportCard.upsert({
          where: {
            schoolId_studentId_termId: {
              schoolId: authCtx.schoolId,
              studentId: enrollment.studentId,
              termId: input.termId,
            },
          },
          create: {
            schoolId: authCtx.schoolId,
            studentId: enrollment.studentId,
            termId: input.termId,
            academicYearId: enrollment.academicYearId,
            classArmId: input.classArmId,
            overallTotal,
            overallAverage,
            overallPosition: rollup.classPosition,
            subjectsCount,
            ...stamp,
            ...attendance,
            ...cumulative,
          },
          // Re-build refreshes the ROLLUP only — it must not clobber the workflow
          // state (slice 6), the comments, or the PDF pointer.
          update: {
            classArmId: input.classArmId,
            academicYearId: enrollment.academicYearId,
            overallTotal,
            overallAverage,
            overallPosition: rollup.classPosition,
            subjectsCount,
            ...stamp,
            ...attendance,
            ...cumulative,
          },
          select: { id: true },
        });
        cardCount += 1;
      }

      // 4. The SUBJECT_REVIEWED cascade normally runs at sign-off, so an arm
      //    whose every subject was signed off BEFORE its cards existed would
      //    otherwise leave them DRAFT, with the board asking for sign-offs
      //    that are already done. Running the same predicate here closes that
      //    order. Every card is DRAFT at this point (guard 0), so it moves the
      //    whole arm or nothing.
      await cascadeSubjectReviewedIfComplete(db, input.termId, input.classArmId);

      await this.writeAudit(db, authCtx, reqCtx, input.classArmId, {
        termId: input.termId,
        classArmId: input.classArmId,
        cardCount,
        mode: "build-with-aggregate",
      });

      return { cardCount, studentCount: studentIds.length };
    });
  }

  // Phase 8c / CP5a (§22.1, D61) — the year so far for every student in the
  // arm being built, on its final term. Term averages come from the student's
  // OTHER terms' report cards (frozen when they were built) plus this term's
  // figure computed above; subject averages from the year's Assessment term
  // totals. Missing terms are absent, never zero. Position ranks the arm's
  // students by cumulative average with the term positions' sparse rule.
  private async computeCumulative(
    db: TenantDb,
    termId: string,
    enrollments: { studentId: string; academicYearId: string }[],
    byStudent: Map<string, { totals: number[]; classPosition: number | null }>,
    hidden: Set<string> = new Set(),
  ): Promise<Map<string, CumulativeSnapshot>> {
    const out = new Map<string, CumulativeSnapshot>();
    if (enrollments.length === 0) return out;
    const studentIds = enrollments.map((e) => e.studentId);
    const term = await db.term.findUniqueOrThrow({ where: { id: termId }, select: { academicYearId: true } });
    const yearTerms = await db.term.findMany({ where: { academicYearId: term.academicYearId }, select: { id: true } });
    const otherTermIds = yearTerms.map((t) => t.id).filter((id) => id !== termId);

    const [priorCards, yearAssessments] = await Promise.all([
      db.reportCard.findMany({
        where: { studentId: { in: studentIds }, termId: { in: otherTermIds } },
        select: { studentId: true, overallAverage: true },
      }),
      db.assessment.findMany({
        where: { studentId: { in: studentIds }, termId: { in: yearTerms.map((t) => t.id) } },
        select: { studentId: true, subjectId: true, totalScore: true },
        orderBy: { subjectId: "asc" },
      }),
    ]);

    const termAverages = new Map<string, (number | null)[]>();
    for (const card of priorCards) {
      termAverages.set(card.studentId, [...(termAverages.get(card.studentId) ?? []), card.overallAverage]);
    }
    const subjectTotals = new Map<string, Map<string, number[]>>();
    for (const a of yearAssessments) {
      if (hidden.has(a.subjectId)) continue;
      const bySubject = subjectTotals.get(a.studentId) ?? new Map<string, number[]>();
      bySubject.set(a.subjectId, [...(bySubject.get(a.subjectId) ?? []), a.totalScore]);
      subjectTotals.set(a.studentId, bySubject);
    }

    const averages: { id: string; value: number }[] = [];
    const pending = new Map<string, Omit<CumulativeSnapshot, "position">>();
    for (const { studentId } of enrollments) {
      const totals = byStudent.get(studentId)?.totals ?? [];
      const thisTerm = totals.length > 0 ? Math.round((totals.reduce((s, t) => s + t, 0) * 100) / totals.length) : null;
      const overall = cumulativeAverage([...(termAverages.get(studentId) ?? []), thisTerm]);
      if (!overall) continue;
      pending.set(studentId, {
        average: overall.average,
        terms: overall.terms,
        subjects: cumulativeSubjects(subjectTotals.get(studentId) ?? new Map()),
      });
      averages.push({ id: studentId, value: overall.average });
    }
    const positions = rankSparse(averages);
    for (const [studentId, snapshot] of pending) {
      out.set(studentId, { ...snapshot, position: positions.get(studentId) ?? null });
    }
    return out;
  }

  // GET /report-cards?termId=&classArmId=&status= — the workflow board.
  async getBoard(authCtx: AuthContext, query: ReportCardBoardQuery): Promise<ReportCardBoardResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer"]);

    return withTenant(authCtx.schoolId, async (db) => {
      await this.assertCanReadArm(db, authCtx, query.classArmId);

      const cards = await db.reportCard.findMany({
        where: {
          termId: query.termId,
          classArmId: query.classArmId,
        },
        select: REPORT_CARD_SELECT,
      });
      // Status filtering must not make an existing card look missing.
      const enrollments = await db.enrollment.findMany({
        where: { termId: query.termId, classArmId: query.classArmId, status: "ENROLLED" },
        select: { studentId: true },
      });
      const cardStudentIds = new Set(cards.map((c) => c.studentId));
      const students = await db.student.findMany({
        where: { id: { in: [...cardStudentIds, ...enrollments.map((e) => e.studentId)] } },
        select: STUDENT_BIO_SELECT,
      });
      const studentById = new Map(students.map((s) => [s.id, s]));

      const rows = cards
        .filter((card) => !query.status || card.status === query.status)
        .map((card) => ({ card, student: studentById.get(card.studentId) }))
        .filter((r): r is { card: (typeof cards)[number]; student: StudentBioRow } => r.student !== undefined)
        .sort((a, b) =>
          a.student.lastName.localeCompare(b.student.lastName) ||
          a.student.firstName.localeCompare(b.student.firstName),
        )
        .map((r) => ({ student: toStudentDto(r.student), reportCard: toReportCardDto(r.card) }));

      const missingStudents = enrollments
        .filter((e) => !cardStudentIds.has(e.studentId))
        .map((e) => studentById.get(e.studentId))
        .filter((s): s is StudentBioRow => s !== undefined)
        .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName))
        .map(toStudentDto);
      return {
        data: rows,
        isFinalTerm: await isFinalTerm(db, query.termId),
        roster: { enrolledCount: enrollments.length, missingStudents },
      };
    });
  }

  // GET /report-cards/:id — single card with the per-subject breakdown.
  async getById(authCtx: AuthContext, id: string): Promise<ReportCardDetailDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const card = await db.reportCard.findUnique({ where: { id }, select: REPORT_CARD_SELECT });
      if (!card) throw new NotFoundError("Report card not found.");
      await this.assertCanReadArm(db, authCtx, card.classArmId);

      const student = await db.student.findUnique({
        where: { id: card.studentId },
        select: STUDENT_BIO_SELECT,
      });
      if (!student) throw new NotFoundError("Report card not found.");

      const subjects = await this.buildSubjectBreakdown(
        db,
        card.studentId,
        card.termId,
        readCumulativeSubjects(card.cumulativeSubjects),
        card.classArmId,
        card.gradingRevisionId,
      );
      const school = await db.school.findUniqueOrThrow({ where: { id: authCtx.schoolId }, select: { plan: true, pioneerGrantedAt: true, pioneerEndsAt: true, reportCardDesign: true } });
      // #628: the report level comes from the pupil's class stage, never the
      // stored profile default (which said Secondary for a Primary pupil).
      const armStage = await db.classArm.findUnique({
        where: { id: card.classArmId },
        select: { classLevel: { select: { stage: true } } },
      });
      const customFieldDefinitions = planFeatureAvailableForSchool(school, "reportCardBranding", currentPlanEnforcement())
        ? readReportCardDesign(school.reportCardDesign).customFields : [];
      const dto = toReportCardDto(card);
      dto.reportProfile = withDerivedReportLevel(
        readReportProfile(card.reportProfile),
        armStage?.classLevel.stage,
      );
      return { reportCard: dto, student: toStudentDto(student), subjects, customFieldDefinitions };
    });
  }

  // POST /report-cards/arm/render — owner/admin only. Public wrapper: gate +
  // validate the arm, open its own tx, compose enqueueArmRenderInTx, audit.
  // When input.reportCardId is set, narrow to that single card (the cp3 per-card
  // "Regenerate" action), decoupled from slice-6 release.
  async enqueueArmRender(
    authCtx: AuthContext,
    input: RenderArmInput,
    reqCtx: RequestContext,
  ): Promise<RenderArmResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    const result = await withTenant(authCtx.schoolId, async (db) => {
      await lockAcademicConfigShared(db, authCtx.schoolId); // results work and academic changes never interleave
      const arm = await db.classArm.findUnique({ where: { id: input.classArmId }, select: { id: true } });
      if (!arm) throw new NotFoundError("Class arm not found.");

      const enqueuedCount = await this.enqueueArmRenderInTx(
        db,
        authCtx.schoolId,
        authCtx.userId,
        input.termId,
        input.classArmId,
        input.reportCardId,
      );

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT_RENDER_BATCH,
          entityType: "report_card",
          entityId: input.classArmId,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            termId: input.termId,
            classArmId: input.classArmId,
            reportCardId: input.reportCardId ?? null,
            enqueuedCount,
          },
        },
      });

      return { enqueuedCount };
    });

    // Wake the render worker after commit. This path (the manual "Render arm"
    // / per-card "Regenerate" action) had NO wake call at all until 2026-08-14
    // — only release() did — so a regenerate against a stopped worker queued a
    // job nothing would ever consume. Same reason and same constraints as the
    // release-path call; see wake-render-worker.ts.
    wakeRenderWorker("report-card manual render");

    return result;
  }

  // Composable enqueue (Phase 2 / Slice 6 cp2): enqueue one render job per card
  // in (term, arm[, reportCardId]) and flip each to PENDING, using the CALLER's
  // tx handle. Returns enqueuedCount. Writes NO audit — the caller owns it
  // (enqueueArmRender → report-card.render-batch; release → report-card.release).
  //
  // The third *InTx variant in the codebase (after aggregateArmInTx and the
  // slice-6 cascade/guard helpers): a method composable inside another service's
  // transaction lives alongside its public withTenant-wrapping form. Slice 6's
  // `release` calls this so the RELEASED transition + the enqueue commit (or roll
  // back) atomically — no RELEASED-with-no-pending-render window.
  //
  // Properties release inherits (from slice 5 cp3's fix): NO stable jobId (so a
  // re-release actually re-renders — BullMQ would silently drop a duplicate
  // jobId), and enqueue-BEFORE-PENDING ordering (a thrown add() aborts the
  // caller's tx before any card is mislabelled PENDING with no job behind it).
  // The default-job-options on REPORT_CARDS_QUEUE (removeOnComplete: true) keep
  // the no-retention contract.
  async enqueueArmRenderInTx(
    db: TenantDb,
    schoolId: string,
    userId: string,
    termId: string,
    classArmId: string,
    reportCardId?: string,
  ): Promise<number> {
    // KEEP the term+arm filter even when reportCardId is set, so a card id from
    // another arm/term matches nothing (cross-arm validation falls out of the
    // where clause; no separate ownership check needed).
    const cards = await db.reportCard.findMany({
      where: { termId, classArmId, ...(reportCardId ? { id: reportCardId } : {}) },
      select: { id: true },
    });

    for (const card of cards) {
      await this.renderQueue.add(REPORT_CARDS_JOB_RENDER, {
        schoolId,
        userId,
        reportCardId: card.id,
        // The API's switch, so the render worker needs no copy of the secret.
        planEnforcement: currentPlanEnforcement(),
      });
      await db.reportCard.update({ where: { id: card.id }, data: { pdfStatus: "PENDING" } });
    }

    return cards.length;
  }

  // GET /report-cards/:id/pdf — fresh short-lived signed URL once GENERATED.
  async getPdfUrl(authCtx: AuthContext, id: string): Promise<ReportCardPdfUrlDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "teacher", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const card = await db.reportCard.findUnique({
        where: { id },
        select: { studentId: true, termId: true, classArmId: true, pdfStatus: true, pdfRevision: true },
      });
      if (!card) throw new NotFoundError("Report card not found.");
      await this.assertCanReadArm(db, authCtx, card.classArmId);
      if (card.pdfStatus !== "GENERATED") {
        throw new NotFoundError("Report card PDF is not ready.");
      }

      const signedUrl = await this.storage.signUrl(
        authCtx.schoolId,
        currentPdfKey(card),
        PDF_URL_TTL_SECONDS,
      );
      return { signedUrl, expiresAt: new Date(Date.now() + PDF_URL_TTL_SECONDS * 1000) };
    });
  }

  // GET /report-cards/:id/versions/:revision/pdf — a saved version's PDF, signed on demand.
  // Owner/admin only. A superseded version is read from its own file; the current
  // version is the card's current file. 404 when that revision never had a PDF:
  // nothing is regenerated or made up for a version that no longer exists.
  async getRevisionPdfUrl(authCtx: AuthContext, id: string, revision: number): Promise<ReportCardPdfUrlDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const card = await db.reportCard.findUnique({ where: { id }, select: { studentId: true, termId: true, pdfStatus: true, pdfRevision: true, revisionNumber: true } });
      if (!card) throw new NotFoundError("Report card not found.");
      let key: StorageObjectKey | null = null;
      if (revision === card.revisionNumber) {
        // The file belongs to this revision only if it was rendered for it (an older card's
        // revision-less file belongs to revision 1).
        const ownFile = card.pdfRevision === card.revisionNumber || (card.pdfRevision === null && card.revisionNumber === 1);
        key = card.pdfStatus === "GENERATED" && ownFile ? currentPdfKey(card) : null;
      } else {
        const saved = await db.reportCardRevision.findUnique({ where: { reportCardId_revisionNumber: { reportCardId: id, revisionNumber: revision } }, select: { snapshot: true } });
        if (!saved) throw new NotFoundError("That version of the report card does not exist.");
        const snap = saved.snapshot as { pdfStatus?: string; pdfRevision?: number | null };
        if (snap.pdfStatus === "GENERATED") key = currentPdfKey({ termId: card.termId, studentId: card.studentId, pdfRevision: snap.pdfRevision ?? null });
      }
      if (!key) throw new NotFoundError("There is no PDF for that version.");
      const signedUrl = await this.storage.signUrl(authCtx.schoolId, key, PDF_URL_TTL_SECONDS);
      return { signedUrl, expiresAt: new Date(Date.now() + PDF_URL_TTL_SECONDS * 1000) };
    });
  }

  // Assemble everything the HTML template needs for one card, using the CALLER's
  // tx handle (the render worker's tenantWorker db). No gate — the worker is a
  // system job, already tenant-scoped. Returns null if the card vanished.
  // `enforcement` is the API's PLAN_ENFORCEMENT at enqueue time, carried on
  // the render job: the render worker is a separate app, and reading its own
  // env would make the secret need setting in two places (plans.md D5).
  async getRenderData(
    db: TenantDb,
    reportCardId: string,
    enforcement: PlanEnforcement = currentPlanEnforcement(),
  ): Promise<ReportCardRenderData | null> {
    const card = await db.reportCard.findUnique({
      where: { id: reportCardId },
      select: {
        schoolId: true,
        releasedAt: true,
        principalApprovedAt: true,
        boundarySetId: true,
        gradingRevisionId: true,
        studentId: true,
        termId: true,
        classArmId: true,
        academicYearId: true,
        overallTotal: true,
        overallAverage: true,
        overallPosition: true,
        subjectsCount: true,
        reportProfile: true,
        formTeacherComment: true,
        principalNote: true,
        attendanceDaysOpened: true,
        attendancePresent: true,
        attendanceAbsent: true,
        promotionStatus: true,
        cumulativeAverage: true,
        cumulativeTerms: true,
        cumulativePosition: true,
        cumulativeSubjects: true,
      },
    });
    if (!card) return null;

    const [school, term, year, arm, student] = await Promise.all([
      // schools has no RLS → MUST filter by the card's school_id explicitly.
      db.school.findUnique({
        where: { id: card.schoolId },
        select: { name: true, motto: true, logoUrl: true, primaryColor: true, plan: true, pioneerGrantedAt: true, pioneerEndsAt: true, positionOnReportCardPdf: true, address: true, phone: true, email: true, reportCardDesign: true },
      }),
      db.term.findUnique({ where: { id: card.termId }, select: { name: true, startDate: true, endDate: true } }),
      db.academicYear.findUnique({ where: { id: card.academicYearId }, select: { label: true } }),
      db.classArm.findUnique({ where: { id: card.classArmId }, select: { name: true, classLevel: { select: { stage: true } } } }),
      db.student.findUnique({ where: { id: card.studentId }, select: STUDENT_BIO_SELECT }),
    ]);
    if (!school || !term || !year || !arm || !student) return null;

    // Plans (plans.md D5): what the school's plan leaves off the card is
    // removed here, so every PDF is covered by one decision.
    const branded = planFeatureAvailableForSchool(school, "reportCardBranding", enforcement);
    const ranked = planFeatureAvailableForSchool(school, "reportCardPositions", enforcement);

    const subjects = await this.buildSubjectBreakdown(
      db,
      card.studentId,
      card.termId,
      ranked ? readCumulativeSubjects(card.cumulativeSubjects) : [],
      card.classArmId,
      card.gradingRevisionId,
    );

    const [gradeKey, classSize, nextTerm] = await Promise.all([
      (card.boundarySetId ? boundariesOfSet(db, card.boundarySetId) : termBoundaries(db, card.termId)).then((rows) => rows.map(({ letter, minScore, maxScore, remark }) => ({ letter, minScore, maxScore, remark }))),
      db.reportCard.count({ where: { termId: card.termId, classArmId: card.classArmId } }),
      db.term.findFirst({ where: { startDate: { gt: term.endDate } }, orderBy: { startDate: "asc" }, select: { startDate: true } }),
    ]);
    // #628: derive the level from the class stage so the printed card (and
    // Principal vs Head teacher) matches the pupil's class.
    const profile = withDerivedReportLevel(readReportProfile(card.reportProfile), arm.classLevel.stage);
    return {
      profile: { ...profile, customFields: branded ? profile.customFields : [] },
      gradeKey,
      issuedOn: card.releasedAt ?? card.principalApprovedAt,
      classSize,
      nextTermDate: profile.nextTermDate ?? nextTerm?.startDate ?? null,
      school: {
        name: school.name,
        address: school.address,
        phone: school.phone,
        email: school.email,
        design: branded && school.reportCardDesign ? readReportCardDesign(school.reportCardDesign) : undefined,
        motto: school.motto,
        logoUrl: school.logoUrl,
        positionOnReportCardPdf: school.positionOnReportCardPdf && ranked,
        branded,
        primaryColor: branded ? school.primaryColor : null,
        logoDataUri: null,
      },
      academicYear: { label: year.label },
      term: { name: term.name, startDate: term.startDate, endDate: term.endDate },
      classArm: { name: arm.name },
      student: {
        firstName: student.firstName,
        middleName: student.middleName,
        lastName: student.lastName,
        admissionNumber: student.admissionNumber,
        gender: student.gender,
        dateOfBirth: student.dateOfBirth,
        photoUrl: student.photoUrl,
      },
      rollup: {
        overallTotal: card.overallTotal,
        overallAverage: card.overallAverage,
        overallPosition: card.overallPosition,
        subjectsCount: card.subjectsCount,
        formTeacherComment: card.formTeacherComment,
        principalNote: card.principalNote,
        // Written together at build: all three set, or all three null.
        attendance:
          card.attendanceDaysOpened === null || card.attendancePresent === null || card.attendanceAbsent === null
            ? null
            : { daysOpened: card.attendanceDaysOpened, present: card.attendancePresent, absent: card.attendanceAbsent },
        promotionStatus: card.promotionStatus,
        cumulative:
          !ranked || card.cumulativeAverage === null || card.cumulativeTerms === null
            ? null
            : { average: card.cumulativeAverage, terms: card.cumulativeTerms, position: card.cumulativePosition },
      },
      subjects,
    };
  }

  // =========================================================================
  // Internals
  // =========================================================================

  // Owner/admin read any arm; a teacher reads ONLY the arm they are the FORM
  // teacher of (subject teachers are NOT in slice-5 read scope). Else → 404.
  private async assertCanReadArm(db: TenantDb, authCtx: AuthContext, classArmId: string): Promise<void> {
    const arm = await db.classArm.findUnique({
      where: { id: classArmId },
      select: { id: true, classTeacherId: true },
    });
    if (!arm) throw new NotFoundError("Class arm not found.");

    const roleKeys = (
      await db.userRole.findMany({
        where: { userId: authCtx.userId },
        select: { role: { select: { key: true } } },
      })
    ).map((g) => g.role.key);

    if (roleKeys.includes("owner") || roleKeys.includes("admin")) return;
    if (roleKeys.some((k) => ["principal", "head_teacher", "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer"].includes(k))) return;
    if (roleKeys.includes("teacher") && arm.classTeacherId === authCtx.userId) return;
    throw new NotFoundError("Class arm not found.");
  }

  // The per-subject grid: each subject's Assessment summary + the per-component
  // raw scores behind it. Shared by GET /:id (and the cp2 render worker).
  private async buildSubjectBreakdown(
    db: TenantDb,
    studentId: string,
    termId: string,
    cumulative: CumulativeSubject[] = [],
    classArmId: string | null = null,
    stampedRevisionId: string | null = null,
  ): Promise<ReportCardDetailDto["subjects"]> {
    const cumulativeBySubject = new Map(cumulative.map((c) => [c.subjectId, c]));
    const hidden = classArmId ? await hiddenSubjectIds(db, termId, classArmId) : new Set<string>();
    const scored = await db.assessment.findMany({
      where: { studentId, termId },
      select: {
        subjectId: true,
        totalScore: true,
        letterGrade: true,
        remark: true,
        subjectPosition: true,
        subjectComment: true,
        gradingRevisionId: true,
        boundarySetId: true,
      },
    });
    // A subject hidden from this arm's results does not show (subjects-by-class.md).
    const assessments = scored.filter((a) => !hidden.has(a.subjectId));
    if (assessments.length === 0) return [];

    const subjectIds = assessments.map((a) => a.subjectId);
    const subjects = await db.subject.findMany({
      where: { id: { in: subjectIds } },
      select: { id: true, name: true },
    });
    const subjectName = new Map(subjects.map((s) => [s.id, s.name]));

    const scores = await db.assessmentScore.findMany({
      where: { studentId, termId, subjectId: { in: subjectIds } },
      select: { subjectId: true, componentId: true, score: true },
    });
    // The columns the card was BUILT under (its stamp), so an issued card keeps
    // reading as it was issued whatever the school's grading says today. A card
    // with no stamp (none exist after the backfill) falls back to its term's.
    // Each subject reads the columns of the revision ITS total was computed under
    // (overrides can give two subjects of one card different columns); a result
    // written before that was recorded reads the card's stamp, as it always did.
    const fallbackRevisionId = stampedRevisionId;
    const termFallback = stampedRevisionId ? null : await termColumns(db, termId);
    const columnsByRevision = new Map<string, Awaited<ReturnType<typeof columnsOfRevision>>>();
    const columnsFor = async (revisionId: string | null) => {
      if (!revisionId) return termFallback ?? [];
      if (!columnsByRevision.has(revisionId)) columnsByRevision.set(revisionId, await columnsOfRevision(db, revisionId));
      return columnsByRevision.get(revisionId)!;
    };
    const subjectRevision = new Map(assessments.map((a) => [a.subjectId, a.gradingRevisionId ?? fallbackRevisionId]));
    for (const rev of new Set(subjectRevision.values())) await columnsFor(rev);
    const componentLabel = new Map<string, string>();
    for (const cols of [...columnsByRevision.values(), ...(termFallback ? [termFallback] : [])]) for (const c of cols) componentLabel.set(c.id, c.label);

    const scoresBySubject = new Map<string, { componentId: string; label: string; score: number }[]>();
    for (const s of scores) {
      const list = scoresBySubject.get(s.subjectId) ?? [];
      list.push({ componentId: s.componentId, label: componentLabel.get(s.componentId) ?? "", score: s.score });
      scoresBySubject.set(s.subjectId, list);
    }

    const rows: ReportCardDetailDto["subjects"] = [];
    for (const a of [...assessments].sort((x, y) => (subjectName.get(x.subjectId) ?? "").localeCompare(subjectName.get(y.subjectId) ?? ""))) {
      const components = await columnsFor(subjectRevision.get(a.subjectId) ?? null);
      rows.push({
        gradingRevisionId: a.gradingRevisionId,
        boundarySetId: a.boundarySetId,
        subjectId: a.subjectId,
        subjectName: subjectName.get(a.subjectId) ?? "",
        totalScore: a.totalScore,
        letterGrade: a.letterGrade,
        remark: a.remark,
        subjectPosition: a.subjectPosition,
        subjectComment: a.subjectComment,
        components: [...components].sort((x, y) => x.orderIndex - y.orderIndex).map((c) => ({
          componentId: c.id, label: c.label, maxScore: c.weight,
          score: scoresBySubject.get(a.subjectId)?.find((v) => v.componentId === c.id)?.score ?? null,
        })),
        cumulativeAverage: cumulativeBySubject.get(a.subjectId)?.average ?? null,
        cumulativeTerms: cumulativeBySubject.get(a.subjectId)?.terms ?? null,
      });
    }
    return rows;
  }

  private async writeAudit(
    db: TenantDb,
    authCtx: AuthContext,
    reqCtx: RequestContext,
    classArmId: string,
    metadata: Prisma.InputJsonValue,
  ): Promise<void> {
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action: AUDIT_BUILD,
        entityType: "report_card",
        entityId: classArmId,
        ipAddress: reqCtx.ipAddress,
        metadata,
      },
    });
  }
}

// -------------------------------------------------------------------------
// Selects + mappers
// -------------------------------------------------------------------------

// Exported so ReportCardWorkflowService's comment-edit can return a ReportCardDto
// without duplicating the select/mapper (slice 6 cp2).
export const REPORT_CARD_SELECT = {
  gradingRevisionId: true,
  boundarySetId: true,
  id: true,
  studentId: true,
  termId: true,
  academicYearId: true,
  classArmId: true,
  status: true,
  overallTotal: true,
  overallAverage: true,
  overallPosition: true,
  subjectsCount: true,
  reportProfile: true,
  formTeacherComment: true,
  principalNote: true,
  attendanceDaysOpened: true,
  attendancePresent: true,
  attendanceAbsent: true,
  promotionStatus: true,
  accessMode: true,
  cumulativeAverage: true,
  cumulativeTerms: true,
  cumulativePosition: true,
  cumulativeSubjects: true,
  pdfStatus: true,
  artifactUrl: true,
  generatedAt: true,
  releasedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ReportCardSelect;

const STUDENT_BIO_SELECT = {
  id: true,
  admissionNumber: true,
  firstName: true,
  middleName: true,
  lastName: true,
  gender: true,
  dateOfBirth: true,
  photoUrl: true,
} satisfies Prisma.StudentSelect;

type ReportCardRow = Prisma.ReportCardGetPayload<{ select: typeof REPORT_CARD_SELECT }>;
type StudentBioRow = Prisma.StudentGetPayload<{ select: typeof STUDENT_BIO_SELECT }>;

export function toReportCardDto(row: ReportCardRow): ReportCardDto {
  return {
    id: row.id,
    studentId: row.studentId,
    termId: row.termId,
    academicYearId: row.academicYearId,
    classArmId: row.classArmId,
    status: row.status,
    overallTotal: row.overallTotal,
    overallAverage: row.overallAverage,
    overallPosition: row.overallPosition,
    subjectsCount: row.subjectsCount,
    reportProfile: readReportProfile(row.reportProfile),
    formTeacherComment: row.formTeacherComment,
    principalNote: row.principalNote,
    attendanceDaysOpened: row.attendanceDaysOpened,
    attendancePresent: row.attendancePresent,
    attendanceAbsent: row.attendanceAbsent,
    promotionStatus: row.promotionStatus,
    accessMode: row.accessMode,
    cumulativeAverage: row.cumulativeAverage,
    cumulativeTerms: row.cumulativeTerms,
    cumulativePosition: row.cumulativePosition,
    pdfStatus: row.pdfStatus,
    artifactUrl: row.artifactUrl,
    generatedAt: row.generatedAt,
    releasedAt: row.releasedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toStudentDto(row: StudentBioRow): ReportCardStudentDto {
  return {
    id: row.id,
    admissionNumber: row.admissionNumber,
    firstName: row.firstName,
    middleName: row.middleName,
    lastName: row.lastName,
    gender: row.gender,
    dateOfBirth: row.dateOfBirth,
    photoUrl: row.photoUrl,
  };
}
