import { describe, expect, it } from "vitest";

import {
  groupDestinations,
  guardianDestinations,
  staffDestinations,
  studentDestinations,
  type StaffContext,
} from "./destinations";

// Who sees what in the menu and on the dashboard grid — one list, both views.

const base: StaffContext = {
  roles: [],
  permissions: [],
  formArms: [],
  teachesSubjects: false,
  housesHostels: false,
  webConfigured: true,
};

const TEACHER: StaffContext = {
  ...base,
  roles: [{ key: "teacher" }],
  permissions: ["assessment-score.create", "lesson-plan.create", "calendar-event.read", "homework.create"],
  formArms: [{ id: "arm-1", name: "JSS 2A" }],
  teachesSubjects: true,
};

const OWNER: StaffContext = { ...base, roles: [{ key: "owner" }], permissions: ["*"] };

const BURSAR: StaffContext = {
  ...base,
  roles: [{ key: "bursar" }],
  // A bursar holds announcement.read (they read what the school sends; they
  // cannot send it) — see PHASE_3_BURSAR_PERMISSIONS.
  permissions: ["finance.dashboard.read", "finance.debtors.read", "calendar-event.read", "announcement.read", "homework.read"],
};

const keys = (ctx: StaffContext) => staffDestinations(ctx).map((d) => d.key);

describe("a teacher", () => {
  it("gets the teaching jobs, their class and their profile", () => {
    expect(keys(TEACHER)).toEqual(
      expect.arrayContaining(["marks", "attendance-arm-1", "lesson-notes", "curriculum", "comments-arm-1", "classes", "homework", "timetable", "calendar", "profile"]),
    );
  });

  it("gets NONE of the school or money screens", () => {
    for (const key of ["approvals", "students", "reports", "collections", "debtors", "website"]) {
      expect(keys(TEACHER)).not.toContain(key);
    }
  });

  it("names each form class when there is more than one", () => {
    const labels = staffDestinations({
      ...TEACHER,
      formArms: [
        { id: "a", name: "JSS 2A" },
        { id: "b", name: "JSS 2B" },
      ],
    }).map((d) => d.label);
    expect(labels).toContain("Attendance · JSS 2A");
    expect(labels).toContain("Attendance · JSS 2B");
  });

  it("is not offered marks when the server lists no subject for them", () => {
    expect(keys({ ...TEACHER, teachesSubjects: false })).not.toContain("marks");
  });
});

