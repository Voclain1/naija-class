import { describe, expect, it } from "vitest";

import {
  dashboardGroup, formatMinutes, isMobileCredential, matchesPersonSearch,
  minutesToTime, outcomeLabel, personContext, personLabel, scanFeedback,
  shortHolderId, timeToMinutes, todayLagos,
} from "./logic";

describe("smart attendance logic", () => {
  it("uses the Lagos school day", () => {
    // 23:30 UTC is already the next day in Lagos (UTC+1).
    expect(todayLagos(new Date("2026-12-13T23:30:00Z"))).toBe("2026-12-14");
    expect(todayLagos(new Date("2026-12-13T10:00:00Z"))).toBe("2026-12-13");
  });
  it("formats minutes and times", () => {
    expect(formatMinutes(45)).toBe("45m");
    expect(formatMinutes(125)).toBe("2h 5m");
    expect(formatMinutes(null)).toBe("—");
    expect(minutesToTime(450)).toBe("07:30");
    expect(timeToMinutes("07:30")).toBe(450);
    expect(timeToMinutes("25:00")).toBeNull();
  });
  it("labels outcomes and feedback without simulating confirmation", () => {
    expect(outcomeLabel("ALREADY_IN")).toBe("Already in");
    expect(scanFeedback("RECORDED", "IN").tone).toBe("success");
    expect(scanFeedback("ALREADY_IN", "IN").tone).toBe("duplicate");
    expect(scanFeedback("NO_OPEN_VISIT", "OUT").tone).toBe("warning");
  });
  it("names people from the read identity, with a reference fallback", () => {
    const student = {
      displayName: "Ada Fixture",
      classLevel: { id: "l1", name: "JSS 1" },
      classArm: { id: "a1", name: "A" },
      staffRoles: [],
    };
    const staff = {
      displayName: "Bola Fixture",
      classLevel: null,
      classArm: null,
      staffRoles: [{ id: "r1", name: "Teacher" }],
    };
    const unnamed = { displayName: null, classLevel: null, classArm: null, staffRoles: [] };
    expect(personLabel(student, "holder-1")).toBe("Ada Fixture");
    expect(personContext(student)).toBe("JSS 1 · A");
    expect(personContext(staff)).toBe("Teacher");
    expect(personLabel(unnamed, "12345678-1234-1234-1234-123456789abc")).toBe("…789abc");
    expect(matchesPersonSearch(student, "holder-1", "ada")).toBe(true);
    expect(matchesPersonSearch(student, "holder-1", "jss")).toBe(true);
    expect(matchesPersonSearch(staff, "holder-2", "teacher")).toBe(true);
    expect(matchesPersonSearch(student, "holder-1", "bola")).toBe(false);
  });
  it("reads dashboard groups, zero-filling a missing kind", () => {
    const dashboard = {
      day: "2026-12-13",
      groups: [
        { kind: "STUDENT" as const, checkedIn: 3, inside: 2, late: 1, completedMinutes: 90, missingCheckout: 0, reviewRequired: 1 },
      ],
      sequenceExceptions: 2,
    };
    expect(dashboardGroup(dashboard, "STUDENT").inside).toBe(2);
    expect(dashboardGroup(dashboard, "STAFF")).toMatchObject({ kind: "STAFF", checkedIn: 0, inside: 0 });
    expect(dashboardGroup(null, "STUDENT").checkedIn).toBe(0);
  });
  it("recognises rotating mobile credentials", () => {
    expect(isMobileCredential(`sk-presence:v1:${"a".repeat(43)}`)).toBe(true);
    expect(isMobileCredential("printed-card-code")).toBe(false);
    expect(shortHolderId("12345678-1234-1234-1234-123456789abc")).toBe("…789abc");
  });
});
