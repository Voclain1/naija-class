import { describe, expect, it } from "vitest";

import type { InvoiceStatus } from "@school-kit/db";

import { MS_PER_DAY, toIsoDate, weekStart } from "../../common/dates/week.util.js";
import {
  buildCollectionByGroup,
  buildCollectionByGroupFromAggregates,
  type CollectionGroupAggregateRow,
} from "../finance/collection-by-group.js";
import {
  BILLED_EXCLUDED_STATUSES,
  OUTSTANDING_STATUSES,
  buildFinanceTotalsFromRows,
  buildFinanceTotalsFromStatusGroups,
  type InvoiceStatusGroup,
} from "../finance/finance-totals.js";
import {
  summarizeAttendanceWeeks,
  type AttendanceWeekAggregateRow,
} from "./dashboard-aggregates.js";

// ---------------------------------------------------------------------------
// Equivalence gate (pure half) for the dashboard aggregate slice.
//
// The dashboard used to load the term's enrollments, its billed invoices and
// eight weeks of attendance rows and group them in JS. It now reads bounded
// SQL aggregates. The SQL half of the equivalence — that the queries really
// produce these group rows, tenant-scoped, against real Postgres — is
// dashboard-aggregates.service.spec.ts. This file pins the mapping half:
// given group rows that faithfully summarise a row set, the aggregate
// mappers must reproduce the old row builders figure for figure.
//
// The group rows here are derived from the fixtures by test-local grouping
// code that mirrors the SQL's GROUP BY keys, never by calling the mappers
// under test, so a shared bug cannot make both sides agree.
// ---------------------------------------------------------------------------

// Deterministic PRNG so the large fixtures are identical on every run.
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

interface InvoiceRow {
  studentId: string;
  status: InvoiceStatus;
  totalDue: number;
  totalPaid: number;
}

const ALL_STATUSES: InvoiceStatus[] = [
  "DRAFT",
  "ISSUED",
  "PARTIALLY_PAID",
  "PAID",
  "OVERDUE",
  "CANCELLED",
  "REFUNDED",
];

function billedRows(rows: InvoiceRow[]): InvoiceRow[] {
  const excluded = new Set<InvoiceStatus>(BILLED_EXCLUDED_STATUSES);
  return rows.filter((row) => !excluded.has(row.status));
}

/** Mirrors `GROUP BY status` over the billed set. */
function statusGroups(rows: InvoiceRow[]): InvoiceStatusGroup[] {
  const groups = new Map<InvoiceStatus, InvoiceStatusGroup>();
  for (const row of billedRows(rows)) {
    const group = groups.get(row.status) ?? {
      status: row.status,
      invoiceCount: 0,
      totalDue: 0,
      totalPaid: 0,
    };
    group.invoiceCount += 1;
    group.totalDue += row.totalDue;
    group.totalPaid += row.totalPaid;
    groups.set(row.status, group);
  }
  return [...groups.values()];
}

/** Mirrors COUNT(DISTINCT student_id) over the outstanding set. */
function debtorCount(rows: InvoiceRow[]): number {
  const outstanding = new Set<InvoiceStatus>(OUTSTANDING_STATUSES);
  return new Set(
    rows.filter((row) => outstanding.has(row.status)).map((row) => row.studentId),
  ).size;
}