describe("an owner", () => {
  it("gets the school, money and website — and no teaching screen", () => {
    // Holding "*" does not make an owner a teacher: /teacher-scope/* checks
    // the ROLE, so every teaching destination would fail for them.
    expect(keys(OWNER)).toEqual(
      expect.arrayContaining(["approvals", "students", "reports", "collections", "debtors", "calendar", "website"]),
    );
    for (const key of ["marks", "lesson-notes", "curriculum", "classes", "timetable", "profile"]) {
      expect(keys(OWNER)).not.toContain(key);
    }
  });

  it("gets the behaviour decisions queue; a teacher and a bursar never do", () => {
    expect(staffDestinations(OWNER).find((d) => d.key === "discipline")?.route).toBe("/staff/discipline");
    expect(keys(TEACHER)).not.toContain("discipline");
    expect(keys(BURSAR)).not.toContain("discipline");
  });

  it("gives the owner and an admin the school website's news and photos, and nobody else", () => {
    expect(staffDestinations(OWNER).find((d) => d.key === "website-news")?.route).toBe("/staff/website");
    expect(keys({ ...base, roles: [{ key: "admin" }], permissions: ["website.manage"] })).toContain("website-news");
    // The API checks the role as well as the permission.
    expect(keys({ ...base, roles: [{ key: "teacher" }], permissions: ["website.manage"] })).not.toContain("website-news");
    expect(keys({ ...base, roles: [{ key: "admin" }], permissions: [] })).not.toContain("website-news");
    expect(keys(TEACHER)).not.toContain("website-news");
  });

  it("gets the Store; so do the Storekeeper and a bursar holding store.read, and a teacher does not", () => {
    expect(staffDestinations(OWNER).find((d) => d.key === "store")?.route).toBe("/staff/store");
    const storekeeper = staffDestinations({ ...base, roles: [{ key: "storekeeper" }], permissions: ["store.read", "store.manage", "asset.read", "asset.manage"] });
    expect(storekeeper.map((d) => d.key)).toContain("store");
    for (const key of ["students", "approvals", "collections", "library"]) expect(storekeeper.map((d) => d.key)).not.toContain(key);
    expect(keys({ ...BURSAR, permissions: [...BURSAR.permissions, "store.read"] })).toContain("store");
    expect(keys(TEACHER)).not.toContain("store");
  });

  it("gets the Library; so does the Librarian, and nothing from school or money besides", () => {
    expect(staffDestinations(OWNER).find((d) => d.key === "library")?.route).toBe("/staff/library");
    const librarian = staffDestinations({ ...base, roles: [{ key: "librarian" }], permissions: ["library.read", "library.manage", "library.lend"] });
    expect(librarian.map((d) => d.key)).toContain("library");
    for (const key of ["students", "approvals", "collections", "discipline", "health"]) expect(librarian.map((d) => d.key)).not.toContain(key);
    expect(keys(TEACHER)).not.toContain("library");
    expect(keys(BURSAR)).not.toContain("library");
  });

  it("gets Health; so does the Health officer, and nothing from school or money besides", () => {
    expect(staffDestinations(OWNER).find((d) => d.key === "health")?.route).toBe("/staff/health");
    const officer = staffDestinations({ ...base, roles: [{ key: "health_officer" }], permissions: ["health.read", "health.manage", "sickbay.manage"] });
    expect(officer.map((d) => d.key)).toContain("health");
    for (const key of ["students", "approvals", "collections", "discipline"]) expect(officer.map((d) => d.key)).not.toContain(key);
    expect(keys(TEACHER)).not.toContain("health");
    expect(keys(BURSAR)).not.toContain("health");
  });

  it("gets Bus routes with transport.read; so does the bursar, and a teacher never does", () => {
    expect(staffDestinations(OWNER).find((d) => d.key === "transport")?.route).toBe("/staff/transport");
    expect(keys({ ...BURSAR, permissions: [...BURSAR.permissions, "transport.read"] })).toContain("transport");
    expect(keys(TEACHER)).not.toContain("transport");
  });

  it("does not get a website link when this build has no website address", () => {
    expect(keys({ ...OWNER, webConfigured: false })).not.toContain("website");
  });
});

describe("a bursar", () => {
  it("gets money, the calendar and the homework lookup only", () => {
    expect(keys(BURSAR).sort()).toEqual(["announcements", "calendar", "collections", "debtors", "homework"]);
  });

  it("never gets Result PINs, which are owner/admin only", () => {
    expect(keys(BURSAR)).not.toContain("result-pins");
    expect(keys(OWNER)).toContain("result-pins");
    expect(staffDestinations(OWNER).find((d) => d.key === "result-pins")?.route).toBe("/staff/report-cards/pins");
  });

  it("gets the read-only homework lookup, never the screen that sets work", () => {
    const homework = staffDestinations(BURSAR).find((d) => d.key === "homework");
    expect(homework?.route).toBe("/staff/homework/lookup");
    expect(staffDestinations(TEACHER).find((d) => d.key === "homework")?.route).toBe("/staff/homework");
  });
});

describe("families", () => {
  it("gives a parent their children, messages, the calendar and the store prices", () => {
    expect(guardianDestinations().map((d) => d.route)).toEqual(["/students", "/announcements", "/messages", "/calendar", "/store-prices", "/settings"]);
  });

  it("gives a student the standard app — timetable, homework, results, announcements, attendance, help — and no fees or health", () => {
    expect(studentDestinations().map((d) => d.route)).toEqual([
      "/me",
      "/me/timetable",
      "/me/homework",
      "/me/results",
      "/me/announcements",
      "/me/attendance",
      "/me/calendar",
      "/me/library",
      "/me/id-card",
      // Phase 7's tutor, present as an honest "coming soon" route so the
      // menu, the path and the expectation are all in place before it works.
      "/me/tutor",
      // Safeguarding guidance + call the school; always in the menu, never
      // buried under a screen a worried child has to think to open.
      "/me/help",
    ]);
    const routes = studentDestinations().map((d) => d.route ?? "");
    expect(routes.some((r) => r.includes("fees"))).toBe(false);
    expect(routes.some((r) => r.includes("health"))).toBe(false);
  });
});

