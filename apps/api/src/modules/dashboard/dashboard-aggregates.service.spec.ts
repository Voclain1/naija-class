import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import type { InvoiceStatus } from "@school-kit/db";

import { MS_PER_DAY, startOfDay, toIsoDate, weekStart } from "../../common/dates/week.util.js";
import { AuthService } from "../auth/auth.service.js";
import { buildCollectionByGroup } from "../finance/collection-by-group.js";
import { buildFinanceTotalsFromRows } from "../finance/finance-totals.js";
import { DashboardService } from "./dashboard.service.js";

// ---------------------------------------------------------------------------
// Equivalence gate (SQL half) for the dashboard aggregate slice.
//
// The dashboard no longer loads enrollments / invoices / attendance rows; it
// reads a count, a GROUP BY status, a COUNT(DISTINCT student_id), a join
// aggregate and a per-week attendance aggregate. This spec seeds a school
// chosen to hit every way those aggregates could disagree with the row code
// they replaced, then asserts the DTO against BOTH hand-computed figures and
// an independent oracle that re-runs the old computation over rows fetched
// here in the test:
//
// - every InvoiceStatus, DRAFT/CANCELLED excluded, REFUNDED billed-not-owing
// - a supplementary invoice beside a term invoice (debtor = student, and the
//   profile invoiced figure counting invoice rows, as it did before)
// - invoices whose student is withdrawn or never enrolled -> "Unassigned"
// - two class levels sharing an orderIndex (deterministic label tie-break)
// - attendance today across arms and statuses, earlier weeks, an unmarked
//   week, future-dated records this week and in a future week, and a record
//   before the 8-week window
// - a second tenant with its own current term, overdue invoice, enrollment
//   and today's register: none of it may leak into the first school's
//   figures (the raw aggregates carry explicit school_id on top of RLS; the
//   Prisma aggregates rely on RLS, as the row loads did)
// - browsing the prior (non-current) term: selected-term figures move
//   (attendance included, #627), current-term alerts do not
// - a register dated inside the trend window but before the selected term
//   starts: the selected-term bound (#627) excludes it from the trend
//
// The pure mapping half is dashboard-aggregates.spec.ts. The one-transaction
// invariant stays gated by dashboard-transaction.spec.ts.
// ---------------------------------------------------------------------------

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const r = Math.floor(Math.random() * 100_000_000)
    .toString()
    .padStart(8, "0");
  return `+23485${(phoneCounter % 100).toString().padStart(2, "0")}${r}`;
}

const TODAY = startOfDay(new Date());
const daysFromToday = (n: number) => new Date(TODAY.getTime() + n * MS_PER_DAY);
const TREND_WEEKS = 8;
const WINDOW_START = weekStart(new Date(TODAY.getTime() - (TREND_WEEKS - 1) * 7 * MS_PER_DAY));
// #627: term dates are relative to TODAY so the selected term contains
// today whenever the suite runs. The old fixed Jan–Apr 2026 term made
// "marked today" a register filed after the term ended — correctly
// excluded by the selected-term attendance bound, so every attendance
// figure read 0 in Dec 2026. TERM_START sits after WINDOW_START (the
// window opens 49–55 days ago) so the WINDOW_START register below pins
// the lower term bound; the prior term ends before the window opens, so
// browsing it must show a blank trend, not today's register.
const TERM_START = daysFromToday(-45);
const TERM_END = daysFromToday(30);

