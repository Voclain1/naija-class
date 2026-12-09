import type { TenantDb } from "../grading/grading-resolution";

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
             'pdfStatus', rc.pdf_status, 'artifactUrl', rc.artifact_url, 'generatedAt', rc.generated_at,
             'subjects', (
               SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'subjectId', a.subject_id, 'totalScore', a.total_score, 'letterGrade', a.letter_grade, 'remark', a.remark,
                        'subjectPosition', a.subject_position, 'classPosition', a.class_position) ORDER BY a.subject_id), '[]'::jsonb)
               FROM assessments a
               WHERE a.school_id = rc.school_id AND a.student_id = rc.student_id AND a.term_id = rc.term_id)
           ),
           ${reason}::text, ${operationId}::text, ${actorId}::text
    FROM report_cards rc
    WHERE rc.school_id = ${schoolId} AND rc.term_id = ${termId} AND rc.class_arm_id = ${classArmId}
      AND rc.status::text = ANY(${statusList}::text[])
  `;
  await db.$executeRaw`
    UPDATE report_cards SET revision_number = revision_number + 1, updated_at = now()
    WHERE school_id = ${schoolId} AND term_id = ${termId} AND class_arm_id = ${classArmId}
      AND status::text = ANY(${statusList}::text[])
  `;
  return { archived: Number(archived), issued: issuedCount };
}