describe("menu grouping", () => {
  it("orders groups consistently and drops empty ones", () => {
    const sections = groupDestinations(staffDestinations(OWNER)).map((s) => s.group);
    expect(sections).toEqual(["School", "Money", "Calendar", "Account"]);
  });

  it("never loses a destination while grouping", () => {
    for (const ctx of [TEACHER, OWNER, BURSAR]) {
      const flat = groupDestinations(staffDestinations(ctx)).flatMap((s) => s.items);
      expect(flat).toHaveLength(staffDestinations(ctx).length);
    }
  });

  it("gives every destination exactly one of a route or a website path", () => {
    for (const ctx of [TEACHER, OWNER, BURSAR]) {
      for (const d of staffDestinations(ctx)) {
        expect(Boolean(d.route) !== Boolean(d.web)).toBe(true);
      }
    }
  });
});

describe("boarding (Phase 9 / CP6b.2)", () => {
  it("shows Boarding to admin, the House master, and a teacher who keeps a hostel — no one else", () => {
    expect(staffDestinations(OWNER).find((d) => d.key === "boarding")?.route).toBe("/staff/boarding");
    expect(keys({ ...base, roles: [{ key: "house_master" }], permissions: ["hostel.house"] })).toEqual(["boarding"]);
    const teacher = { ...TEACHER, permissions: [...TEACHER.permissions, "hostel.house"] };
    expect(keys(teacher)).not.toContain("boarding");
    expect(keys({ ...teacher, housesHostels: true })).toContain("boarding");
    expect(keys(BURSAR)).not.toContain("boarding");
  });
});

describe("messages (Phase 9 / CP8.1)", () => {
  it("shows Messages to whoever holds messages.read, and to no one else", () => {
    expect(keys({ ...base, roles: [{ key: "principal" }], permissions: ["messages.read", "messages.reply"] })).toEqual(["messages"]);
    expect(staffDestinations(OWNER).find((d) => d.key === "messages")?.route).toBe("/staff/messages");
    expect(keys({ ...base, roles: [{ key: "house_master" }], permissions: ["hostel.house"] })).not.toContain("messages");
  });
});

describe("Incidents (Phase 9 / CP11.2)", () => {
  it("is offered on behaviour.read, under Teaching for a teacher and School otherwise", () => {
    const teacher = staffDestinations({ ...TEACHER, permissions: [...TEACHER.permissions, "behaviour.read"] }).find((d) => d.key === "incidents");
    expect(teacher).toMatchObject({ route: "/staff/behaviour", group: "Teaching" });
    expect(staffDestinations(OWNER).find((d) => d.key === "incidents")).toMatchObject({ group: "School" });
    expect(keys(BURSAR)).not.toContain("incidents");
  });
});

describe("Smart Attendance (Phase 1)", () => {
  it("shows the entry only when the server grants a capability", () => {
    // No access answer yet, or an answer granting nothing: no entry, for
    // every role — including owner and form teacher.
    expect(keys(OWNER)).not.toContain("smart-attendance");
    expect(keys(TEACHER)).not.toContain("smart-attendance");
    expect(keys({ ...BURSAR, smartAttendanceAccess: false })).not.toContain("smart-attendance");
  });

  it("offers it to a form teacher under Teaching, beside the traditional register", () => {
    const destinations = staffDestinations({ ...TEACHER, smartAttendanceAccess: true });
    expect(destinations.find((d) => d.key === "smart-attendance")).toMatchObject({
      label: "Smart Attendance",
      route: "/staff/smart-attendance",
      group: "Teaching",
    });
    // Traditional class attendance is not replaced or hidden.
    expect(destinations.find((d) => d.key === "attendance-arm-1")?.route).toBe("/staff/attendance/arm-1");
  });

  it("offers it to owner/admin and to a gate operator under School", () => {
    expect(staffDestinations({ ...OWNER, smartAttendanceAccess: true })
      .find((d) => d.key === "smart-attendance")).toMatchObject({ route: "/staff/smart-attendance", group: "School" });
    // A gate operator may hold no teaching or admin role at all; the station
    // assignment is what the server reported.
    const operator = { ...base, roles: [{ key: "security" }], permissions: [], smartAttendanceAccess: true };
    expect(staffDestinations(operator).find((d) => d.key === "smart-attendance"))
      .toMatchObject({ route: "/staff/smart-attendance", group: "School" });
  });
});

