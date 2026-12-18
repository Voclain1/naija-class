// Shared attendance helpers — used by BOTH the daily attendance service
// (Phase 2 / Slice 7) and the subject-period attendance service (Slice 8). The
// roster source (Enrollment), the term-by-date resolution, the date parsing, and
// the rate math are identical across the two surfaces; extracting them keeps the
// single source of truth so a fix (e.g. the enrolledAt roster filter) lands in
// one place. Slice 7's 14 integration tests guard this extraction.

import { withTenant } from "@school-kit/db";
import { ValidationError, lagosTodayIso } from "@school-kit/types";

// The tenant-scoped Prisma handle (the `db` passed into withTenant's callback).
export type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

const MS_PER_DAY = 86_400_000;

// The narrow student select both registers + summaries read (id + name parts +
// admission number). Never widens to PII the attendance surfaces don't show.
export const STUDENT_NAME_SELECT = {
  id: true,
  firstName: true,
  middleName: true,
  lastName: true,
  admissionNumber: true,
} as const;

export interface RosterStudent {
  id: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  admissionNumber: string;
}

export function fullName(s: { firstName: string; middleName: string | null; lastName: string }): string {
  return [s.firstName, s.middleName, s.lastName].filter(Boolean).join(" ");
}

// (attended / total) as Int hundredths (8000 = 80.00%). 0 when no records.
export function rateHundredths(attended: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((attended * 10_000) / total);
}

