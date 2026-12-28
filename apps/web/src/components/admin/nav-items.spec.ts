import { describe, expect, it } from "vitest";

import { isSchoolModuleVisible, LATER_PHASE_ITEMS, NAV_ITEMS, PRIMARY_TASKS, teacherDutyNavItems } from "./nav-items";

// Guards on the admin nav.
//
// Two of these exist because of specific mistakes this nav has already made,
// not as generic coverage:
//
//   1. "Lesson Notes" sat under "Coming soon" pointing at /lesson-notes — a
//      route that never existed — while the feature was live in the teacher
//      shell as /teacher/lesson-plans. The nav advertised a page nobody built
//      for a feature that had already shipped.
//   2. nav-items.ts carries a standing comment about a mockup that greyed out
//      Attendance / Report cards / Staff / Communication as "later phases"
//      when all of them were shipped. Greying out a working feature is a
//      functional regression dressed up as a visual change, and a restyle is
//      exactly when it happens.

const SHIPPED_HREFS = [
  "/announcements",
  "/homework",
  "/behaviour",
  "/health",
  "/sickbay",
  "/guardians",
  "/gradebook",
  "/timetable",
  "/reports",
  "/events",
  "/dashboard",
  "/students",
  "/enrollments",
  "/staff",
  "/report-cards",
  "/finance/dashboard",
  "/settings",
];

