import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { lagosTodayIso, NotFoundError } from "@school-kit/types";

import { AuthService } from "../auth/auth.service.js";
import { DashboardService } from "./dashboard.service.js";

// Visual/UX overhaul initiative — admin dashboard aggregation. Integration
// spec, same discipline as finance.service.spec.ts: real DB via withTenant,
// each test creates its own isolated school.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const r = Math.floor(Math.random() * 100_000_000)
    .toString()
    .padStart(8, "0");
  return `+23484${(phoneCounter % 100).toString().padStart(2, "0")}${r}`;
}

// UTC, matching dashboard.service.ts's startOfDay — AttendanceRecord.date is
// `@db.Date` (no timezone). A local-time TODAY here would silently agree
// with a local-time bug in the service under test (both wrong the same way)
// and never catch it — this is the fixture that would have caught the
// 2026-07-26 timezone bug if it had been written this way from the start.
const TODAY = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
// #627: fixtures are relative to TODAY so "today inside/outside the selected
// term" assertions hold whenever the suite runs (the old fixed 2025/2026
// dates silently changed meaning as real time passed them).
const daysFromToday = (n: number) => new Date(TODAY.getTime() + n * 86_400_000);
// Term lifecycle / term-health in the service use Africa/Lagos today
// (lagosTodayIso), while attendance aggregates use UTC today above. Anchor
// exact daysSinceEnd fixtures to Lagos so the 23:00-24:00 UTC window
// (already tomorrow in Lagos) does not shift them by one day.
const LAGOS_TODAY = new Date(`${lagosTodayIso()}T00:00:00.000Z`);
const daysFromLagosToday = (n: number) => new Date(LAGOS_TODAY.getTime() + n * 86_400_000);