describe("buildFinanceTotalsFromStatusGroups vs buildFinanceTotalsFromRows", () => {
  it("agrees on a hand-built fixture covering every status and supplementary invoices", () => {
    const rows: InvoiceRow[] = [
      { studentId: "a", status: "ISSUED", totalDue: 100_000, totalPaid: 0 },
      { studentId: "b", status: "PARTIALLY_PAID", totalDue: 200_000, totalPaid: 75_000 },
      { studentId: "c", status: "OVERDUE", totalDue: 50_000, totalPaid: 10_000 },
      { studentId: "d", status: "PAID", totalDue: 300_000, totalPaid: 300_000 },
      { studentId: "e", status: "REFUNDED", totalDue: 40_000, totalPaid: 0 },
      { studentId: "f", status: "DRAFT", totalDue: 999_000, totalPaid: 0 },
      { studentId: "g", status: "CANCELLED", totalDue: 888_000, totalPaid: 0 },
      // One student, term invoice + supplementary, both owing: one debtor.
      { studentId: "h", status: "PARTIALLY_PAID", totalDue: 60_000, totalPaid: 20_000 },
      { studentId: "h", status: "ISSUED", totalDue: 7_000, totalPaid: 0 },
      // Overpaid and zero-due rows: percent and outstanding must not clamp.
      { studentId: "i", status: "PAID", totalDue: 10_000, totalPaid: 12_000 },
      { studentId: "j", status: "ISSUED", totalDue: 0, totalPaid: 0 },
    ];

    expect(buildFinanceTotalsFromStatusGroups(statusGroups(rows), debtorCount(rows))).toEqual(
      buildFinanceTotalsFromRows(billedRows(rows)),
    );
  });

  it("agrees on a large deterministic fixture", () => {
    const rand = lcg(42);
    const rows: InvoiceRow[] = Array.from({ length: 5_000 }, () => {
      const totalDue = Math.floor(rand() * 500_000);
      return {
        studentId: `student-${Math.floor(rand() * 800)}`,
        status: ALL_STATUSES[Math.floor(rand() * ALL_STATUSES.length)]!,
        totalDue,
        totalPaid: Math.floor(rand() * (totalDue + 1)),
      };
    });

    expect(buildFinanceTotalsFromStatusGroups(statusGroups(rows), debtorCount(rows))).toEqual(
      buildFinanceTotalsFromRows(billedRows(rows)),
    );
  });

  it("zeroes on no groups, like the row builder on no rows", () => {
    expect(buildFinanceTotalsFromStatusGroups([], 0)).toEqual(buildFinanceTotalsFromRows([]));
    expect(buildFinanceTotalsFromStatusGroups([], 0).collectionRatePercent).toBe(0);
  });
});

interface EnrollmentRow {
  studentId: string;
  classArm: { classLevel: { id: string; name: string; orderIndex: number } };
}

/** Mirrors the SQL join aggregate: billed invoices grouped by enrolled level. */
function collectionAggregateRows(
  enrollments: EnrollmentRow[],
  invoices: Array<{ studentId: string; totalDue: number; totalPaid: number }>,
): CollectionGroupAggregateRow[] {
  const levelByStudent = new Map(enrollments.map((e) => [e.studentId, e.classArm.classLevel]));
  const groups = new Map<string, CollectionGroupAggregateRow>();
  for (const invoice of invoices) {
    const level = levelByStudent.get(invoice.studentId) ?? null;
    const key = level?.id ?? "unassigned";
    const group = groups.get(key) ?? {
      groupId: level?.id ?? null,
      label: level?.name ?? null,
      orderIndex: level?.orderIndex ?? null,
      billed: 0n,
      collected: 0n,
    };
    group.billed += BigInt(invoice.totalDue);
    group.collected += BigInt(invoice.totalPaid);
    groups.set(key, group);
  }
  return [...groups.values()];
}