describe("admin nav items", () => {
  it("lists Lesson plans as live, pointing at the shell where it actually shipped", () => {
    const item = NAV_ITEMS.find((i) => i.label === "Lesson notes");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    expect(item!.href).toBe("/teacher/lesson-plans");
    // Gated on the permission the API enforces. If a future edit drops or
    // renames this, the item would appear for roles that get a 403 on the
    // page behind it.
    expect(item!.requiredPermission).toBe("lesson-plan.read");
  });

  it("lists Event Calendar as live, gated on the read permission every staff role holds (Phase 8 CP1)", () => {
    const item = NAV_ITEMS.find((i) => i.label === "Events calendar");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    expect(item!.href).toBe("/events");
    expect(item!.requiredPermission).toBe("calendar-event.read");
    expect(LATER_PHASE_ITEMS.some((i) => i.label === "Events calendar")).toBe(false);
  });

  it("lists Reports as live, gated on the owner/admin-only completeness permission (Phase 8 CP2)", () => {
    const item = NAV_ITEMS.find((i) => i.label === "Reports");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    expect(item!.href).toBe("/reports");
    expect(item!.requiredPermission).toBe("reports.completeness.read");
    expect(LATER_PHASE_ITEMS.some((i) => i.label === "Reports")).toBe(false);
  });

  it("lists Timetable as live, gated on the owner/admin-only timetable.read (Phase 8 CP3)", () => {
    const item = NAV_ITEMS.find((i) => i.label === "Timetable");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    expect(item!.href).toBe("/timetable");
    expect(item!.requiredPermission).toBe("timetable.read");
    expect(LATER_PHASE_ITEMS.some((i) => i.label === "Timetable")).toBe(false);
  });

  it("lists Result Checker as live, on the PIN cards page, owner/admin only (Phase 8c CP6b)", () => {
    // It shipped while this entry still said "Coming soon" — the gap this
    // spec exists to close for every promoted item.
    const item = NAV_ITEMS.find((i) => i.label === "Result checker");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    expect(item!.href).toBe("/report-cards/pins");
    expect(item!.requiredPermission).toBe("result-pin.read");
    expect(LATER_PHASE_ITEMS.some((i) => i.label === "Result checker")).toBe(false);
  });

  it("lists the question bank and exam papers as live, replacing \"Assessments & Exams\" (Phase 8c CP5)", () => {
    expect(NAV_ITEMS.find((i) => i.label === "Question bank")).toMatchObject({
      enabled: true,
      href: "/teacher/question-bank",
      requiredPermission: "question.read",
    });
    expect(NAV_ITEMS.find((i) => i.label === "Exam papers")).toMatchObject({
      enabled: true,
      href: "/teacher/exam-papers",
      requiredPermission: "exam-paper.read",
    });
    expect(LATER_PHASE_ITEMS.some((i) => /exam/i.test(i.label))).toBe(false);
  });

  it("lists online exams (CBT) as live, gated on cbt.read", () => {
    expect(NAV_ITEMS.find((i) => i.label === "CBT exams")).toMatchObject({
      enabled: true,
      href: "/teacher/cbt",
      requiredPermission: "cbt.read",
    });
  });

  it("lists Import students for support sessions without student.read", () => {
    // Support setup holds student.import only; the roster (student.read)
    // stays hidden, and owner/admin keep reaching import from the roster.
    expect(NAV_ITEMS.find((i) => i.label === "Import students")).toMatchObject({
      enabled: true,
      href: "/students/import",
      requiredPermission: "student.import",
      hiddenWithPermission: "student.read",
    });
    expect(NAV_ITEMS.find((i) => i.label === "Students")).toMatchObject({
      href: "/students",
      requiredPermission: "student.read",
    });
  });

  it("lists Bring students forward for support sessions without enrollment.read", () => {
    expect(NAV_ITEMS.find((i) => i.label === "Bring students forward")).toMatchObject({
      enabled: true,
      href: "/enrollments/promote",
      requiredPermission: "promotion.commit",
      hiddenWithPermission: "enrollment.read",
    });
  });

  it("keeps unavailable products out of the daily navigation", () => {
    expect(LATER_PHASE_ITEMS).toEqual([]);
  });

  it("preserves the full menu for existing schools until they save module choices", () => {
    expect(isSchoolModuleVisible("hostel", undefined)).toBe(true);
  });

  it("hides an optional area only after the school leaves it unselected", () => {
    expect(isSchoolModuleVisible("hostel", ["students", "fees"])).toBe(false);
    expect(isSchoolModuleVisible("fees", ["students", "fees"])).toBe(true);
    expect(isSchoolModuleVisible(undefined, ["students"])).toBe(true);
  });

  it("makes the class register discoverable through attendance and register language", () => {
    expect(NAV_ITEMS.find((i) => i.id === "attendance")).toMatchObject({
      label: "Attendance",
      href: "/teacher/attendance",
      requiredPermission: "attendance.read",
    });
    expect(NAV_ITEMS.find((i) => i.id === "attendance")?.keywords).toContain("class register");
  });

  it("lists Homework as a read-only lookup a bursar can reach", () => {
    const item = NAV_ITEMS.find((i) => i.label === "Homework");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    expect(item!.href).toBe("/homework");
    // homework.read, not homework.create: the page sets nothing, and a bursar
    // holds read only.
    expect(item!.requiredPermission).toBe("homework.read");
  });

  it("lists Gradebook as live, gated on score entry, which owner and admin hold and bursar does not", () => {
    const item = NAV_ITEMS.find((i) => i.label === "Gradebook");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    // The admin route, not the teacher shell's /teacher/gradebook: that page's
    // picker lists only the viewer's own teaching assignments.
    expect(item!.href).toBe("/gradebook");
    expect(item!.requiredPermission).toBe("assessment-score.create");
    // Roles QA (2026-12-20): every teacher holds that permission for
    // their own subjects, so permission alone put the any-class admin
    // picker in a Teacher+HOD/Exam/Counsellor menu. Owner/admin only.
    expect(item!.requiredRoleKeys).toEqual(["owner", "admin"]);
  });

  it("gates Health and Store nav on their read permissions (roles QA 2026-12-20)", () => {
    // Counsellor/HOD/Exam hold neither: health is owner/admin/health
    // officer only, store is owner/admin/storekeeper/bursar.
    expect(NAV_ITEMS.find((i) => i.href === "/health")!.requiredPermission).toBe("health.read");
    expect(NAV_ITEMS.find((i) => i.href === "/store")!.requiredPermission).toBe("store.read");
  });

  it("lists Guardians as live, pointing at the roster, gated on guardian.read", () => {
    const item = NAV_ITEMS.find((i) => i.label === "Parents & guardians");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    // The roster itself — not /guardians/import, which is how parents are
    // added, not where a school sees who can get into the portal.
    expect(item!.href).toBe("/guardians");
    expect(item!.requiredPermission).toBe("guardian.read");
  });

  it("lists Announcements as live, gated on the SEND permission rather than read", () => {
    const item = NAV_ITEMS.find((i) => i.label === "Announcements");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    expect(item!.href).toBe("/announcements");
    // Every staff role reads announcements; only owner/admin send them, and
    // this page is the sending desk. Gating on announcement.read would show a
    // teacher and a bursar a compose form the API refuses.
    expect(item!.requiredPermission).toBe("announcement.create");
  });

  it("has no reference left to the /lesson-notes route that never existed", () => {
    const all = [...NAV_ITEMS, ...LATER_PHASE_ITEMS];
    expect(all.some((i) => i.href === "/lesson-notes")).toBe(false);
  });

  it("never lists a shipped feature under Coming soon", () => {
    for (const href of SHIPPED_HREFS) {
      expect(LATER_PHASE_ITEMS.some((i) => i.href === href)).toBe(false);
    }
  });

  it("keeps every Coming soon item disabled, and every live item enabled", () => {
    expect(LATER_PHASE_ITEMS.every((i) => !i.enabled)).toBe(true);
    expect(NAV_ITEMS.every((i) => i.enabled)).toBe(true);
  });

  it("lists What's new as live for every signed-in role, with no permission gate", () => {
    const item = NAV_ITEMS.find((i) => i.label === "What's new");
    expect(item).toBeDefined();
    expect(item!.enabled).toBe(true);
    expect(item!.href).toBe("/what-changed");
    // No permission and no school module: a bursar, librarian or secretary
    // who reaches this shell must see it too (docs/modules/what-changed.md).
    expect(item!.requiredPermission).toBeUndefined();
    expect(item!.requiredAnyPermission).toBeUndefined();
    expect(item!.module).toBeUndefined();
  });

  it("uses unique hrefs across both lists", () => {
    const hrefs = [...NAV_ITEMS, ...LATER_PHASE_ITEMS].map((i) => i.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });
});

// Sprint 3 duty entries + attendance honesty (M10), appended as its own
// describe so the original nav guards above stay untouched.

describe("sprint 3 duty nav", () => {
  it("take-attendance launcher requires marking, not reading", () => {
    expect(PRIMARY_TASKS.find((t) => t.key === "take-attendance")?.permission)
      .toBe("attendance.mark");
    expect(NAV_ITEMS.find((i) => i.id === "attendance")).toMatchObject({
      label: "Attendance",
      requiredPermission: "attendance.read",
    });
  });

  it("HOD gets results review + school timetable, permission-gated", () => {
    const items = teacherDutyNavItems(
      ["teacher", "hod_coordinator"],
      ["reports.completeness.read", "timetable.read"],
    );
    expect(items.map((i) => i.href)).toEqual(["/reports", "/timetable"]);
    expect(teacherDutyNavItems(["teacher", "hod_coordinator"], [])).toEqual([]);
  });

  it("Exam Officer gets results collation; counsellor gets welfare cases", () => {
    expect(
      teacherDutyNavItems(["teacher", "exam_officer"], ["reports.completeness.read"])
        .map((i) => i.label),
    ).toEqual(["Results collation"]);
    expect(
      teacherDutyNavItems(["teacher", "guidance_counsellor"], ["behaviour.read"])
        .map((i) => i.href),
    ).toEqual(["/behaviour"]);
  });

  it("plain teacher and deputies get no duty entries here", () => {
    expect(teacherDutyNavItems(["teacher"], ["reports.completeness.read", "behaviour.read"]))
      .toEqual([]);
    expect(teacherDutyNavItems(["vice_principal"], ["reports.completeness.read"])).toEqual([]);
  });

  it("gates Settings on school.update, not school.read (roles QA 2026-12-20)", () => {
    for (const href of ["/settings", "/settings/modules"]) {
      const item = NAV_ITEMS.find((i) => i.href === href);
      expect(item, href).toBeDefined();
      expect(item!.requiredPermission).toBe("school.update");
    }
  });
});