describe("DashboardService (integration)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const auth = new AuthService();
  const schoolIds = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  function ctx(schoolId: string, userId: string) {
    return { sessionId: "sess", userId, schoolId };
  }

  async function makeSchool(suffix: string): Promise<{ schoolId: string; ownerId: string }> {
    const signed = await auth.signupOwner(
      {
        schoolName: `Dash ${suffix} ${runId}`,
        schoolSlug: `dash-${suffix}-${runId}`,
        ownerFirstName: "Bisi",
        ownerLastName: "Admin",
        ownerEmail: `dash-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "Correct-Horse-9",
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

  it("aggregates enrollment, fees, attendance, outstanding, collection-by-group, alerts, and the trend for a populated school", async () => {
    const svc = new DashboardService();
    const { schoolId, ownerId } = await makeSchool("full");

    const scenario = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: {
          schoolId,
          label: `2025/2026-dash-${runId}`,
          startDate: daysFromToday(-180),
          endDate: daysFromToday(180),
        },
        select: { id: true },
      });
      const previousTerm = await db.term.create({
        data: {
          schoolId,
          academicYearId: year.id,
          sequence: 1,
          name: "First Term",
          startDate: daysFromToday(-120),
          endDate: daysFromToday(-60),
        },
        select: { id: true },
      });
      const term = await db.term.create({
        data: {
          schoolId,
          academicYearId: year.id,
          sequence: 2,
          name: "Second Term",
          startDate: daysFromToday(-50),
          endDate: daysFromToday(50),
          isCurrent: true,
        },
        select: { id: true },
      });

      const level = await db.classLevel.create({
        data: { schoolId, name: "JSS 1", code: `jss1-${runId}`, stage: "JSS", orderIndex: 7 },
        select: { id: true },
      });
      const arm = await db.classArm.create({
        data: { schoolId, classLevelId: level.id, name: "JSS 1A", code: `jss1a-${runId}` },
        select: { id: true },
      });

      // One student enrolled last term only (counts toward previousTermCount,
      // not the current term's enrolled count).
      const oldStudent = await db.student.create({
        data: {
          schoolId,
          admissionNumber: `ADM-DASH-OLD-${runId}`,
          firstName: "Old",
          lastName: "Student",
          dateOfBirth: new Date("2011-01-01"),
          gender: "MALE",
        },
        select: { id: true },
      });
      await db.enrollment.create({
        data: {
          schoolId,
          studentId: oldStudent.id,
          termId: previousTerm.id,
          academicYearId: year.id,
          classArmId: arm.id,
        },
      });

      // Two students enrolled THIS term.
      const s1 = await db.student.create({
        data: {
          schoolId,
          admissionNumber: `ADM-DASH-1-${runId}`,
          firstName: "First",
          lastName: "Student",
          dateOfBirth: new Date("2011-01-01"),
          gender: "FEMALE",
        },
        select: { id: true },
      });
      const s2 = await db.student.create({
        data: {
          schoolId,
          admissionNumber: `ADM-DASH-2-${runId}`,
          firstName: "Second",
          lastName: "Student",
          dateOfBirth: new Date("2011-01-01"),
          gender: "MALE",
        },
        select: { id: true },
      });
      for (const studentId of [s1.id, s2.id]) {
        await db.enrollment.create({
          data: {
            schoolId,
            studentId,
            termId: term.id,
            academicYearId: year.id,
            classArmId: arm.id,
          },
        });
      }

      // Invoices this term: one fully paid, one overdue (past dueDate, still ISSUED).
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      yesterday.setHours(0, 0, 0, 0);

      await db.invoice.create({
        data: {
          schoolId,
          studentId: s1.id,
          termId: term.id,
          academicYearId: year.id,
          status: "PAID",
          items: [],
          totalAmount: 100_000,
          totalDiscount: 0,
          totalDue: 100_000,
          totalPaid: 100_000,
          issuedAt: new Date(),
          issuedBy: ownerId,
        },
      });
      await db.invoice.create({
        data: {
          schoolId,
          studentId: s2.id,
          termId: term.id,
          academicYearId: year.id,
          status: "OVERDUE",
          items: [],
          totalAmount: 50_000,
          totalDiscount: 0,
          totalDue: 50_000,
          totalPaid: 0,
          dueDate: yesterday,
          issuedAt: new Date(),
          issuedBy: ownerId,
        },
      });

      // Attendance today: one present, one absent.
      await db.attendanceRecord.create({
        data: {
          schoolId,
          studentId: s1.id,
          classArmId: arm.id,
          termId: term.id,
          date: TODAY,
          status: "PRESENT",
          markedBy: ownerId,
        },
      });
      await db.attendanceRecord.create({
        data: {
          schoolId,
          studentId: s2.id,
          classArmId: arm.id,
          termId: term.id,
          date: TODAY,
          status: "ABSENT",
          markedBy: ownerId,
        },
      });

      // A report card sitting FORM_REVIEWED — needs principal approval.
      await db.reportCard.create({
        data: {
          schoolId,
          studentId: s1.id,
          termId: term.id,
          academicYearId: year.id,
          classArmId: arm.id,
          status: "FORM_REVIEWED",
        },
      });

      // A pending (unaccepted, unexpired) staff invitation.
      const future = new Date();
      future.setDate(future.getDate() + 7);
      await db.invitation.create({
        data: {
          schoolId,
          email: `pending-${runId}@example.test`,
          roleKey: "teacher",
          tokenHash: `tok-${runId}-${Math.random().toString(36).slice(2)}`,
          invitedBy: ownerId,
          expiresAt: future,
        },
      });

      return { termId: term.id, classLevelId: level.id };
    });

    const dto = await svc.getAdminDashboard(ctx(schoolId, ownerId), scenario.termId);

    expect(dto.termName).toBe("Second Term");
    expect(dto.enrolled.count).toBe(2);
    expect(dto.enrolled.previousTermCount).toBe(1);

    expect(dto.fees?.billed).toBe(150_000);
    expect(dto.fees?.collected).toBe(100_000);
    expect(dto.fees?.percent).toBe(67); // round(100000/150000*100)

    expect(dto.attendanceToday.presentCount).toBe(1);
    expect(dto.attendanceToday.absentCount).toBe(1);
    expect(dto.attendanceToday.totalMarked).toBe(2);
    expect(dto.attendanceToday.percentPresent).toBe(50);

    expect(dto.outstanding?.amount).toBe(50_000);
    expect(dto.outstanding?.debtorCount).toBe(1);

    expect(dto.collectionByGroup).toHaveLength(1);
    expect(dto.collectionByGroup[0]).toMatchObject({
      groupId: scenario.classLevelId,
      label: "JSS 1",
      billed: 150_000,
      collected: 100_000,
      percent: 67,
    });

    const overdueAlert = dto.needsYouToday.find((a) => a.type === "overdue_fees");
    expect(overdueAlert?.count).toBe(1);
    const reportCardAlert = dto.needsYouToday.find(
      (a) => a.type === "pending_report_card_approval",
    );
    expect(reportCardAlert?.count).toBe(1);
    const invitationAlert = dto.needsYouToday.find(
      (a) => a.type === "pending_staff_invitations",
    );
    expect(invitationAlert?.count).toBe(1);

    // #627: today is inside the selected term, and studentsInvoiced
    // describes that same selected term by name.
    expect(dto.attendanceToday.inSelectedTerm).toBe(true);
    expect(dto.schoolProfile.completeness.studentsInvoiced).toEqual({
      done: 2,
      total: 2,
      termName: "Second Term",
    });
    expect(dto.termLifecycle?.state).toBe("CURRENT_TERM_ACTIVE");
    expect(dto.termLifecycle?.currentTerm?.name).toBe("Second Term");

    expect(dto.attendanceTrend.length).toBe(8);
    const lastWeek = dto.attendanceTrend[dto.attendanceTrend.length - 1]!;
    expect(lastWeek.percentPresent).toBe(50);
  });

  it("returns zeroed KPIs and no previousTermCount for a school with no data yet", async () => {
    const svc = new DashboardService();
    const { schoolId, ownerId } = await makeSchool("empty");

    const termId = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: {
          schoolId,
          label: `2025/2026-dash-empty-${runId}`,
          startDate: daysFromToday(-180),
          endDate: daysFromToday(180),
        },
        select: { id: true },
      });
      const term = await db.term.create({
        data: {
          schoolId,
          academicYearId: year.id,
          sequence: 1,
          name: "First Term",
          startDate: daysFromLagosToday(-60),
          endDate: daysFromLagosToday(-10),
          isCurrent: true,
        },
        select: { id: true },
      });
      return term.id;
    });

    const dto = await svc.getAdminDashboard(ctx(schoolId, ownerId), termId);

    expect(dto.enrolled).toEqual({ count: 0, previousTermCount: null });
    expect(dto.fees).toEqual({ collected: 0, billed: 0, percent: 0 });
    expect(dto.attendanceToday).toMatchObject({ presentCount: 0, absentCount: 0, percentPresent: 0 });
    expect(dto.outstanding).toEqual({ amount: 0, debtorCount: 0 });
    expect(dto.collectionByGroup).toEqual([]);
    // Every data-driven alert is zero for a school with no data...
    expect(dto.needsYouToday.filter((a) => a.type !== "term_health").every((a) => a.count === 0)).toBe(true);
    // ...but this fixture's CURRENT term ended 10 days ago, and the term-health
    // alert (Phase 8 CP2, §16 Q33) exists precisely to say so. One signal:
    // CURRENT_TERM_ENDED. No later term exists, and with no students there is
    // no enrollment or teacher-coverage signal. Asserted exactly rather than
    // relaxed, so the dashboard and /reports stay provably in agreement.
    expect(dto.needsYouToday.find((a) => a.type === "term_health")).toEqual({
      type: "term_health",
      count: 1,
      href: "/reports",
    });
    // #627: the ended current term is named as such, today is honestly
    // outside the selected term, and the invoiced ratio is labelled with
    // the selected term even at 0 of 0.
    expect(dto.termLifecycle?.state).toBe("CURRENT_TERM_ENDED");
    expect(dto.termLifecycle?.daysSinceEnd).toBe(10);
    expect(dto.termLifecycle?.nextTerm).toBeNull();
    expect(dto.attendanceToday.inSelectedTerm).toBe(false);
    expect(dto.schoolProfile.completeness.studentsInvoiced).toEqual({
      done: 0,
      total: 0,
      termName: "First Term",
    });
  });

  it("ended current term with a next term: lifecycle links the rollover and attendance/invoiced do not leak across terms (#627)", async () => {
    const svc = new DashboardService();
    const { schoolId, ownerId } = await makeSchool("lifecycle");

    const scenario = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId, label: `lifecycle-${runId}`, startDate: daysFromToday(-180), endDate: daysFromToday(180), isCurrent: true },
        select: { id: true },
      });
      const ended = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: daysFromLagosToday(-60), endDate: daysFromLagosToday(-3), isCurrent: true },
        select: { id: true },
      });
      const next = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 2, name: "Second Term", startDate: daysFromLagosToday(7), endDate: daysFromLagosToday(90) },
        select: { id: true },
      });
      const level = await db.classLevel.create({
        data: { schoolId, name: "JSS 1", code: `jss1-lc-${runId}`, stage: "JSS", orderIndex: 7 },
        select: { id: true },
      });
      const arm = await db.classArm.create({
        data: { schoolId, classLevelId: level.id, name: "JSS 1A", code: `jss1a-lc-${runId}` },
        select: { id: true },
      });
      const student = await db.student.create({
        data: { schoolId, admissionNumber: `ADM-LC-${runId}`, firstName: "Leak", lastName: "Check", dateOfBirth: new Date("2011-01-01"), gender: "FEMALE" },
        select: { id: true },
      });
      // Enrolled + invoiced in the NEXT term only; a register dated today
      // filed against the ENDED term (the stale-current-term failure).
      await db.enrollment.create({ data: { schoolId, studentId: student.id, termId: next.id, academicYearId: year.id, classArmId: arm.id } });
      await db.invoice.create({
        data: { schoolId, studentId: student.id, termId: next.id, academicYearId: year.id, status: "ISSUED", items: [], totalAmount: 10_000, totalDiscount: 0, totalDue: 10_000, totalPaid: 0, issuedAt: new Date(), issuedBy: ownerId },
      });
      await db.attendanceRecord.create({
        data: { schoolId, studentId: student.id, classArmId: arm.id, termId: ended.id, date: TODAY, status: "PRESENT", markedBy: ownerId },
      });
      return { endedId: ended.id, nextId: next.id };
    });

    const dto = await svc.getAdminDashboard(ctx(schoolId, ownerId), scenario.endedId);

    expect(dto.termLifecycle?.state).toBe("CURRENT_TERM_ENDED");
    expect(dto.termLifecycle?.daysSinceEnd).toBe(3);
    expect(dto.termLifecycle?.nextTerm?.id).toBe(scenario.nextId);
    expect(dto.termLifecycle?.promoteHref).toBe(
      `/enrollments/promote?sourceTermId=${scenario.endedId}&targetTermId=${scenario.nextId}`,
    );
    expect(dto.termLifecycle?.signals.map((s) => s.code)).toContain("NEXT_TERM_NOT_CURRENT");
    // Today's register belongs to no selected-term day: zeroed + flagged,
    // not shown as 100% present; trend weeks are blank, not borrowed.
    expect(dto.attendanceToday).toMatchObject({ inSelectedTerm: false, totalMarked: 0, percentPresent: 0 });
    expect(dto.attendanceTrend.every((w) => w.percentPresent === null)).toBe(true);
    // Next term's invoice/enrollment do not inflate the selected term.
    expect(dto.schoolProfile.completeness.studentsInvoiced).toEqual({ done: 0, total: 0, termName: "First Term" });
  });

  it("throws NotFoundError for an unknown termId", async () => {
    const svc = new DashboardService();
    const { schoolId, ownerId } = await makeSchool("no-term");

    await expect(
      svc.getAdminDashboard(ctx(schoolId, ownerId), "00000000-0000-0000-0000-000000000000"),
    ).rejects.toThrow(NotFoundError);
  });

  it("Sprint 3: oversight/deputy payload has no owner-admin or debtors items; owner keeps them", async () => {
    const svc = new DashboardService();
    const { schoolId, ownerId } = await makeSchool("oversight");
    const { termId, viceId, principalId } = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId, label: `2026/2027-${runId}`, startDate: new Date("2026-09-01"), endDate: new Date("2027-07-31") },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2026-09-01"), endDate: new Date("2027-12-15"), isCurrent: true },
        select: { id: true },
      });
      const mk = async (key: string) => {
        const role = await db.role.findFirstOrThrow({ where: { key }, select: { id: true } });
        const user = await db.user.create({
          data: { schoolId, email: `dash-${key}-${runId}@example.test`, firstName: "Sprint", lastName: "Three" },
          select: { id: true },
        });
        await db.userRole.create({ data: { userId: user.id, roleId: role.id } });
        return user.id;
      };
      return { termId: term.id, viceId: await mk("vice_principal"), principalId: await mk("principal") };
    });
    const hidden = ["overdue_fees", "pending_staff_invitations", "low_stock_items", "account_deletion_requests", "data_protection_unconfirmed"];
    const viceTypes = (await svc.getAdminDashboard(ctx(schoolId, viceId), termId)).needsYouToday.map((a) => a.type);
    for (const t of [...hidden, "flagged_messages"]) expect(viceTypes).not.toContain(t);
    const principalTypes = (await svc.getAdminDashboard(ctx(schoolId, principalId), termId)).needsYouToday.map((a) => a.type);
    for (const t of hidden) expect(principalTypes).not.toContain(t);
    expect(principalTypes).toContain("flagged_messages");
    const ownerTypes = (await svc.getAdminDashboard(ctx(schoolId, ownerId), termId)).needsYouToday.map((a) => a.type);
    for (const t of [...hidden, "flagged_messages"]) expect(ownerTypes).toContain(t);
  });


  it("finance visibility: principal/head/deputies get no figures by default; SUMMARY counts; READ_ONLY figures", async () => {
    const svc = new DashboardService();
    const { schoolId, ownerId } = await makeSchool("finance-visibility");
    const ids = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId, label: `2026/2027-fv-${runId}`, startDate: daysFromToday(-30), endDate: daysFromToday(300), isCurrent: true },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: daysFromToday(-30), endDate: daysFromToday(90), isCurrent: true },
        select: { id: true },
      });
      const level = await db.classLevel.create({
        data: { schoolId, name: "JSS 1", code: `jss1-fv-${runId}`, stage: "JSS", orderIndex: 7 },
        select: { id: true },
      });
      const mkStudent = async (n: string) =>
        db.student.create({
          data: {
            schoolId, firstName: n, lastName: "Fv", admissionNumber: `FV-${n}-${runId}`,
            dateOfBirth: new Date("2011-01-01"), gender: "FEMALE",
          },
          select: { id: true },
        });
      const paid = await mkStudent("Paid");
      const owing = await mkStudent("Owing");
      const invoice = (studentId: string, status: "PAID" | "OVERDUE", totalPaid: number) =>
        db.invoice.create({
          data: {
            schoolId, studentId, termId: term.id, academicYearId: year.id, status,
            items: [], totalAmount: 100_000, totalDiscount: 0,
            totalDue: 100_000, totalPaid, dueDate: daysFromToday(-1),
            issuedAt: new Date(), issuedBy: ownerId,
          },
        });
      await invoice(paid.id, "PAID", 100_000);
      await invoice(owing.id, "OVERDUE", 0);
      void level;
      const mk = async (key: string) => {
        const role = await db.role.findFirstOrThrow({ where: { key }, select: { id: true } });
        const user = await db.user.create({
          data: { schoolId, email: `fv-${key}-${runId}@example.test`, firstName: "Fv", lastName: key },
          select: { id: true },
        });
        await db.userRole.create({ data: { userId: user.id, roleId: role.id } });
        return user.id;
      };
      return {
        termId: term.id,
        principalId: await mk("principal"),
        headId: await mk("head_teacher"),
        viceId: await mk("vice_principal"),
        assistantId: await mk("assistant_head_teacher"),
        bursarId: await mk("bursar"),
        adminId: await mk("admin"),
      };
    });

    // Default: leadership roles get no figures, no counts, no debtors alert,
    // no invoiced ratio. Owner/admin/bursar keep figures.
    for (const userId of [ids.principalId, ids.headId, ids.viceId, ids.assistantId]) {
      const dto = await svc.getAdminDashboard(ctx(schoolId, userId), ids.termId);
      expect(dto.fees).toBeNull();
      expect(dto.outstanding).toBeNull();
      expect(dto.financeSummary).toBeNull();
      expect(dto.collectionByGroup).toEqual([]);
      expect(dto.schoolProfile.completeness.studentsInvoiced).toBeNull();
      expect(dto.needsYouToday.map((a) => a.type)).not.toContain("overdue_fees");
    }
    for (const userId of [ownerId, ids.adminId, ids.bursarId]) {
      const dto = await svc.getAdminDashboard(ctx(schoolId, userId), ids.termId);
      expect(dto.fees?.billed).toBe(200_000);
      expect(dto.outstanding?.amount).toBe(100_000);
    }

    // SUMMARY for principal: counts only, still no amounts.
    await withTenant(schoolId, (db) =>
      db.financeVisibilityGrant.create({
        data: { schoolId, subjectType: "ROLE", roleKey: "principal", level: "SUMMARY", options: [] },
      }),
    );
    const summary = await svc.getAdminDashboard(ctx(schoolId, ids.principalId), ids.termId);
    expect(summary.fees).toBeNull();
    expect(summary.outstanding).toBeNull();
    expect(summary.financeSummary).toEqual({ paidCount: 1, debtorCount: 1 });

    // READ_ONLY for head teacher: figures, and the debtors alert.
    await withTenant(schoolId, (db) =>
      db.financeVisibilityGrant.create({
        data: { schoolId, subjectType: "ROLE", roleKey: "head_teacher", level: "READ_ONLY", options: [] },
      }),
    );
    const readOnly = await svc.getAdminDashboard(ctx(schoolId, ids.headId), ids.termId);
    expect(readOnly.fees?.collected).toBe(100_000);
    expect(readOnly.outstanding?.debtorCount).toBe(1);
    expect(readOnly.needsYouToday.map((a) => a.type)).toContain("overdue_fees");
  });
});
