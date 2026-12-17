import type { withTenant } from "@school-kit/db";
import { formatCalendarDate, TERM_HEALTH_HREFS, type TermHealthSignalCode, type TermHealthSignalDto, type TermHealthTermRefDto } from "@school-kit/types";

// Phase 8 / CP2 — term health signals (docs/modules/phase-8.md §16 D32).
//
// ONE raw query, taking the CALLER'S tenant transaction handle. Two callers:
//   * CompletenessService (the report);
//   * DashboardService (§16 Q33's alert), which runs every read inside exactly
//     ONE transaction — dashboard-transaction.spec.ts gates that, because a
//     second pooled connection once deadlocked production. So this must never
//     open its own withTenant, and must stay a single round trip.
//
// Runs inside withTenant, so RLS applies; every subquery ALSO filters school_id
// explicitly (CLAUDE.md raw-SQL rule — belt and braces).
//
// Two kinds of signal, deliberately:
//   * about the SCHOOL'S CURRENT TERM, whichever term is being viewed —
//     NO_CURRENT_TERM, CURRENT_TERM_ENDED, CURRENT_TERM_ENDING_SOON
//     (ends within ENDING_SOON_DAYS, #627), NEXT_TERM_NOT_CURRENT. A stale
//     "current" term breaks attendance, invoicing and the dashboard for every
//     view, so it is shown even when browsing a past term.
//   * about the SELECTED term (the current one by default) — enrollment and
//     teacher coverage for the arms that have students in it.

type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

/** #627: warn this many days before the current term ends, while there is
 *  still time to roll students over and make the next term current. */
export const TERM_ENDING_SOON_DAYS = 14;

interface TermRefRow {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
  academic_year_id: string;
}

interface HealthRow {
  has_current: number;
  current_ended: boolean | null;
  current_end: string | null;
  /** (current end_date - today) in whole days; negative once ended. */
  days_until_end: number | null;
  current_term: TermRefRow | null;
  next_term: TermRefRow | null;
  selected_term: TermRefRow | null;
  previous_term: TermRefRow | null;
  later_term_exists: boolean;
  has_selected: number;
  active_students: number;
  enrolled: number;
  prev_enrolled: number;
  arms_no_form: string[];
  arms_no_subject: string[];
}

