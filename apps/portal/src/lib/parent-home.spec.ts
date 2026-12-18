import { describe, expect, it } from "vitest";

import {
  attendanceTodayLabel,
  dueDateLabel,
  familyBalanceKobo,
  homeworkDueLabel,
  nextDueDate,
  switchChildPath,
  childIdFromPath,
} from "./parent-home";

const invoice = (over: Partial<Parameters<typeof familyBalanceKobo>[0][number]> = {}) => ({
  status: "ISSUED",
  totalDue: 5_000_000,
  totalPaid: 2_000_000,
  dueDate: "2027-01-12",
  ...over,
});

describe("familyBalanceKobo", () => {
  it("adds payable balances across children and ignores paid/draft/cancelled", () => {
    expect(
      familyBalanceKobo([
        invoice(),
        invoice({ totalDue: 500_000, totalPaid: 0 }),
        invoice({ status: "PAID", totalPaid: 5_000_000 }),
        invoice({ status: "DRAFT" }),
        invoice({ status: "CANCELLED" }),
      ]),
    ).toBe(3_500_000);
  });

  it("never goes negative on an overpaid invoice", () => {
    expect(familyBalanceKobo([invoice({ totalPaid: 6_000_000 })])).toBe(0);
  });
});

describe("nextDueDate / dueDateLabel", () => {
  it("picks the earliest date still owing", () => {
    expect(
      nextDueDate([
        invoice({ dueDate: "2027-02-01" }),
        invoice({ dueDate: "2027-01-12" }),
        invoice({ status: "PAID", dueDate: "2026-12-01", totalPaid: 5_000_000 }),
      ]),
    ).toBe("2027-01-12");
  });

  it("says overdue / due today in plain words, and stays quiet once paid", () => {
    expect(dueDateLabel("2026-12-01", "2026-12-19")).toContain("overdue");
    expect(dueDateLabel("2026-12-19", "2026-12-19")).toContain("Due today");
    expect(dueDateLabel("2026-12-01", "2026-12-19", false)).not.toContain("overdue");
    expect(dueDateLabel(null, "2026-12-19")).toBeNull();
  });
});

describe("attendanceTodayLabel", () => {
  it("a missing mark is not absence", () => {
    expect(attendanceTodayLabel(null)).toBe("Attendance not marked yet today");
    expect(attendanceTodayLabel(undefined)).toBe("Attendance not marked yet today");
    expect(attendanceTodayLabel("ABSENT")).toBe("Marked absent today");
    expect(attendanceTodayLabel("PRESENT")).toBe("In school today");
  });
});

describe("homeworkDueLabel", () => {
  it("counts plainly", () => {
    expect(homeworkDueLabel(0, 0)).toBe("No homework due");
    expect(homeworkDueLabel(1, 0)).toBe("1 homework due");
    expect(homeworkDueLabel(3, 1)).toBe("3 homework due · 1 overdue");
  });
});

describe("child switcher paths", () => {
  it("keeps the section and strips the school-address prefix", () => {
    expect(switchChildPath("/students/a/results", "b")).toBe("/students/b/results");
    expect(switchChildPath("/parents/students/a/attendance", "b")).toBe("/students/b/attendance");
    expect(switchChildPath("/messages", "b")).toBe("/students/b");
    expect(childIdFromPath("/parents/students/a")).toBe("a");
    expect(childIdFromPath("/announcements")).toBeNull();
  });
});