describe("DashboardService SQL aggregates (integration)", () => {
  // runId must be collision-proof across parallel shards sharing one DB:
  // school slug and class-level/arm codes are unique-constrained, and a
  // short random suffix collided (P2002 on code) between concurrent runs.
  const runId = randomUUID().replaceAll("-", "").slice(0, 16);
  const auth = new AuthService();
  const svc = new DashboardService();
  const schoolIds = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  const ctx = (schoolId: string, userId: string) => ({ sessionId: "sess", userId, schoolId });

  let seq = 0;
  async function makeSchool(): Promise<{ schoolId: string; ownerId: string }> {
    seq += 1;
    const suffix = `${runId}-${seq}`;
    const signed = await auth.signupOwner(
      {
        schoolName: `Agg ${suffix}`,
        schoolSlug: `agg-${suffix}`,
        ownerFirstName: "Tunde",
        ownerLastName: "Admin",
        ownerEmail: `agg-${suffix}@example.test`,
        ownerPhone: randomPhone(),
        password: "AggTest123!",
        ndprConsent: true,
      },
      { ipAddress: "127.0.0.1", userAgent: "test" },
    );
    schoolIds.add(signed.school.id);
    await basePrisma.school.update({
      where: { id: signed.school.id },
      data: { status: "ACTIVE", onboardingStep: 5 },
    });
    return { schoolId: signed.school.id, ownerId: signed.user.id };
  }

  let studentSeq = 0;
  async function makeStudent(schoolId: string): Promise<string> {
    studentSeq += 1;
    // Capture before withTenant: its callback runs after an await, so reading
    // studentSeq inside it makes parallel calls share the final value and
    // collide on the admission-number unique constraint (P2002).
    const seq = studentSeq;
    const student = await withTenant(schoolId, async (db) =>
      db.student.create({
        data: {
          schoolId,
          admissionNumber: `ADM-AGG-${runId}-${seq}`,
          firstName: "Chidi",
          lastName: `Test${seq}`,
          dateOfBirth: new Date(Date.UTC(2012, 0, 1)),
          gender: "MALE",
        },
        select: { id: true },
      }),
    );
    return student.id;
  }

  it("matches the old row computation figure for figure, tenant-isolated", async () => {
    const { schoolId, ownerId } = await makeSchool();
    const tag = `${runId}-main`;

    const ids = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: {
          schoolId,
          label: `Y-${tag}`,
          startDate: daysFromToday(-150),
          endDate: daysFromToday(60),
          isCurrent: true,
        },
        select: { id: true },
      });
      const priorTerm = await db.term.create({
        data: {
          schoolId,
          academicYearId: year.id,
          sequence: 1,
          name: "First Term",
          startDate: daysFromToday(-140),
          endDate: daysFromToday(-60),
          isCurrent: false,
        },
        select: { id: true },
      });
      const term = await db.term.create({
        data: {
          schoolId,
          academicYearId: year.id,
          sequence: 2,
          name: "Second Term",
          startDate: TERM_START,
          endDate: TERM_END,
          isCurrent: true,
        },
        select: { id: true },
      });

      // Gamma first by orderIndex; Alpha/Beta tie and must order by label.
      const levels: Record<string, { id: string; armId: string }> = {};
      for (const [key, name, orderIndex] of [
        ["gamma", "Gamma", 1],
        ["alpha", "Alpha", 2],
        ["beta", "Beta", 2],
      ] as const) {
        const level = await db.classLevel.create({
          data: { schoolId, name, code: `${key}-${tag}`, stage: "JSS", orderIndex },
          select: { id: true },
        });
        const arm = await db.classArm.create({
          data: { schoolId, classLevelId: level.id, name: `${name} A`, code: `${key}a-${tag}` },
          select: { id: true },
        });
        levels[key] = { id: level.id, armId: arm.id };
      }
      return { yearId: year.id, priorTermId: priorTerm.id, termId: term.id, levels };
    });

    const [sGamma, sAlpha, sBeta, sWithdrawn, sNone, sSupp] = await Promise.all([
      makeStudent(schoolId),
      makeStudent(schoolId),
      makeStudent(schoolId),
      makeStudent(schoolId),
      makeStudent(schoolId),
      makeStudent(schoolId),
    ]);

    await withTenant(schoolId, async (db) => {
      const enroll = (
        studentId: string,
        termId: string,
        armId: string,
        status: "ENROLLED" | "WITHDRAWN" = "ENROLLED",
      ) =>
        db.enrollment.create({
          data: {
            schoolId,
            studentId,
            termId,
            academicYearId: ids.yearId,
            classArmId: armId,
            status,
          },
        });
      await enroll(sGamma, ids.termId, ids.levels.gamma!.armId);
      await enroll(sAlpha, ids.termId, ids.levels.alpha!.armId);
      await enroll(sBeta, ids.termId, ids.levels.beta!.armId);
      await enroll(sSupp, ids.termId, ids.levels.gamma!.armId);
      // Withdrawn this term: not enrolled, and their invoice is Unassigned.
      await enroll(sWithdrawn, ids.termId, ids.levels.alpha!.armId, "WITHDRAWN");
      // sNone: no enrollment row at all.
      // Prior term: one enrolled student with an overdue invoice.
      await enroll(sAlpha, ids.priorTermId, ids.levels.alpha!.armId);

      const invoice = (
        studentId: string,
        termId: string,
        status: InvoiceStatus,
        totalDue: number,
        totalPaid: number,
        sequence = 0,
      ) =>
        db.invoice.create({
          data: {
            schoolId,
            studentId,
            termId,
            academicYearId: ids.yearId,
            status,
            items: [],
            totalAmount: totalDue,
            totalDiscount: 0,
            totalDue,
            totalPaid,
            sequence,
            issuedAt: daysFromToday(-10),
            issuedBy: ownerId,
          },
        });
      await invoice(sGamma, ids.termId, "ISSUED", 100_000, 25_000);
      await invoice(sAlpha, ids.termId, "PARTIALLY_PAID", 80_000, 30_000);
      await invoice(sBeta, ids.termId, "PAID", 60_000, 60_000);
      await invoice(sWithdrawn, ids.termId, "OVERDUE", 40_000, 0);
      await invoice(sNone, ids.termId, "REFUNDED", 20_000, 0);
      await invoice(sSupp, ids.termId, "ISSUED", 10_000, 0);
      await invoice(sSupp, ids.termId, "OVERDUE", 5_000, 1_000, 1); // supplementary
      await invoice(sGamma, ids.termId, "DRAFT", 999_000, 0, 1);
      await invoice(sAlpha, ids.termId, "CANCELLED", 888_000, 0, 1);
      await invoice(sAlpha, ids.priorTermId, "OVERDUE", 70_000, 0);

      const mark = (
        studentId: string,
        armId: string,
        date: Date,
        status: "PRESENT" | "ABSENT" | "LATE" | "EXCUSED",
      ) =>
        db.attendanceRecord.create({
          data: {
            schoolId,
            studentId,
            classArmId: armId,
            termId: ids.termId,
            date,
            status,
            markedBy: ownerId,
          },
        });
      // Today: every status, three arms.
      await mark(sGamma, ids.levels.gamma!.armId, TODAY, "PRESENT");
      await mark(sAlpha, ids.levels.alpha!.armId, TODAY, "ABSENT");
      await mark(sBeta, ids.levels.beta!.armId, TODAY, "LATE");
      await mark(sSupp, ids.levels.gamma!.armId, TODAY, "EXCUSED");
      // Earlier in the window, future-dated, and before the window. Which
      // trend bucket the relative dates land in depends on the weekday the
      // suite runs; the oracle below computes the expectation either way.
      await mark(sGamma, ids.levels.gamma!.armId, daysFromToday(-9), "PRESENT");
      await mark(sAlpha, ids.levels.alpha!.armId, daysFromToday(-23), "ABSENT");
      await mark(sNone, ids.levels.beta!.armId, daysFromToday(2), "PRESENT");
      await mark(sNone, ids.levels.beta!.armId, daysFromToday(16), "PRESENT");
      await mark(sGamma, ids.levels.gamma!.armId, daysFromToday(-70), "PRESENT");
      // Inside the trend window but before the selected term starts:
      // the #627 selected-term bound must keep it out of the trend.
      await mark(sGamma, ids.levels.gamma!.armId, WINDOW_START, "PRESENT");
    });

    // A second tenant whose current-term overdue invoice, enrollment and
    // today's register must not appear in the first school's figures.
    const other = await makeSchool();
    const otherStudent = await makeStudent(other.schoolId);
    await withTenant(other.schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: {
          schoolId: other.schoolId,
          label: `Y-${runId}-other`,
          startDate: daysFromToday(-150),
          endDate: daysFromToday(60),
          isCurrent: true,
        },
        select: { id: true },
      });
      const term = await db.term.create({
        data: {
          schoolId: other.schoolId,
          academicYearId: year.id,
          sequence: 1,
          name: "Other Term",
          startDate: TERM_START,
          endDate: TERM_END,
          isCurrent: true,
        },
        select: { id: true },
      });
      const level = await db.classLevel.create({
        data: {
          schoolId: other.schoolId,
          name: "Other",
          code: `other-${runId}`,
          stage: "JSS",
          orderIndex: 1,
        },
        select: { id: true },
      });
      const arm = await db.classArm.create({
        data: {
          schoolId: other.schoolId,
          classLevelId: level.id,
          name: "Other A",
          code: `othera-${runId}`,
        },
        select: { id: true },
      });
      await db.enrollment.create({
        data: {
          schoolId: other.schoolId,
          studentId: otherStudent,
          termId: term.id,
          academicYearId: year.id,
          classArmId: arm.id,
        },
      });
      await db.invoice.create({
        data: {
          schoolId: other.schoolId,
          studentId: otherStudent,
          termId: term.id,
          academicYearId: year.id,
          status: "OVERDUE",
          items: [],
          totalAmount: 777_000,
          totalDiscount: 0,
          totalDue: 777_000,
          totalPaid: 0,
          issuedAt: daysFromToday(-3),
          issuedBy: other.ownerId,
        },
      });
      await db.attendanceRecord.create({
        data: {
          schoolId: other.schoolId,
          studentId: otherStudent,
          classArmId: arm.id,
          termId: term.id,
          date: TODAY,
          status: "PRESENT",
          markedBy: other.ownerId,
        },
      });
    });

    // Independent oracle: the pre-aggregate computation over rows.
    const oracle = await withTenant(schoolId, async (db) => {
      const enrollments = await db.enrollment.findMany({
        where: { termId: ids.termId, status: "ENROLLED" },
        select: {
          studentId: true,
          classArm: {
            select: { classLevel: { select: { id: true, name: true, orderIndex: true } } },
          },
        },
      });
      const invoices = await db.invoice.findMany({
        where: { termId: ids.termId, status: { notIn: ["DRAFT", "CANCELLED"] } },
        select: { studentId: true, status: true, totalDue: true, totalPaid: true },
      });
      const attendance = await db.attendanceRecord.findMany({
        // #627: the aggregate is bounded to the selected term's dates as
        // well as the trend window (TERM_START is after WINDOW_START, so
        // the term bound is the tighter lower bound here); the oracle
        // applies the same bound, and the bucket map drops the rest.
        where: { date: { gte: TERM_START, lte: TERM_END } },
        select: { date: true, status: true, classArmId: true },
      });
      return { enrollments, invoices, attendance };
    });

    const dto = await svc.getAdminDashboard(ctx(schoolId, ownerId), ids.termId);

    // Hand-computed from the fixture.
    expect(dto.enrolled).toEqual({ count: 4, previousTermCount: 1 });
    expect(dto.fees).toEqual({ billed: 315_000, collected: 116_000, percent: 37 });
    expect(dto.outstanding).toEqual({ amount: 179_000, debtorCount: 4 });
    expect(dto.attendanceToday).toMatchObject({
      presentCount: 1,
      absentCount: 1,
      totalMarked: 4,
      percentPresent: 25,
      inSelectedTerm: true,
      selectedTermName: "Second Term",
    });
    expect(dto.schoolProfile.completeness.attendanceToday.done).toBe(3);
    // Invoice ROWS billed this term (supplementary included) over enrolled —
    // the pre-aggregate figure, preserved deliberately. See the service.
    expect(dto.schoolProfile.completeness.studentsInvoiced).toEqual({
      done: 7,
      total: 4,
      termName: "Second Term",
    });
    expect(dto.needsYouToday.find((a) => a.type === "overdue_fees")?.count).toBe(2);

    // Collection: deterministic order, Unassigned last, sums to the KPI.
    expect(dto.collectionByGroup.map((g) => g.label)).toEqual([
      "Gamma",
      "Alpha",
      "Beta",
      "Unassigned",
    ]);
    expect(dto.collectionByGroup.reduce((t, g) => t + g.billed, 0)).toBe(dto.fees?.billed);
    expect(dto.collectionByGroup.reduce((t, g) => t + g.collected, 0)).toBe(dto.fees?.collected);

    // Oracle equality.
    const totals = buildFinanceTotalsFromRows(oracle.invoices);
    expect(dto.fees?.billed).toBe(totals.totalInvoiced);
    expect(dto.fees?.collected).toBe(totals.totalCollected);
    expect(dto.fees?.percent).toBe(totals.collectionRatePercent);
    expect(dto.outstanding?.amount).toBe(totals.outstandingBalance);
    expect(dto.outstanding?.debtorCount).toBe(totals.debtorCount);
    expect(dto.enrolled.count).toBe(oracle.enrollments.length);

    const oracleGroups = buildCollectionByGroup(oracle.enrollments, oracle.invoices);
    const byGroupId = <T extends { groupId: string }>(rows: T[]) =>
      [...rows].sort((a, b) => (a.groupId < b.groupId ? -1 : 1));
    expect(byGroupId(dto.collectionByGroup)).toEqual(byGroupId(oracleGroups));

    const todayRecords = oracle.attendance.filter(
      (r) => r.date.getTime() === TODAY.getTime(),
    );
    expect(dto.attendanceToday.totalMarked).toBe(todayRecords.length);
    expect(dto.schoolProfile.completeness.attendanceToday.done).toBe(
      new Set(todayRecords.map((r) => r.classArmId)).size,
    );

    const buckets = new Map<string, { present: number; total: number }>();
    for (let i = TREND_WEEKS - 1; i >= 0; i--) {
      buckets.set(toIsoDate(weekStart(daysFromToday(-i * 7))), { present: 0, total: 0 });
    }
    for (const r of oracle.attendance) {
      const bucket = buckets.get(toIsoDate(weekStart(r.date)));
      if (!bucket) continue;
      bucket.total += 1;
      if (r.status === "PRESENT") bucket.present += 1;
    }
    expect(dto.attendanceTrend).toEqual(
      [...buckets.entries()].map(([weekStartKey, bucket]) => ({
        weekStart: weekStartKey,
        totalMarked: bucket.total,
        percentPresent:
          bucket.total > 0 ? Math.round((bucket.present / bucket.total) * 100) : null,
      })),
    );

    // Browsing the prior term: selected-term figures move to that term,
    // current-term alert/profile figures stay on the current term.
    const priorDto = await svc.getAdminDashboard(ctx(schoolId, ownerId), ids.priorTermId);
    expect(priorDto.enrolled).toEqual({ count: 1, previousTermCount: null });
    expect(priorDto.fees).toEqual({ billed: 70_000, collected: 0, percent: 0 });
    expect(priorDto.outstanding).toEqual({ amount: 70_000, debtorCount: 1 });
    expect(priorDto.collectionByGroup).toEqual([
      { groupId: ids.levels.alpha!.id, label: "Alpha", billed: 70_000, collected: 0, percent: 0 },
    ]);
    expect(priorDto.needsYouToday.find((a) => a.type === "overdue_fees")?.count).toBe(2);
    // #627: studentsInvoiced describes the SELECTED (prior) term now.
    expect(priorDto.schoolProfile.completeness.studentsInvoiced).toEqual({
      done: 1,
      total: 1,
      termName: "First Term",
    });
    // #627: attendance IS term-scoped — browsing the prior term must not
    // borrow today's register from the live term. Today falls outside
    // the prior term, so the counts zero and say so, and every trend
    // week is blank rather than borrowed.
    expect(priorDto.attendanceToday).toMatchObject({
      presentCount: 0,
      absentCount: 0,
      totalMarked: 0,
      percentPresent: 0,
      inSelectedTerm: false,
      selectedTermName: "First Term",
    });
    expect(priorDto.schoolProfile.completeness.attendanceToday.done).toBe(0);
    expect(priorDto.attendanceTrend).toHaveLength(TREND_WEEKS);
    expect(
      priorDto.attendanceTrend.every((w) => w.totalMarked === 0 && w.percentPresent === null),
    ).toBe(true);
  });
});