const HEALTH_SQL = `
WITH cur AS (
  SELECT id, name, start_date, end_date, academic_year_id
  FROM terms WHERE school_id = $1 AND is_current LIMIT 1
),
sel AS (
  SELECT t.id, t.name, t.start_date, t.end_date, t.academic_year_id
  FROM terms t
  WHERE t.school_id = $1 AND t.id = COALESCE($2::text, (SELECT id FROM cur))
),
prev AS (
  SELECT p.id, p.name, p.start_date, p.end_date, p.academic_year_id
  FROM terms p, sel
  WHERE p.school_id = $1 AND p.end_date < sel.start_date
  ORDER BY p.end_date DESC
  LIMIT 1
),
nxt AS (
  SELECT n.id, n.name, n.start_date, n.end_date, n.academic_year_id
  FROM terms n, cur
  WHERE n.school_id = $1 AND n.start_date > cur.end_date
  ORDER BY n.start_date ASC
  LIMIT 1
),
enr AS (
  SELECT e.class_arm_id, count(*) AS n
  FROM enrollments e, sel
  WHERE e.school_id = $1 AND e.term_id = sel.id AND e.status = 'ENROLLED'
  GROUP BY e.class_arm_id
)
SELECT
  (SELECT count(*) FROM cur)::int                                             AS has_current,
  (SELECT end_date < $3::date FROM cur)                                       AS current_ended,
  (SELECT end_date::text FROM cur)                                            AS current_end,
  (SELECT (end_date - $3::date)::int FROM cur)                                AS days_until_end,
  (SELECT json_build_object('id', id, 'name', name, 'start_date', start_date::text,
           'end_date', end_date::text, 'academic_year_id', academic_year_id) FROM cur) AS current_term,
  (SELECT json_build_object('id', id, 'name', name, 'start_date', start_date::text,
           'end_date', end_date::text, 'academic_year_id', academic_year_id) FROM nxt) AS next_term,
  (SELECT json_build_object('id', id, 'name', name, 'start_date', start_date::text,
           'end_date', end_date::text, 'academic_year_id', academic_year_id) FROM sel) AS selected_term,
  (SELECT json_build_object('id', id, 'name', name, 'start_date', start_date::text,
           'end_date', end_date::text, 'academic_year_id', academic_year_id) FROM prev) AS previous_term,
  EXISTS (SELECT 1 FROM terms t, cur WHERE t.school_id = $1 AND t.start_date > cur.end_date) AS later_term_exists,
  (SELECT count(*) FROM sel)::int                                             AS has_selected,
  (SELECT count(*) FROM students WHERE school_id = $1 AND status = 'ACTIVE')::int AS active_students,
  (SELECT COALESCE(sum(n), 0) FROM enr)::int                                  AS enrolled,
  (SELECT count(*) FROM enrollments e, prev
     WHERE e.school_id = $1 AND e.term_id = prev.id AND e.status = 'ENROLLED')::int AS prev_enrolled,
  (SELECT COALESCE(json_agg(a.name ORDER BY a.name), '[]'::json)
     FROM enr JOIN class_arms a ON a.id = enr.class_arm_id AND a.school_id = $1
     WHERE a.class_teacher_id IS NULL)                                        AS arms_no_form,
  (SELECT COALESCE(json_agg(a.name ORDER BY a.name), '[]'::json)
     FROM enr JOIN class_arms a ON a.id = enr.class_arm_id AND a.school_id = $1, sel
     WHERE NOT EXISTS (
       SELECT 1 FROM teacher_assignments ta
       WHERE ta.school_id = $1 AND ta.class_arm_id = a.id AND ta.is_active
         AND (ta.term_id = sel.id OR (ta.term_id IS NULL AND ta.academic_year_id = sel.academic_year_id))
     ))                                                                       AS arms_no_subject
`;

function toRef(row: TermRefRow | null): TermHealthTermRefDto | null {
  return row
    ? { id: row.id, name: row.name, startDate: row.start_date, endDate: row.end_date, academicYearId: row.academic_year_id }
    : null;
}

function signal(
  code: TermHealthSignalCode,
  message: string,
  arms: string[] = [],
  extra: Partial<Omit<TermHealthSignalDto, "code" | "message" | "arms">> = {},
): TermHealthSignalDto {
  return { code, message, href: TERM_HEALTH_HREFS[code], arms, ...extra };
}

/** The rollover screen pre-filled with the exact source/target terms. */
export function promoteHref(sourceTermId: string, targetTermId: string): string {
  return `/enrollments/promote?sourceTermId=${encodeURIComponent(sourceTermId)}&targetTermId=${encodeURIComponent(targetTermId)}`;
}

/**
 * @param termId the term being viewed; null → the school's current term
 * @param today  YYYY-MM-DD in Lagos
 */
