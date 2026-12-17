import type { TimetableClashDto } from "../timetable/timetable.dto.js";

// AcademicYear + Term DTO shapes returned by the API.
//
// Dates are serialized over JSON as strings. The DTO types accept both
// `Date` and `string` so test code can construct them with native Dates
// while live-fetch responses arrive as ISO strings.

export interface AcademicYearDto {
  id: string;
  label: string;
  startDate: string | Date;
  endDate: string | Date;
  isCurrent: boolean;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface TermDto {
  id: string;
  academicYearId: string;
  sequence: number;
  name: string;
  startDate: string | Date;
  endDate: string | Date;
  isCurrent: boolean;
  createdAt: string | Date;
  updatedAt: string | Date;
  /**
   * Phase 8 / CP4 (§18 D43) — set only on the response to CREATING a term:
   * timetable clashes the new term put into force (year-wide timetables of its
   * year come into force for it). Surfaced, never silent; an empty array means
   * none. Absent on every other term response.
   */
  timetableClashes?: TimetableClashDto[];
  /**
   * #627 — set only on the response to UPDATING a term's dates: what the new
   * range leaves behind / what is already filed against the term. Absent on
   * every other term response. A date edit with warnings is refused with
   * 409 TERM_UPDATE_IMPACT_CONFIRMATION_REQUIRED (same warnings in details)
   * until the caller re-sends with `confirmImpact: true`.
   */
  updateWarnings?: TermUpdateWarningDto[];
  updateImpact?: TermUpdateImpactDto;
}

export type TermUpdateWarningCode =
  | "ATTENDANCE_OUTSIDE_NEW_RANGE"
  | "INVOICES_ON_TERM"
  | "ENROLLMENTS_ON_TERM";

export interface TermUpdateWarningDto {
  code: TermUpdateWarningCode;
  message: string;
  count: number;
}

export interface TermUpdateImpactDto {
  /** Attendance records filed against this term dated outside the new range. */
  attendanceOutsideNewRange: number;
  invoices: number;
  enrollments: number;
}