describe("Sprint 3 roles (oversight, deputies, HOD, Exam Officer, Counsellor, Secretary)", () => {
  // Permission subsets copied from the seeded bundles in
  // packages/types/src/permissions.ts; role keys are what the API service
  // gates check, so both halves are exercised.
  const VICE: StaffContext = {
    ...base,
    roles: [{ key: "vice_principal" }],
    permissions: [
      "dashboard.read", "student.read", "report-card.principal-approve",
      "reports.completeness.read", "reports.analytics.read",
      "behaviour.read", "behaviour.decide", "messages.read",
      "announcement.read", "announcement.create", "calendar-event.read",
      "admission.read", "admission.review", "timetable.read",
    ],
  };
  const HOD: StaffContext = {
    ...base,
    roles: [{ key: "hod_coordinator" }],
    permissions: ["reports.completeness.read", "announcement.read", "calendar-event.read", "timetable.read"],
  };
  const EXAM: StaffContext = {
    ...base,
    roles: [{ key: "exam_officer" }],
    permissions: [
      "cbt.read", "exam-paper.read", "question.read",
      "reports.completeness.read", "student.read",
      "announcement.read", "calendar-event.read",
    ],
  };
  const COUNSELLOR: StaffContext = {
    ...base,
    roles: [{ key: "guidance_counsellor" }],
    permissions: [
      "behaviour.read", "behaviour.decide", "student.read", "messages.read",
      "announcement.read", "calendar-event.read",
    ],
  };
  const SECRETARY: StaffContext = {
    ...base,
    roles: [{ key: "secretary" }],
    permissions: [
      "student.read", "admission.read", "messages.read",
      "announcement.read", "calendar-event.read",
    ],
  };

  it("gives a Vice Principal the leadership screens the API now answers for them", () => {
    expect(keys(VICE)).toEqual(
      expect.arrayContaining([
        "approvals", "students", "discipline", "incidents", "reports",
        "messages", "announcements", "calendar", "website",
      ]),
    );
    // No result PINs, money, health records or website news: those service
    // gates stayed owner/admin (or health_officer) in Sprint 3.
    for (const key of ["result-pins", "collections", "debtors", "health", "website-news"]) {
      expect(keys(VICE)).not.toContain(key);
    }
  });

  it("gives Principal, Head Teacher and Assistant Head Teacher the same leadership set", () => {
    for (const key of ["principal", "head_teacher", "assistant_head_teacher"]) {
      const ctx = { ...VICE, roles: [{ key }] };
      expect(keys(ctx), key).toEqual(
        expect.arrayContaining(["approvals", "students", "discipline", "reports"]),
      );
    }
  });

  it("gives an HOD results completeness, and no approval/student/discipline screen", () => {
    expect(keys(HOD)).toEqual(expect.arrayContaining(["reports", "announcements", "calendar"]));
    for (const key of ["approvals", "students", "discipline"]) {
      expect(keys(HOD)).not.toContain(key);
    }
  });

  it("gives an Exam Officer exams, completeness and the student list", () => {
    expect(keys(EXAM)).toEqual(
      expect.arrayContaining(["reports", "students", "question-bank", "exam-papers", "online-exams"]),
    );
    for (const key of ["approvals", "discipline"]) expect(keys(EXAM)).not.toContain(key);
  });

  it("gives a Guidance Counsellor welfare decisions, incidents, students and messages", () => {
    expect(keys(COUNSELLOR)).toEqual(
      expect.arrayContaining(["discipline", "incidents", "students", "messages"]),
    );
    for (const key of ["approvals", "reports"]) expect(keys(COUNSELLOR)).not.toContain(key);
  });

  it("gives a Secretary students and messages, and no leadership screen", () => {
    expect(keys(SECRETARY)).toEqual(
      expect.arrayContaining(["students", "messages", "announcements", "calendar"]),
    );
    for (const key of ["approvals", "reports", "discipline"]) {
      expect(keys(SECRETARY)).not.toContain(key);
    }
  });

  it("keeps a Teacher who is also Vice Principal on both surfaces", () => {
    const both: StaffContext = {
      ...TEACHER,
      roles: [{ key: "teacher" }, { key: "vice_principal" }],
      permissions: [...TEACHER.permissions, ...VICE.permissions],
    };
    expect(keys(both)).toEqual(
      expect.arrayContaining(["marks", "classes", "approvals", "students", "reports", "discipline"]),
    );
  });

  it("still refuses a custom role holding the permissions without an approver role", () => {
    // The workflow/completeness/student services check role lists, not just
    // permissions: a custom role granted the strings alone would 403.
    const custom: StaffContext = {
      ...base,
      roles: [{ key: "custom_deputy" }],
      permissions: [
        "report-card.principal-approve", "reports.completeness.read",
        "student.read", "behaviour.decide",
      ],
    };
    for (const key of ["approvals", "reports", "students", "discipline"]) {
      expect(keys(custom)).not.toContain(key);
    }
  });
});
