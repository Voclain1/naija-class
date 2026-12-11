// Grading-configuration DTO shapes returned by the API.
//
// Dates serialize over JSON as strings; the DTO types accept both Date and
// string so test code can construct them with native Dates while live-fetch
// responses arrive as ISO strings (same convention as AcademicYearDto).

export interface GradingComponentDto {
  id: string;
  schemeId: string;
  key: string;
  label: string;
  weight: number; // integer percent
  orderIndex: number;
  /** The revision that owns this column (Flexibility 2.0). */
  revisionId: string;
  /** The column of the previous revision this one continues, if any. */
  sourceComponentId: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface GradingRevisionDto {
  id: string;
  version: number;
  summary: string;
  createdAt: string | Date;
  /** True when this is the scheme the school default currently points at. */
  isCurrent: boolean;
}

export interface GradingSchemeDto {
  id: string;
  name: string;
  isActive: boolean;
  components: GradingComponentDto[]; // ordered by orderIndex; the columns of `revision`
  /** The revision these columns belong to. Send it back as baseRevisionId when proposing a change. */
  revision: GradingRevisionDto;
  /** Set when the scheme was resolved for one term (GET /grading-scheme?termId=). */
  resolvedForTermId?: string | null;
  /** How the revision was chosen: a pin on the term, or the school default. */
  resolvedFrom?: "TERM_PIN" | "SCHOOL_DEFAULT" | "OVERRIDE";
  /** Set when resolved for one class level and/or subject (GET /grading-scheme?termId=&classLevelId=&subjectId=). */
  resolvedForClassLevelId?: string | null;
  resolvedForSubjectId?: string | null;
  /** The override that decided it, when resolvedFrom is OVERRIDE. */
  overrideId?: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface GradeBoundaryDto {
  id: string;
  letter: string;
  minScore: number; // inclusive
  maxScore: number; // inclusive
  remark: string | null;
  orderIndex: number;
  createdAt: string | Date;
  updatedAt: string | Date;
}