// YYYY-MM-DD (already regex-validated by the DTO) → UTC midnight, matching how
// Prisma reads a @db.Date column back. Keeps day comparisons timezone-free.
export function parseIsoDate(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

// Roster for a register: students ENROLLED in (arm, term) who had joined by
// `date`. enrolledAt is a timestamp; `< nextMidnight` includes same-day joins
// and excludes anyone enrolled after the date (mid-term-join exclusion). Current
// arm only — a transferred student drops from the register but their existing
// records survive in the summary (queried by termId, not current enrollment).
export async function loadRoster(
  db: TenantDb,
  classArmId: string,
  termId: string,
  dateObj: Date,
): Promise<RosterStudent[]> {
  const nextDay = new Date(dateObj.getTime() + MS_PER_DAY);
  const enrollments = await db.enrollment.findMany({
    where: { classArmId, termId, status: "ENROLLED", enrolledAt: { lt: nextDay } },
    select: { studentId: true },
  });
  const studentIds = enrollments.map((e) => e.studentId);
  return db.student.findMany({
    where: { id: { in: studentIds } },
    select: STUDENT_NAME_SELECT,
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
  });
}

// A date may only be marked/read if it falls inside an academic term and is not
// in the future. "Today" is the Africa/Lagos school day, not the UTC day:
// between 00:00 and 01:00 Lagos the UTC date is still yesterday, and the
// Lagos day must not read as a future date (Smart Attendance Phase 2).
// Future Lagos days stay refused — this aligns the boundary, it does not
// weaken it. Both throw 400 (ValidationError). Returns the term id only.
export async function resolveTermForDate(
  db: TenantDb,
  dateObj: Date,
  now: Date = new Date(),
): Promise<{ id: string }> {
  const today = parseIsoDate(lagosTodayIso(now));
  if (dateObj.getTime() > today.getTime()) {
    throw await attendanceDateError(db, dateObj, today);
  }
  const term = await db.term.findFirst({
    where: { startDate: { lte: dateObj }, endDate: { gte: dateObj } },
    select: { id: true },
  });
  if (!term) throw await attendanceDateError(db, dateObj, today);
  return term;
}

// ---------------------------------------------------------------------------
// #627 — coded date errors (additive; #619 overlap: nothing above changes
// shape). resolveTermForDate keeps its signature and its human messages, but
// the ValidationError now carries a stable sub-code plus details naming the
// nearest term(s), so the register UI can say WHY a date cannot be marked
// and what to do next instead of one generic "not within any term".
// ---------------------------------------------------------------------------

export type AttendanceDateErrorCode =
  | "FUTURE_DATE"
  | "IN_FUTURE_TERM"
  | "BEFORE_FIRST_TERM"
  | "BETWEEN_TERMS"
  | "AFTER_LAST_TERM"
  | "NO_TERMS_CONFIGURED";

export interface AttendanceTermRef {
  id: string;
  name: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  isCurrent: boolean;
  academicYearId: string;
}

export interface AttendanceDateErrorDetails {
  code: AttendanceDateErrorCode;
  date: string; // YYYY-MM-DD requested
  today: string; // YYYY-MM-DD (UTC, matching resolveTermForDate)
  nearestTerm: AttendanceTermRef | null;
  previousTerm: AttendanceTermRef | null;
  nextTerm: AttendanceTermRef | null;
  currentTerm: AttendanceTermRef | null;
  /** Set when the current term has ended and a next term exists but students
   *  have not been rolled over / it has not been made current. */
  rollover: { sourceTermId: string; targetTermId: string; href: string } | null;
}

const TERM_REF_SELECT = {
  id: true,
  name: true,
  startDate: true,
  endDate: true,
  isCurrent: true,
  academicYearId: true,
} as const;

type TermRefRow = {
  id: string;
  name: string;
  startDate: Date;
  endDate: Date;
  isCurrent: boolean;
  academicYearId: string;
};

function toTermRef(row: TermRefRow | null): AttendanceTermRef | null {
  return row
    ? {
        id: row.id,
        name: row.name,
        startDate: row.startDate.toISOString().slice(0, 10),
        endDate: row.endDate.toISOString().slice(0, 10),
        isCurrent: row.isCurrent,
        academicYearId: row.academicYearId,
      }
    : null;
}

/** Pure classification, exported for unit tests. `containingTerm` is a term
 *  whose range includes the date (only consulted for future dates, where the
 *  date is unmarkable despite sitting inside a future term). */
export function classifyAttendanceDate(input: {
  date: string;
  today: string;
  containingTerm: AttendanceTermRef | null;
  previousTerm: AttendanceTermRef | null;
  nextTerm: AttendanceTermRef | null;
  currentTerm: AttendanceTermRef | null;
}): AttendanceDateErrorDetails {
  const { date, today, containingTerm, previousTerm, nextTerm, currentTerm } = input;
  let code: AttendanceDateErrorCode;
  let nearestTerm: AttendanceTermRef | null;
  if (date > today) {
    code = containingTerm && containingTerm.startDate > today ? "IN_FUTURE_TERM" : "FUTURE_DATE";
    nearestTerm = containingTerm ?? nextTerm ?? previousTerm;
  } else if (!previousTerm && !nextTerm && !containingTerm) {
    code = "NO_TERMS_CONFIGURED";
    nearestTerm = null;
  } else if (!previousTerm) {
    code = "BEFORE_FIRST_TERM";
    nearestTerm = nextTerm;
  } else if (!nextTerm) {
    code = "AFTER_LAST_TERM";
    nearestTerm = previousTerm;
  } else {
    code = "BETWEEN_TERMS";
    nearestTerm = nextTerm;
  }
  const rollover =
    currentTerm && nextTerm && currentTerm.endDate < date && nextTerm.id !== currentTerm.id
      ? {
          sourceTermId: currentTerm.id,
          targetTermId: nextTerm.id,
          href: `/enrollments/promote?sourceTermId=${encodeURIComponent(currentTerm.id)}&targetTermId=${encodeURIComponent(nextTerm.id)}`,
        }
      : null;
  return { code, date, today, nearestTerm, previousTerm, nextTerm, currentTerm, rollover };
}

async function attendanceDateError(db: TenantDb, dateObj: Date, today: Date): Promise<ValidationError> {
  const [containing, previous, next, current] = await Promise.all([
    db.term.findFirst({
      where: { startDate: { lte: dateObj }, endDate: { gte: dateObj } },
      select: TERM_REF_SELECT,
    }),
    db.term.findFirst({
      where: { endDate: { lt: dateObj } },
      orderBy: { endDate: "desc" },
      select: TERM_REF_SELECT,
    }),
    db.term.findFirst({
      where: { startDate: { gt: dateObj } },
      orderBy: { startDate: "asc" },
      select: TERM_REF_SELECT,
    }),
    db.term.findFirst({ where: { isCurrent: true }, select: TERM_REF_SELECT }),
  ]);
  const details = classifyAttendanceDate({
    date: dateObj.toISOString().slice(0, 10),
    today: today.toISOString().slice(0, 10),
    containingTerm: toTermRef(containing),
    previousTerm: toTermRef(previous),
    nextTerm: toTermRef(next),
    currentTerm: toTermRef(current),
  });
  // Messages unchanged from the pre-#627 strings so existing copy/tests that
  // match on them keep working; the code + details carry the new precision.
  const message =
    details.code === "FUTURE_DATE" || details.code === "IN_FUTURE_TERM"
      ? "Cannot record attendance for a future date."
      : "Date is not within any academic term.";
  return new ValidationError(details.code, message, details);
}