describe("buildCollectionByGroupFromAggregates vs buildCollectionByGroup", () => {
  const gamma = { id: "lvl-gamma", name: "Gamma", orderIndex: 1 };
  const alpha = { id: "lvl-alpha", name: "Alpha", orderIndex: 2 };
  const beta = { id: "lvl-beta", name: "Beta", orderIndex: 2 };

  it("agrees figure for figure, including Unassigned and a zero-billed level", () => {
    const enrollments: EnrollmentRow[] = [
      { studentId: "s1", classArm: { classLevel: gamma } },
      { studentId: "s2", classArm: { classLevel: alpha } },
      { studentId: "s3", classArm: { classLevel: beta } },
      // s4 has no ENROLLED row (withdrawn / never enrolled): Unassigned.
    ];
    const invoices = [
      { studentId: "s1", totalDue: 100_000, totalPaid: 25_000 },
      { studentId: "s1", totalDue: 10_000, totalPaid: 10_000 }, // supplementary
      { studentId: "s2", totalDue: 80_000, totalPaid: 30_000 },
      { studentId: "s3", totalDue: 0, totalPaid: 0 },
      { studentId: "s4", totalDue: 40_000, totalPaid: 0 },
      { studentId: "s5", totalDue: 20_000, totalPaid: 5_000 },
    ];

    const fromAggregates = buildCollectionByGroupFromAggregates(
      collectionAggregateRows(enrollments, invoices),
    );
    const fromRows = buildCollectionByGroup(enrollments, invoices);

    const byGroupId = <T extends { groupId: string }>(rows: T[]) =>
      [...rows].sort((a, b) => (a.groupId < b.groupId ? -1 : 1));
    expect(byGroupId(fromAggregates)).toEqual(byGroupId(fromRows));

    // Order: orderIndex first, the Alpha/Beta tie broken by label (the old
    // row order for ties was unspecified), Unassigned always last.
    expect(fromAggregates.map((g) => g.groupId)).toEqual([
      "lvl-gamma",
      "lvl-alpha",
      "lvl-beta",
      "unassigned",
    ]);
    // The breakdown still reconciles with the KPI totals.
    expect(fromAggregates.reduce((t, g) => t + g.billed, 0)).toBe(250_000);
    expect(fromAggregates.reduce((t, g) => t + g.collected, 0)).toBe(70_000);
  });

  it("agrees on a large deterministic fixture and emits no Unassigned when all enrolled", () => {
    const rand = lcg(7);
    const levels = Array.from({ length: 14 }, (_, i) => ({
      id: `lvl-${i}`,
      name: `Level ${i}`,
      orderIndex: i + 1,
    }));
    const enrollments: EnrollmentRow[] = Array.from({ length: 2_000 }, (_, i) => ({
      studentId: `student-${i}`,
      classArm: { classLevel: levels[Math.floor(rand() * levels.length)]! },
    }));
    const invoices = enrollments.map((e) => {
      const totalDue = Math.floor(rand() * 400_000);
      return {
        studentId: e.studentId,
        totalDue,
        totalPaid: Math.floor(rand() * (totalDue + 1)),
      };
    });

    expect(
      buildCollectionByGroupFromAggregates(collectionAggregateRows(enrollments, invoices)),
    ).toEqual(buildCollectionByGroup(enrollments, invoices));
  });

  it("is empty when there are no billed invoices", () => {
    expect(buildCollectionByGroupFromAggregates([])).toEqual([]);
  });
});

interface AttendanceRow {
  date: Date;
  status: "PRESENT" | "ABSENT" | "LATE" | "EXCUSED";
  classArmId: string;
}

const TREND_WEEKS = 8;
// A Wednesday, so the fixture can reach both sides of week boundaries.
const TODAY = new Date(Date.UTC(2026, 0, 14));
const WINDOW_START = weekStart(new Date(TODAY.getTime() - (TREND_WEEKS - 1) * 7 * MS_PER_DAY));
const daysFromToday = (n: number) => new Date(TODAY.getTime() + n * MS_PER_DAY);

/** Mirrors the SQL: rows in the window (no upper bound), grouped by ISO week. */
function attendanceWeekRows(rows: AttendanceRow[]): AttendanceWeekAggregateRow[] {
  const byWeek = new Map<string, AttendanceWeekAggregateRow>();
  const armsToday = new Set<string>();
  for (const row of rows) {
    if (row.date.getTime() < WINDOW_START.getTime()) continue;
    const key = toIsoDate(weekStart(row.date));
    const group = byWeek.get(key) ?? {
      week_start: key,
      total_marked: 0,
      present_count: 0,
      today_present: 0,
      today_absent: 0,
      today_total: 0,
      arms_marked_today: 0,
    };
    group.total_marked += 1;
    if (row.status === "PRESENT") group.present_count += 1;
    if (row.date.getTime() === TODAY.getTime()) {
      group.today_total += 1;
      if (row.status === "PRESENT") group.today_present += 1;
      if (row.status === "ABSENT") group.today_absent += 1;
      armsToday.add(row.classArmId);
    }
    byWeek.set(key, group);
  }
  for (const group of byWeek.values()) {
    if (group.today_total > 0) group.arms_marked_today = armsToday.size;
  }
  return [...byWeek.values()];
}

