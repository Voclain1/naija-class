import { describe, expect, it } from "vitest";

import {
  deriveStatus,
  isLateClockIn,
  lagosDateString,
  lagosMinuteOfDay,
} from "./staff-attendance.service.js";

// Staff attendance (2026-12-19) — pure day/status logic. Fictional times
// only; no database. Lagos is UTC+1, so 06:30Z is 07:30 in Lagos.
const settings = { startMinute: 450, lateGraceMinutes: 15 }; // 07:30 + 15m
const record = (overrides: Partial<Parameters<typeof deriveStatus>[0]> = {}) => ({
  status: "PRESENT",
  clockInAt: new Date("2026-12-19T06:20:00Z"),
  clockOutAt: new Date("2026-12-19T14:00:00Z"),
  expectedStartMinute: 450,
  lateGraceMinutes: 15,
  note: null,
  correctedBy: null,
  ...overrides,
});

describe("staff attendance Lagos day", () => {
  it("rolls the date at Lagos midnight, not UTC midnight", () => {
    expect(lagosDateString(new Date("2026-12-19T22:59:00Z"))).toBe("2026-12-19");
    expect(lagosDateString(new Date("2026-12-19T23:00:00Z"))).toBe("2026-12-20");
    expect(lagosMinuteOfDay(new Date("2026-12-19T06:30:00Z"))).toBe(450);
  });

  it("late means after start plus grace, boundary inclusive", () => {
    expect(isLateClockIn(new Date("2026-12-19T06:45:00Z"), 450, 15)).toBe(false); // 07:45 Lagos
    expect(isLateClockIn(new Date("2026-12-19T06:46:00Z"), 450, 15)).toBe(true);
  });
});

describe("staff attendance derived status", () => {
  const today = "2026-12-19";
  const morning = new Date("2026-12-19T06:00:00Z"); // 07:00 Lagos, before start+grace
  const midday = new Date("2026-12-19T11:00:00Z"); // 12:00 Lagos

  it("no record: not clocked in yet early, absent after start+grace and on past days", () => {
    expect(deriveStatus(null, today, today, morning, settings).status).toBe(
      "NOT_CLOCKED_IN_YET",
    );
    expect(deriveStatus(null, today, today, midday, settings).status).toBe("ABSENT");
    expect(deriveStatus(null, "2026-12-18", today, morning, settings).status).toBe("ABSENT");
  });

  it("open record from a past day is not-clocked-out, keeping wasLate", () => {
    const open = record({
      status: "LATE",
      clockInAt: new Date("2026-12-18T07:10:00Z"), // 08:10 Lagos
      clockOutAt: null,
    });
    expect(deriveStatus(open, "2026-12-18", today, midday, settings)).toEqual({
      status: "NOT_CLOCKED_OUT",
      wasLate: true,
    });
  });

  it("open record today is still present/late, not an error state", () => {
    const open = record({ clockOutAt: null });
    expect(deriveStatus(open, today, today, midday, settings).status).toBe("PRESENT");
  });

  it("excused and corrected absent stay as stored", () => {
    const excused = record({ status: "EXCUSED", clockInAt: null, clockOutAt: null });
    expect(deriveStatus(excused, "2026-12-18", today, midday, settings).status).toBe(
      "EXCUSED",
    );
  });
});
