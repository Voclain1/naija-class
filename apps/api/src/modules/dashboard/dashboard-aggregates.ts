import type { DashboardAttendanceWeekDto } from "@school-kit/types";

import { MS_PER_DAY, toIsoDate, weekStart } from "../../common/dates/week.util.js";

// ---------------------------------------------------------------------------
// Attendance aggregates for the admin dashboard.
//
// The dashboard used to load every attendance record in the 8-week trend
// window (date, status, classArmId) and bucket them in JS. For a big school
// that is students x school-days rows — ~200k at 5,000 students — shipped to
// the API process on the most-viewed page in the app, to produce eight trend
// buckets and today's counts. The service now reads ONE grouped aggregate
// instead (see dashboard.service.ts): one row per ISO week present in the
// window, with today's figures carried as FILTER aggregates on the same
// rows. This module is the pure mapping from those rows to the response
// fields, kept separate so the equivalence with the old row bucketing is
// unit-testable without a database (dashboard-aggregates.spec.ts) as well as
// against real Postgres (dashboard-aggregates.service.spec.ts).
//
// Equivalence notes, because each of these was a semantic of the row code:
// - Weeks are Monday-start UTC. SQL date_trunc('week', date) is the Monday
//   of the ISO week containing the date, which is exactly weekStart() over
//   the @db.Date value; week_start arrives as text (YYYY-MM-DD) so no
//   timezone conversion can shift it on the way in.
// - Since #627 the query is bounded to the selected term's dates on top of
//   the trend window, so a register filed outside the term never appears
//   under its name. Within the term there is no tighter upper bound,
//   preserving the row code's behaviour for future-dated records: one later
//   this week counts in this week's trend bucket, one in a later week
//   produces a row whose week is outside the trend window and is dropped
//   here, exactly as the old bucket map dropped it. Today's counts are
//   date-exact FILTERs, so future records never leak into "today".
// - Only PRESENT counts as present; LATE and EXCUSED count toward
//   totalMarked only, as before.
// - A trend week with no register is totalMarked 0 / percentPresent null
//   (holiday), never 0% — see DashboardAttendanceWeekDto. Today's
//   percentPresent keeps its different, pre-existing rule: 0 when nothing
//   is marked yet today.
// ---------------------------------------------------------------------------

/** One grouped row of the dashboard's attendance aggregate. */
export interface AttendanceWeekAggregateRow {
  /** Monday of the ISO week, YYYY-MM-DD. */
  week_start: string;
  total_marked: number;
  present_count: number;
  /** FILTER aggregates for the exact `today` date; non-zero on at most one row. */
  today_present: number;
  today_absent: number;
  today_total: number;
  /** COUNT(DISTINCT class_arm_id) among today's records. */
  arms_marked_today: number;
}

export interface AttendanceSummary {
  presentCount: number;
  absentCount: number;
  totalMarked: number;
  percentPresent: number;
  armsMarkedTodayCount: number;
  trend: DashboardAttendanceWeekDto[];
}

export function summarizeAttendanceWeeks(
  rows: AttendanceWeekAggregateRow[],
  today: Date,
  trendWeeks: number,
): AttendanceSummary {
  const weeks: string[] = [];
  const buckets = new Map<string, { present: number; total: number }>();
  for (let i = trendWeeks - 1; i >= 0; i--) {
    const key = toIsoDate(weekStart(new Date(today.getTime() - i * 7 * MS_PER_DAY)));
    weeks.push(key);
    buckets.set(key, { present: 0, total: 0 });
  }

  let presentCount = 0;
  let absentCount = 0;
  let totalMarked = 0;
  let armsMarkedTodayCount = 0;

  for (const row of rows) {
    // Today's FILTERs are non-zero only on the row for the week containing
    // today, so summing across rows is exact — including when that week has
    // no records at all and therefore no row, leaving the zeroes.
    presentCount += row.today_present;
    absentCount += row.today_absent;
    totalMarked += row.today_total;
    armsMarkedTodayCount += row.arms_marked_today;

    const bucket = buckets.get(row.week_start);
    if (!bucket) continue; // outside the trend window (future week; defensive otherwise)
    bucket.total += row.total_marked;
    bucket.present += row.present_count;
  }

  return {
    presentCount,
    absentCount,
    totalMarked,
    percentPresent: totalMarked > 0 ? Math.round((presentCount / totalMarked) * 100) : 0,
    armsMarkedTodayCount,
    trend: weeks.map((weekStartKey) => {
      const bucket = buckets.get(weekStartKey)!;
      return {
        weekStart: weekStartKey,
        totalMarked: bucket.total,
        // null, NOT 0, when nothing was marked — a holiday week is not a
        // week of total absence. See DashboardAttendanceWeekDto.
        percentPresent: bucket.total > 0 ? Math.round((bucket.present / bucket.total) * 100) : null,
      };
    }),
  };
}
