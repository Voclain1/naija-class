import { describe, expect, it } from "vitest";

import { activeHref, buildNavBlocks, FLAT_MENU_MAX, matchesNavSearch, NAV_GROUP_LABELS } from "./nav-groups";
import { NAV_ITEMS, type NavItem } from "./nav-items";

// The menu families (nav-groups.ts, 2026-10-19). What a member of staff
// relies on: every page has a home, a short menu is never a maze, and the
// page you are on is lit exactly once.

describe("admin menu families", () => {
  it("puts every admin page in a family, except Dashboard, Fees & payments, My profile and What's new", () => {
    // What changed (2026-12-19) stands alone like My profile: it is about
    // the product, not a family of school work, and every role sees it.
    const alone = ["/dashboard", "/finance/dashboard", "/settings/profile", "/what-changed"];
    for (const item of NAV_ITEMS) {
      if (alone.includes(item.href)) expect(item.group).toBeUndefined();
      else expect(item.group, item.label).toBeDefined();
    }
  });

  it("folds the full owner menu into sections, Dashboard first", () => {
    const blocks = buildNavBlocks(NAV_ITEMS);
    expect(blocks[0]).toMatchObject({ kind: "item", item: { href: "/dashboard" } });
    const sections = blocks.filter((b) => b.kind === "group").map((b) => b.label);
    expect(sections).toEqual([
      "Students",
      "Academics",
      "Staff",
      "Communication",
      "Examinations & results",
      "Student welfare",
      "Facilities",
      "Reports",
      "School setup",
    ]);
    // Daily work first: Fees stands second, right after Dashboard, and
    // My profile / What's new close the menu.
    expect(blocks[1]).toMatchObject({ kind: "item", item: { href: "/finance/dashboard" } });
    expect(blocks.at(-1)).toMatchObject({ kind: "item", item: { href: "/what-changed" } });
    const students = blocks.find((b) => b.kind === "group" && b.label === "Students");
    expect(students && students.kind === "group" ? students.items.map((i) => i.href) : []).toEqual([
      "/students", "/enrollments", "/guardians", "/admissions", "/students/import", "/enrollments/promote", "/id-cards/students",
    ]);
    // Bursary (the Finance pages, which have their own tabs) stands alone;
    // Staff is a section now that Staff ID cards sit beside it.
    expect(blocks).toContainEqual({ kind: "item", item: expect.objectContaining({ href: "/finance/dashboard" }) });
    const staff = blocks.find((b) => b.kind === "group" && b.label === "Staff");
    expect(staff && staff.kind === "group" ? staff.items.map((i) => i.href) : []).toEqual(["/staff", "/staff-attendance", "/hr", "/id-cards/staff"]);
  });

  it("orders a teacher menu: Dashboard first, My classes before Examinations, Profile last", () => {
    // Mirrors the teacher shell's BASE_ITEMS + Profile (teacher/sidebar.tsx).
    const item = (label: string, href: string, group?: NavItem["group"]): NavItem =>
      ({ ...NAV_ITEMS[0]!, label, href, group });
    const teacher: NavItem[] = [
      item("Dashboard", "/teacher/dashboard"),
      item("Classes", "/teacher/classes", "my-classes"),
      item("Attendance", "/teacher/attendance", "my-classes"),
      item("Homework", "/teacher/homework", "my-classes"),
      item("Lesson notes", "/teacher/lesson-plans", "lessons"),
      item("Scheme of work", "/teacher/curriculum", "lessons"),
      item("Gradebook", "/teacher/gradebook", "results"),
      item("Report cards", "/teacher/report-cards", "results"),
      item("Exam papers", "/teacher/exam-papers", "results"),
      item("Calendar", "/teacher/calendar", "school"),
      item("School news", "/teacher/news", "school"),
      item("Profile", "/teacher/profile"),
    ];
    const blocks = buildNavBlocks(teacher);
    expect(blocks.map((b) => (b.kind === "item" ? b.item.label : b.label))).toEqual([
      "Dashboard", "My classes", "Lesson notes", "Examinations & results", "School", "Profile",
    ]);
  });

  it("keeps every page reachable: each one is in exactly one block", () => {
    const blocks = buildNavBlocks(NAV_ITEMS);
    const hrefs = blocks.flatMap((b) => (b.kind === "item" ? [b.item.href] : b.items.map((i) => i.href)));
    expect(hrefs.sort()).toEqual(NAV_ITEMS.map((i) => i.href).sort());
  });

  it("gives a short menu (a librarian's, a bursar's) as a plain list", () => {
    const few = NAV_ITEMS.slice(0, FLAT_MENU_MAX);
    expect(buildNavBlocks(few).every((b) => b.kind === "item")).toBe(true);
  });

  it("lights the longest matching page only", () => {
    expect(activeHref(NAV_ITEMS, "/report-cards/pins")).toBe("/report-cards/pins");
    expect(activeHref(NAV_ITEMS, "/report-cards/abc")).toBe("/report-cards");
    expect(activeHref(NAV_ITEMS, "/settings/grading/edit")).toBe("/settings/grading");
    expect(activeHref(NAV_ITEMS, "/settings/school")).toBe("/settings");
    expect(activeHref(NAV_ITEMS, "/nowhere")).toBeNull();
  });

  it("finds pages by everyday words as well as their names", () => {
    const find = (q: string) => NAV_ITEMS.filter((i) => matchesNavSearch(i, q)).map((i) => i.label);
    expect(find("fees")).toContain("Fees & payments");
    expect(find("finance")).toContain("Fees & payments");
    expect(find("parents")).toContain("Parents & guardians");
    expect(find("salary")).toContain("Fees & payments");
    expect(find("exeat")).toContain("Boarding");
    expect(find("STUDENT WELFARE")).toEqual(["Behaviour & discipline", "Health records", "Sickbay"]);
  });

  it("labels every family it uses", () => {
    const item = (group: NavItem["group"]): NavItem => ({ ...NAV_ITEMS[1]!, href: `/${group}`, group });
    for (const key of Object.keys(NAV_GROUP_LABELS) as NavItem["group"][]) {
      expect(NAV_GROUP_LABELS[key!]).toBeTruthy();
      expect(matchesNavSearch(item(key), NAV_GROUP_LABELS[key!])).toBe(true);
    }
  });
});
