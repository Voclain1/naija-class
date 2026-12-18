import type { AcademicReportDto, AdminDashboardDto, AttendanceReportDto, CbtResultsDto, CbtSittingSummaryDto } from "@school-kit/types";

import { safeLabel } from "./resolve.js";

// ---------------------------------------------------------------------------
// What the model may be told about the school's finances, attendance, results
// and exams (docs/modules/assistant-insights.md). Pure functions over the
// existing, already-authorised report DTOs.
//
// THE RULE (CLAUDE.md, "Labels and counts only"): the model receives class
// labels, counts and whole-number percentages. Never a name, an admission
// number, an id, a contact, or an amount of money (kobo or naira). The full
// figures are shown to the PERSON in a card the browser fills from its own
// permission-checked endpoints.
//
// Small groups are suppressed: an average over fewer than MIN_GROUP students
// is not reported, because one child's result would be the class "average".
// ---------------------------------------------------------------------------

export const MIN_GROUP = 5;
const MAX_CLASSES = 8;
const pct = (hundredths: number) => Math.round(hundredths / 100);

/**
 * How many students are in each class level and class arm this term. Used ONLY to decide what to leave out; it is
 * never sent on. A class or level below MIN_GROUP gets no statistic of any kind, and a count that is 1 to 4 is
 * reported as a band, never a number, so that a single child's status cannot be read off a summary.
 */
export interface GroupSizes {
  total: number;
  levels: ReadonlyMap<string, number>;
  arms: ReadonlyMap<string, number>;
}

export const FEW = `fewer than ${MIN_GROUP}` as const;
export type CountOrFew = number | typeof FEW;
/** 0 stays 0 (nothing to infer), 1..MIN_GROUP-1 becomes "fewer than 5", the rest is exact. */
export const band = (n: number): CountOrFew => (n > 0 && n < MIN_GROUP ? FEW : n);
const big = (sizes: ReadonlyMap<string, number>, id: string) => (sizes.get(id) ?? 0) >= MIN_GROUP;

export interface FinanceSummary {
  collectionPercent: number | null;
  debtorCount: CountOrFew | null;
  lowestCollectingClasses: Array<{ class: string; collectedPercent: number }>;
  note?: string;
}

/**
 * Collection rate and debtor count for a term; money amounts are left out on purpose. A level with fewer than
 * MIN_GROUP students is not listed (its percentage would be one family's payment), and a school with fewer than
 * MIN_GROUP students gets no figures at all.
 */
export function financeSummary(d: AdminDashboardDto, sizes: GroupSizes): FinanceSummary {
  if (sizes.total < MIN_GROUP) {
    return { collectionPercent: null, debtorCount: null, lowestCollectingClasses: [], note: `fewer than ${MIN_GROUP} students are enrolled, so no figures are shown` };
  }
  // Finance visibility: figures are null when the viewer may not see them.
  // The tool gate already requires finance.dashboard.read, so this is the
  // belt to that braces — never invent a percent from a hidden figure.
  if (!d.fees || !d.outstanding) {
    return { collectionPercent: null, debtorCount: null, lowestCollectingClasses: [], note: "finance figures are not enabled for your role" };
  }
  const billed = d.collectionByGroup.filter((g) => g.billed > 0 && g.groupId !== "unassigned" && big(sizes.levels, g.groupId));
  return {
    collectionPercent: Math.max(0, Math.min(100, Math.round(d.fees.percent))),
    debtorCount: band(d.outstanding.debtorCount),
    lowestCollectingClasses: [...billed]
      .sort((a, b) => a.percent - b.percent || a.label.localeCompare(b.label))
      .slice(0, 5)
      .map((g) => ({ class: safeLabel(g.label), collectedPercent: Math.round(g.percent) })),
    note: "Levels with fewer than 5 students are not listed.",
  };
}

export type Trend = "improving" | "steady" | "declining" | "not enough data";