export async function computeTermHealth(
  db: TenantDb,
  schoolId: string,
  termId: string | null,
  today: string,
): Promise<TermHealthSignalDto[]> {
  const [r] = await db.$queryRawUnsafe<HealthRow[]>(HEALTH_SQL, schoolId, termId, today);
  const out: TermHealthSignalDto[] = [];

  const currentTerm = toRef(r.current_term);
  const nextTerm = toRef(r.next_term);
  const daysUntilEnd = r.days_until_end;
  const lifecycle = {
    term: currentTerm,
    nextTerm,
    daysUntilEnd: daysUntilEnd !== null && daysUntilEnd >= 0 ? daysUntilEnd : null,
    daysSinceEnd: daysUntilEnd !== null && daysUntilEnd < 0 ? -daysUntilEnd : null,
  };

  if (r.has_current === 0) {
    out.push(signal("NO_CURRENT_TERM", "No term is set as current, so registers, invoices and the dashboard have no term to work in.", [], lifecycle));
  } else if (r.current_ended) {
    out.push(
      signal(
        "CURRENT_TERM_ENDED",
        `The current term${currentTerm ? ` (${currentTerm.name})` : ""} ended on ${formatCalendarDate(r.current_end!)}. Registers and scores are still being filed against a finished term.`,
        [],
        {
          ...lifecycle,
          // With a next term ready, the fix is the rollover itself; without
          // one, the admin must create it / correct the dates in Settings.
          ...(currentTerm && nextTerm ? { href: promoteHref(currentTerm.id, nextTerm.id) } : {}),
        },
      ),
    );
    if (r.later_term_exists) {
      out.push(
        signal(
          "NEXT_TERM_NOT_CURRENT",
          `${nextTerm ? `${nextTerm.name} already exists` : "A later term already exists"} but hasn't been made the current term.`,
          [],
          lifecycle,
        ),
      );
    }
  } else if (
    daysUntilEnd !== null &&
    daysUntilEnd >= 0 &&
    daysUntilEnd <= TERM_ENDING_SOON_DAYS &&
    currentTerm !== null &&
    currentTerm.startDate <= today
  ) {
    out.push(
      signal(
        "CURRENT_TERM_ENDING_SOON",
        daysUntilEnd === 0
          ? `${currentTerm.name} ends today (${formatCalendarDate(currentTerm.endDate)}). Roll students into the next term and make it current when you are ready — nothing moves automatically.`
          : `${currentTerm.name} ends in ${daysUntilEnd} day${daysUntilEnd === 1 ? "" : "s"} (${formatCalendarDate(currentTerm.endDate)}). Roll students into the next term and make it current when you are ready — nothing moves automatically.`,
        [],
        {
          ...lifecycle,
          ...(nextTerm
            ? { href: promoteHref(currentTerm.id, nextTerm.id) }
            : { href: "/settings/academic" }),
        },
      ),
    );
  }

  if (r.has_selected > 0) {
    if (r.active_students > 0 && r.enrolled === 0) {
      out.push(
        r.prev_enrolled > 0
          ? signal(
              "ENROLLMENT_NOT_ROLLED_OVER",
              `Students were enrolled last term (${r.prev_enrolled}) but no one is enrolled in this term, so class registers and gradebooks are empty.`,
              [],
              {
                term: toRef(r.selected_term),
                previousTerm: toRef(r.previous_term),
                ...(r.previous_term && r.selected_term
                  ? { href: promoteHref(r.previous_term.id, r.selected_term.id) }
                  : {}),
              },
            )
          : signal(
              "NO_ENROLLMENT_THIS_TERM",
              "The school has students, but none are enrolled in this term, so class registers and gradebooks are empty.",
              [],
              { term: toRef(r.selected_term), previousTerm: toRef(r.previous_term) },
            ),
      );
    }
    if (r.arms_no_form.length > 0) {
      out.push(
        signal(
          "ARMS_WITHOUT_FORM_TEACHER",
          `${r.arms_no_form.length} class${r.arms_no_form.length === 1 ? " has" : "es have"} students but no form teacher, so no teacher can take the daily register.`,
          r.arms_no_form,
        ),
      );
    }
    if (r.arms_no_subject.length > 0) {
      out.push(
        signal(
          "ARMS_WITHOUT_SUBJECT_TEACHERS",
          `${r.arms_no_subject.length} class${r.arms_no_subject.length === 1 ? " has" : "es have"} students but no subject teacher assigned this term, so no teacher can enter scores.`,
          r.arms_no_subject,
        ),
      );
    }
  }

  return out;
}