/** The pre-aggregate computation, replicated from the old service. */
function attendanceOracle(rows: AttendanceRow[]) {
  const inWindow = rows.filter((r) => r.date.getTime() >= WINDOW_START.getTime());
  const todayRecords = inWindow.filter((r) => r.date.getTime() === TODAY.getTime());
  const presentCount = todayRecords.filter((r) => r.status === "PRESENT").length;
  const absentCount = todayRecords.filter((r) => r.status === "ABSENT").length;
  const totalMarked = todayRecords.length;

  const buckets = new Map<string, { present: number; total: number }>();
  const weeks: string[] = [];
  for (let i = TREND_WEEKS - 1; i >= 0; i--) {
    const key = toIsoDate(weekStart(new Date(TODAY.getTime() - i * 7 * MS_PER_DAY)));
    weeks.push(key);
    buckets.set(key, { present: 0, total: 0 });
  }
  for (const r of inWindow) {
    const bucket = buckets.get(toIsoDate(weekStart(r.date)));
    if (!bucket) continue;
    bucket.total += 1;
    if (r.status === "PRESENT") bucket.present += 1;
  }

  return {
    presentCount,
    absentCount,
    totalMarked,
    percentPresent: totalMarked > 0 ? Math.round((presentCount / totalMarked) * 100) : 0,
    armsMarkedTodayCount: new Set(todayRecords.map((r) => r.classArmId)).size,
    trend: weeks.map((weekStartKey) => {
      const bucket = buckets.get(weekStartKey)!;
      return {
        weekStart: weekStartKey,
        totalMarked: bucket.total,
        percentPresent:
          bucket.total > 0 ? Math.round((bucket.present / bucket.total) * 100) : null,
      };
    }),
  };
}

describe("summarizeAttendanceWeeks vs the old row bucketing", () => {
  it("agrees across boundaries, statuses, future dates and unmarked weeks", () => {
    const rows: AttendanceRow[] = [
      // Today (Wednesday): every status, three arms.
      { date: TODAY, status: "PRESENT", classArmId: "arm-1" },
      { date: TODAY, status: "ABSENT", classArmId: "arm-2" },
      { date: TODAY, status: "LATE", classArmId: "arm-3" },
      { date: TODAY, status: "EXCUSED", classArmId: "arm-1" },
      // Monday and Sunday of this week (Sunday belongs to this ISO week).
      { date: daysFromToday(-2), status: "PRESENT", classArmId: "arm-1" },
      { date: daysFromToday(4), status: "ABSENT", classArmId: "arm-1" },
      // Future-dated later this week counts in the trend, never in today.
      { date: daysFromToday(2), status: "PRESENT", classArmId: "arm-2" },
      // Future week: outside the trend, dropped by both computations.
      { date: daysFromToday(14), status: "PRESENT", classArmId: "arm-1" },
      // Earlier weeks, with a fully unmarked week between them.
      { date: daysFromToday(-16), status: "ABSENT", classArmId: "arm-1" },
      { date: daysFromToday(-16), status: "ABSENT", classArmId: "arm-2" },
      { date: daysFromToday(-44), status: "PRESENT", classArmId: "arm-1" },
      // Before the window: excluded by the query predicate.
      { date: daysFromToday(-70), status: "PRESENT", classArmId: "arm-1" },
    ];

    const summary = summarizeAttendanceWeeks(attendanceWeekRows(rows), TODAY, TREND_WEEKS);
    expect(summary).toEqual(attendanceOracle(rows));
    // The unmarked weeks stay null, the all-absent week stays a real 0.
    expect(summary.trend.some((w) => w.percentPresent === null)).toBe(true);
    expect(summary.trend.some((w) => w.percentPresent === 0 && w.totalMarked > 0)).toBe(true);
    expect(summary.armsMarkedTodayCount).toBe(3);
  });

  it("agrees on a large deterministic fixture", () => {
    const rand = lcg(99);
    const statuses: AttendanceRow["status"][] = ["PRESENT", "ABSENT", "LATE", "EXCUSED"];
    const rows: AttendanceRow[] = Array.from({ length: 20_000 }, () => ({
      // -70..+20 days: before the window, inside it, and future weeks.
      date: daysFromToday(Math.floor(rand() * 91) - 70),
      status: statuses[Math.floor(rand() * statuses.length)]!,
      classArmId: `arm-${Math.floor(rand() * 60)}`,
    }));

    expect(summarizeAttendanceWeeks(attendanceWeekRows(rows), TODAY, TREND_WEEKS)).toEqual(
      attendanceOracle(rows),
    );
  });

  it("zeroes today and nulls every trend week when nothing is marked", () => {
    const summary = summarizeAttendanceWeeks([], TODAY, TREND_WEEKS);
    expect(summary).toEqual(attendanceOracle([]));
    expect(summary.percentPresent).toBe(0);
    expect(summary.trend).toHaveLength(TREND_WEEKS);
    expect(summary.trend.every((w) => w.percentPresent === null && w.totalMarked === 0)).toBe(
      true,
    );
  });
});