/** Last two marked weeks against the two before, weighted by registers marked. 2 points either way is a change. */
export function attendanceTrend(report: Pick<AttendanceReportDto, "weeks" | "classes">): Trend {
  const byWeek = new Map<string, { sum: number; n: number }>();
  for (const c of report.classes) {
    for (const w of c.weeks) {
      if (w.rateHundredths === null || w.recordsMarked === 0) continue;
      const cur = byWeek.get(w.weekStart) ?? { sum: 0, n: 0 };
      cur.sum += w.rateHundredths * w.recordsMarked;
      cur.n += w.recordsMarked;
      byWeek.set(w.weekStart, cur);
    }
  }
  const weeks = report.weeks.filter((w) => byWeek.has(w));
  if (weeks.length < 3) return "not enough data";
  const rate = (ws: string[]) => {
    const t = ws.reduce((a, w) => ({ sum: a.sum + byWeek.get(w)!.sum, n: a.n + byWeek.get(w)!.n }), { sum: 0, n: 0 });
    return t.sum / t.n / 100;
  };
  const recent = weeks.slice(-2);
  const before = weeks.slice(-4, -2);
  if (before.length === 0) return "not enough data";
  const diff = rate(recent) - rate(before);
  return diff >= 2 ? "improving" : diff <= -2 ? "declining" : "steady";
}

export interface AttendanceSummary {
  termRatePercent: number | null;
  trend: Trend;
  lowestClasses: Array<{ class: string; ratePercent: number }>;
  studentsBelowThreshold: CountOrFew | null;
  thresholdPercent: number;
  classesWithMissingRegisters: number;
}

export function attendanceSummary(r: AttendanceReportDto, sizes: GroupSizes): AttendanceSummary {
  if (sizes.total < MIN_GROUP) {
    return { termRatePercent: null, trend: "not enough data", lowestClasses: [], studentsBelowThreshold: null, thresholdPercent: r.thresholdPercent, classesWithMissingRegisters: 0 };
  }
  // Only classes of MIN_GROUP or more are listed, and only they feed the term rate and the trend.
  const own = { ...r, classes: r.classes.filter((c) => big(sizes.arms, c.groupId)) };
  const rated = own.classes.filter((c) => c.termRateHundredths !== null);
  const total = rated.reduce((a, c) => a + c.weeks.reduce((x, w) => x + w.recordsMarked, 0), 0);
  const weighted = rated.reduce((a, c) => a + c.termRateHundredths! * c.weeks.reduce((x, w) => x + w.recordsMarked, 0), 0);
  return {
    termRatePercent: total > 0 ? pct(weighted / total) : null,
    trend: attendanceTrend(own),
    lowestClasses: [...rated]
      .sort((a, b) => a.termRateHundredths! - b.termRateHundredths!)
      .slice(0, 5)
      .map((c) => ({ class: safeLabel(c.label), ratePercent: pct(c.termRateHundredths!) })),
    // A COUNT: the students themselves are shown to the person, never to the model.
    studentsBelowThreshold: band(r.chronicAbsence.length),
    thresholdPercent: r.thresholdPercent,
    // Classes, not students; a class below the minimum is not counted so a one-child class is not identifiable.
    classesWithMissingRegisters: r.missingRegisters.filter((m) => big(sizes.arms, m.groupId)).length,
  };
}

export interface AcademicSummary {
  classes: Array<{ class: string; averagePercent: number | null; changeSinceLastTerm: number | null; resultsReleased: CountOrFew; note?: string }>;
  weakestSubjects: Array<{ subject: string; averagePercent: number }>;
  note: string;
}

