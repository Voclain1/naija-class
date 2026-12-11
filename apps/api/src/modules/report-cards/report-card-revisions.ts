import { Prisma } from "@school-kit/db";

import type { TenantDb } from "../grading/grading-resolution";

// The subject rows of a card as they stand now: grade, marks per component and
// positions. Used to freeze them at release, and (labelled as reconstructed) for
// a card released before they were frozen.
const LIVE_SUBJECTS = Prisma.sql`(
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'subjectId', a.subject_id, 'totalScore', a.total_score, 'letterGrade', a.letter_grade, 'remark', a.remark,
           'subjectPosition', a.subject_position, 'classPosition', a.class_position, 'subjectComment', a.subject_comment,
           'scores', (SELECT coalesce(jsonb_agg(jsonb_build_object('componentId', s.component_id, 'score', s.score, 'rawScore', s.raw_score, 'rawOutOf', s.raw_out_of) ORDER BY s.component_id), '[]'::jsonb)
                      FROM assessment_scores s WHERE s.school_id = a.school_id AND s.student_id = a.student_id AND s.subject_id = a.subject_id AND s.term_id = a.term_id)
         ) ORDER BY a.subject_id), '[]'::jsonb)
  FROM assessments a WHERE a.school_id = rc.school_id AND a.student_id = rc.student_id AND a.term_id = rc.term_id)`;

/** Freezes what families are about to see. Call in the release transaction. */
export async function freezeIssuedSubjects(db: TenantDb, schoolId: string, termId: string, classArmId: string): Promise<void> {
  await db.$executeRaw`
    UPDATE report_cards rc SET issued_subjects = ${LIVE_SUBJECTS}
    WHERE rc.school_id = ${schoolId} AND rc.term_id = ${termId} AND rc.class_arm_id = ${classArmId} AND rc.status = 'RELEASED'`;
}

// Keeps the version a report card holds, whole, before a reopen changes it
// (Academic Flexibility 2.0, Stage 2). One immutable row per card per revision;
// the live card then moves on to the next revision number. Everything runs in
// the caller's transaction, so a version is archived if and only if the reopen
// commits. Cards still in DRAFT are skipped: they were never reviewed or shown,
// so there is nothing to supersede.
export async function archiveCardVersions(
  db: TenantDb,
  args: {
    schoolId: string;
    termId: string;
    classArmId: string;
    actorId: string;
    reason: string | null;
    operationId: string | null;
    /** Only cards in these statuses are archived and moved on. */
    statuses: Array<"SUBJECT_REVIEWED" | "FORM_REVIEWED" | "PRINCIPAL_APPROVED" | "RELEASED">;
  },
): Promise<{ archived: number; issued: number }> {
  const { schoolId, termId, classArmId, actorId, reason, operationId, statuses } = args;
  if (statuses.length === 0) return { archived: 0, issued: 0 };
  const statusList = statuses as string[];

  const issuedCount = statuses.includes("RELEASED")
    ? await db.reportCard.count({ where: { termId, classArmId, status: "RELEASED" } })
    : 0;
  const archived = await db.$executeRaw`
    INSERT INTO report_card_revisions
      (id, school_id, report_card_id, student_id, term_id, class_arm_id, revision_number, status, was_issued, snapshot, reason, operation_id, archived_by)
    SELECT gen_random_uuid()::text, rc.school_id, rc.id, rc.student_id, rc.term_id, rc.class_arm_id, rc.revision_number,
           rc.status, (rc.status = 'RELEASED'),
           jsonb_build_object(
             'overallTotal', rc.overall_total, 'overallAverage', rc.overall_average, 'overallPosition', rc.overall_position,
             'subjectsCount', rc.subjects_count, 'formTeacherComment', rc.form_teacher_comment, 'principalNote', rc.principal_note,
             'attendanceDaysOpened', rc.attendance_days_opened, 'attendancePresent', rc.attendance_present, 'attendanceAbsent', rc.attendance_absent,
             'promotionStatus', rc.promotion_status, 'accessMode', rc.access_mode,
             'cumulativeAverage', rc.cumulative_average, 'cumulativeTerms', rc.cumulative_terms, 'cumulativePosition', rc.cumulative_position,
             'cumulativeSubjects', rc.cumulative_subjects,
             'gradingRevisionId', rc.grading_revision_id, 'boundarySetId', rc.boundary_set_id, 'configStampBasis', rc.config_stamp_basis,
             'formReviewedAt', rc.form_reviewed_at, 'principalApprovedAt', rc.principal_approved_at, 'releasedAt', rc.released_at,
             'pdfStatus', rc.pdf_status, 'pdfRevision', rc.pdf_revision, 'artifactUrl', rc.artifact_url, 'generatedAt', rc.generated_at,
             'subjects', coalesce(rc.issued_subjects, ${LIVE_SUBJECTS}),
             'subjectsBasis', CASE WHEN rc.issued_subjects IS NOT NULL THEN 'ISSUED_AT_RELEASE' ELSE 'RECONSTRUCTED_AT_REOPEN' END
           ),
           ${reason}::text, ${operationId}::text, ${actorId}::text
    FROM report_cards rc
    WHERE rc.school_id = ${schoolId} AND rc.term_id = ${termId} AND rc.class_arm_id = ${classArmId}
      AND rc.status::text = ANY(${statusList}::text[])
  `;
  await db.$executeRaw`
    UPDATE report_cards SET revision_number = revision_number + 1, issued_subjects = NULL, updated_at = now()
    WHERE school_id = ${schoolId} AND term_id = ${termId} AND class_arm_id = ${classArmId}
      AND status::text = ANY(${statusList}::text[])
  `;
  return { archived: Number(archived), issued: issuedCount };
}
