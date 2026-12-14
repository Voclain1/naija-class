import type { ReportProfile } from "./report-profile.js";
// Report-card DTO shapes (Phase 2 / Slice 5). Dates serialize as strings over
// JSON; the types accept Date | string (the codebase convention).

export type ReportCardStatusDto =
  | "DRAFT"
  | "SUBJECT_REVIEWED"
  | "FORM_REVIEWED"
  | "PRINCIPAL_APPROVED"
  | "RELEASED";

// Phase 8 / CP6a (§20.3, D52) — the end-of-year decision, final term only.
export type PromotionStatusDto = "PROMOTED" | "PROMOTED_ON_TRIAL" | "REPEAT" | "GRADUATED";

export const PROMOTION_STATUS_LABELS: Record<PromotionStatusDto, string> = {
  PROMOTED: "Promoted",
  PROMOTED_ON_TRIAL: "Promoted on trial",
  REPEAT: "To repeat",
  GRADUATED: "Graduated",
};

// Phase 8c / CP6b (§21.2, D48/D18) — how families reach a released card.
export type ResultAccessModeDto = "FREE" | "PIN";

export type ReportCardPdfStatusDto = "PENDING" | "GENERATING" | "GENERATED" | "FAILED";

// The materialized report-card row (rollup + workflow state + PDF pointer).
export interface ReportCardDto {
  reportProfile?: ReportProfile;
  id: string;
  studentId: string;
  termId: string;
  academicYearId: string;
  classArmId: string;
  status: ReportCardStatusDto;
  overallTotal: number | null;
  overallAverage: number | null; // Int hundredths (7350 = 73.50%)
  overallPosition: number | null;
  subjectsCount: number | null;
  formTeacherComment: string | null;
  principalNote: string | null;
  // Attendance snapshot taken at build (§20.2). All three null when the arm was
  // never marked this term — "no record", which must not render as 0 days.
  attendanceDaysOpened: number | null;
  attendancePresent: number | null;
  attendanceAbsent: number | null;
  // Final term only (§20.3); null on every other term, and until it is set.
  promotionStatus: PromotionStatusDto | null;
  // Set at release for the whole arm, cleared by reopen; null before release.
  accessMode: ResultAccessModeDto | null;
  // Phase 8c / CP5a (§22.1, D61) — final term only; null on every other term.
  cumulativeAverage: number | null; // Int hundredths, over cumulativeTerms terms
  cumulativeTerms: number | null;
  cumulativePosition: number | null;
  pdfStatus: ReportCardPdfStatusDto;
  artifactUrl: string | null;
  generatedAt: string | Date | null;
  releasedAt: string | Date | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

// Student bio the report card renders (the card IS the student's record, so the
// bio fields are appropriate on this owner/admin/form-teacher-gated endpoint).
export interface ReportCardStudentDto {
  id: string;
  admissionNumber: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  gender: string;
  dateOfBirth: string | Date;
  photoUrl: string | null;
}

// One subject row of the single-card breakdown: the Assessment summary plus the
// per-component raw scores (CA1/CA2/Exam) behind it.
export interface ReportCardSubjectRowDto {
  subjectId: string;
  subjectName: string;
  totalScore: number;
  letterGrade: string | null;
  remark: string | null;
  subjectPosition: number | null;
  subjectComment: string | null;
  components: { componentId: string; label: string; score: number | null; maxScore?: number }[];
  /** The grading revision this subject's result was computed under (null on results written before it was recorded). */
  gradingRevisionId?: string | null;
  /** The grade-boundary set this subject's letter grade was computed under (null on results written before it was recorded). */
  boundarySetId?: string | null;
  /** Phase 8c / CP5a — this subject's year average in hundredths, final term only. */
  cumulativeAverage: number | null;
  cumulativeTerms: number | null;
}

// GET /report-cards/:id — the full single-card view (card + bio + per-subject
// grid). The cp2 render worker reads the same shape to build the PDF.
export interface ReportCardDetailDto {
  customFieldDefinitions?: { key: string; label: string }[];
  reportCard: ReportCardDto;
  student: ReportCardStudentDto;
  subjects: ReportCardSubjectRowDto[];
}

// GET /report-cards?termId=&classArmId=&status= — the workflow board: one row
// per student in the arm with their card.
export interface ReportCardBoardRowDto {
  student: ReportCardStudentDto;
  reportCard: ReportCardDto;
}

export interface ReportCardSignOffProgressDto {
  /** Existing assessment rows, matching the approval gate (not curriculum coverage). */
  subjects: Array<{ subjectId: string; subjectName: string; total: number; signedOff: number }>;
  ready: boolean;
}

export interface ReportCardBoardResponse {
  /** Optional for compatibility with an older API during rolling deployment. */
  signOffProgress?: ReportCardSignOffProgressDto;
  data: ReportCardBoardRowDto[];
  // True when the term is the last of its academic year — the only term whose
  // cards take a promotion status, and whose approval requires one (§20.3).
  isFinalTerm: boolean;
  /** Current ENROLLED roster, independent of the card status filter. */
  roster: { enrolledCount: number; missingStudents: ReportCardStudentDto[] };
}

// POST /report-cards/arm/build — result summary.
export interface BuildReportCardsResultDto {
  cardCount: number;
  studentCount: number;
}