export function academicSummary(r: AcademicReportDto): AcademicSummary {
  const classes = [...r.classes]
    .sort((a, b) => (a.averageHundredths ?? 1e9) - (b.averageHundredths ?? 1e9))
    .slice(0, MAX_CLASSES)
    .map((c) => {
      const enough = c.releasedCount >= MIN_GROUP && c.averageHundredths !== null;
      return {
        class: safeLabel(c.label),
        averagePercent: enough ? pct(c.averageHundredths!) : null,
        changeSinceLastTerm: enough && c.changeHundredths !== null ? pct(c.changeHundredths) : null,
        resultsReleased: band(c.releasedCount),
        ...(enough ? {} : { note: `fewer than ${MIN_GROUP} released results, so no average is shown` }),
      };
    });
  const names = new Map(r.subjects.map((s) => [s.subjectId, s.subjectName]));
  const bySubject = new Map<string, { sum: number; n: number }>();
  for (const cell of r.cells) {
    if (cell.studentCount < MIN_GROUP) continue;
    const cur = bySubject.get(cell.subjectId) ?? { sum: 0, n: 0 };
    cur.sum += cell.averageHundredths * cell.studentCount;
    cur.n += cell.studentCount;
    bySubject.set(cell.subjectId, cur);
  }
  const weakestSubjects = [...bySubject.entries()]
    .filter(([, v]) => v.n >= MIN_GROUP)
    .map(([id, v]) => ({ subject: safeLabel(names.get(id) ?? "Subject"), averagePercent: pct(v.sum / v.n) }))
    .sort((a, b) => a.averagePercent - b.averagePercent)
    .slice(0, 3);
  return { classes, weakestSubjects, note: "Only RELEASED report cards count. Averages are class-level; no student is named." };
}

export interface ExamStatus {
  exams: Array<{
    subject: string;
    level: string;
    state: string;
    candidates: CountOrFew;
    /** Not signed in on any computer yet, still sitting, and submitted: three different things. null = not available. */
    notStarted: CountOrFew | null;
    currentlySitting: CountOrFew | null;
    submitted: CountOrFew | null;
    needingAComputerChoice: CountOrFew | null;
    readyForGradebook: CountOrFew | null;
    note?: string;
  }>;
  note: string;
}

/**
 * Counts by what each candidate has actually done: no attempt on any computer (not started), an attempt with nothing
 * submitted (sitting now, or stopped without submitting: the exam is still open), and a submitted attempt. A paper
 * of fewer than MIN_GROUP candidates gets no breakdown. When exactly one of the three counts is a "fewer than 5" band
 * the smallest remaining exact count is banded too, so the band cannot be recovered by subtraction.
 */
export function examStatus(items: Array<{ summary: Pick<CbtSittingSummaryDto, "subjectName" | "classLevelName" | "status" | "candidateCount">; results: CbtResultsDto | null }>): ExamStatus {
  return {
    exams: items.slice(0, 5).map(({ summary, results }) => {
      const base = { subject: safeLabel(summary.subjectName), level: safeLabel(summary.classLevelName), state: summary.status.toLowerCase(), candidates: band(summary.candidateCount) };
      const none = { notStarted: null, currentlySitting: null, submitted: null, needingAComputerChoice: null, readyForGradebook: null };
      if (summary.candidateCount < MIN_GROUP) return { ...base, ...none, note: `fewer than ${MIN_GROUP} candidates, so no breakdown is shown` };
      if (!results) return { ...base, ...none, note: "progress is not available right now" };
      const rows = results.rows;
      const submitted = rows.filter((r) => r.attempts.some((a) => a.submittedAt !== null)).length;
      const sitting = rows.filter((r) => r.attempts.length > 0 && !r.attempts.some((a) => a.submittedAt !== null)).length;
      // Candidates on the register with no attempt anywhere; the register is the denominator, not the attempts.
      const notStarted = Math.max(0, summary.candidateCount - submitted - sitting);
      const counts = [notStarted, sitting, submitted];
      const smalls = counts.filter((n) => n > 0 && n < MIN_GROUP).length;
      const hideNext = smalls === 1 ? counts.map((n, i) => ({ n, i })).filter((x) => x.n >= MIN_GROUP).sort((a, b) => a.n - b.n)[0]?.i : -1;
      const show = (n: number, i: number): CountOrFew => (i === hideNext ? FEW : band(n));
      return {
        ...base,
        notStarted: show(notStarted, 0),
        currentlySitting: show(sitting, 1),
        submitted: show(submitted, 2),
        needingAComputerChoice: band(rows.filter((r) => r.needsChoice).length),
        readyForGradebook: band(rows.filter((r) => r.total !== null).length),
      };
    }),
    note: "Counts only. 'Currently sitting' means an attempt exists with nothing submitted yet; it includes anyone whose computer stopped. The teacher sees names and marks on the exam's own pages.",
  };
}
