import { describe, expect, it } from "vitest";

import { foldVisits, lagosMinute } from "./presence-engine.js";

function event(id: string, action: string, time: string, referenceId: string | null = null) {
  return { id, action, referenceId, capturedAt: new Date(`2026-12-13T${time}:00.000Z`) };
}

describe("gate visit projection", () => {
  it("counts only completed visits and preserves another open check-in", () => {
    const rows = [
      event("1", "IN", "06:30"), event("2", "OUT", "10:00"),
      event("3", "IN", "10:15"), event("4", "OUT", "15:00"),
      event("5", "IN", "15:20"),
    ];
    expect(foldVisits(rows)).toEqual({
      firstIn: rows[0]!.capturedAt, lastOut: rows[3]!.capturedAt,
      openSince: rows[4]!.capturedAt, completedMinutes: 495, reviewRequired: false,
    });
  });

  it("flags an orphaned departure after voiding the corresponding arrival", () => {
    const rows = [
      event("1", "IN", "06:00"), event("3", "VOID", "06:00", "1"), event("2", "OUT", "10:00"),
    ];
    expect(foldVisits(rows)).toEqual({
      firstIn: null, lastOut: null, openSince: null, completedMinutes: 0, reviewRequired: true,
    });
  });

  it("uses Lagos midnight for the minute-of-day calculation", () => {
    expect(lagosMinute(event("one", "IN", "22:59").capturedAt)).toBe(1439);
    expect(lagosMinute(event("two", "IN", "23:00").capturedAt)).toBe(0);
  });
});
