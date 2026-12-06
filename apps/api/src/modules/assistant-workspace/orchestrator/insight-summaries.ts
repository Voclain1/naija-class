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

export interface FinanceSummary {
  collectionPercent: number;
  debtorCount: number;
  lowestCollectingClasses: Array<{ class: string; collectedPercent: number }>;
}

/** Collection rate and debtor count for a term; money amounts are left out on purpose. */
export function financeSummary(d: AdminDashboardDto): FinanceSummary {
  const billed = d.collectionByGroup.filter((g) => g.billed > 0);
  return {
    collectionPercent: Math.max(0, Math.min(100, Math.round(d.fees.percent))),
    debtorCount: d.outstanding.debtorCount,
    lowestCollectingClasses: [...billed]
      .sort((a, b) => a.percent - b.percent || a.label.localeCompare(b.label))
      .slice(0, 5)
      .map((g) => ({ class: safeLabel(g.label), collectedPercent: Math.round(g.percent) })),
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
  studentsBelowThreshold: number;
  thresholdPercent: number;
  classesWithMissingRegisters: number;
}

export function attendanceSummary(r: AttendanceReportDto): AttendanceSummary {
  const rated = r.classes.filter((c) => c.termRateHundredths !== null);
  const total = rated.reduce((a, c) => a + c.weeks.reduce((x, w) => x + w.recordsMarked, 0), 0);
  const weighted = rated.reduce((a, c) => a + c.termRateHundredths! * c.weeks.reduce((x, w) => x + w.recordsMarked, 0), 0);
  return {
    termRatePercent: total > 0 ? pct(weighted / total) : null,
    trend: attendanceTrend(r),
    lowestClasses: [...rated]
      .sort((a, b) => a.termRateHundredths! - b.termRateHundredths!)
      .slice(0, 5)
      .map((c) => ({ class: safeLabel(c.label), ratePercent: pct(c.termRateHundredths!) })),
    // A COUNT: the students themselves are shown to the person, never to the model.
    studentsBelowThreshold: r.chronicAbsence.length,
    thresholdPercent: r.thresholdPercent,
    classesWithMissingRegisters: r.missingRegisters.length,
  };
}

export interface AcademicSummary {
  classes: Array<{ class: string; averagePercent: number | null; changeSinceLastTerm: number | null; resultsReleased: number; note?: string }>;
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
        resultsReleased: c.releasedCount,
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
    students: number;
    finished: number;
    notFinished: number;
    needingAComputerChoice: number;
    readyForGradebook: number;
  }>;
  note: string;
}

export function examStatus(items: Array<{ summary: Pick<CbtSittingSummaryDto, "subjectName" | "classLevelName" | "status" | "candidateCount">; results: CbtResultsDto | null }>): ExamStatus {
  return {
    exams: items.slice(0, 5).map(({ summary, results }) => {
      const rows = results?.rows ?? [];
      const finished = rows.filter((r) => r.attempts.some((a) => a.submittedAt !== null)).length;
      const started = rows.filter((r) => r.attempts.length > 0).length;
      return {
        subject: safeLabel(summary.subjectName),
        level: safeLabel(summary.classLevelName),
        state: summary.status.toLowerCase(),
        students: summary.candidateCount,
        finished,
        notFinished: Math.max(0, started - finished),
        needingAComputerChoice: rows.filter((r) => r.needsChoice).length,
        readyForGradebook: rows.filter((r) => r.total !== null).length,
      };
    }),
    note: "Counts only. The teacher sees names and marks on the exam's own pages.",
  };
}
