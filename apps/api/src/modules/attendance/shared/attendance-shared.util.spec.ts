import { describe, expect, it } from "vitest";

import { classifyAttendanceDate, type AttendanceTermRef } from "./attendance-shared.util.js";

// #627 — pure classification behind resolveTermForDate's coded errors.

const term = (id: string, name: string, startDate: string, endDate: string, isCurrent = false): AttendanceTermRef => ({
  id,
  name,
  startDate,
  endDate,
  isCurrent,
  academicYearId: "year-1",
});
const first = term("t1", "First Term", "2026-09-01", "2026-12-15", true);
const second = term("t2", "Second Term", "2027-01-05", "2027-04-01");
const base = { today: "2026-12-18", containingTerm: null, previousTerm: null, nextTerm: null, currentTerm: first };

describe("classifyAttendanceDate (#627)", () => {
  it("future date inside a future term → IN_FUTURE_TERM naming that term", () => {
    const d = classifyAttendanceDate({ ...base, date: "2027-02-01", containingTerm: second, previousTerm: first, nextTerm: null });
    expect(d.code).toBe("IN_FUTURE_TERM");
    expect(d.nearestTerm?.name).toBe("Second Term");
  });

  it("future date in no term → FUTURE_DATE", () => {
    const d = classifyAttendanceDate({ ...base, date: "2026-12-25", previousTerm: first, nextTerm: second });
    expect(d.code).toBe("FUTURE_DATE");
  });

  it("before the first term / between terms / after the last term", () => {
    expect(
      classifyAttendanceDate({ ...base, today: "2026-08-01", date: "2026-08-01", nextTerm: first }).code,
    ).toBe("BEFORE_FIRST_TERM");
    const between = classifyAttendanceDate({ ...base, date: "2026-12-18", previousTerm: first, nextTerm: second });
    expect(between.code).toBe("BETWEEN_TERMS");
    expect(between.previousTerm?.name).toBe("First Term");
    expect(between.nextTerm?.name).toBe("Second Term");
    expect(
      classifyAttendanceDate({ ...base, date: "2026-12-18", previousTerm: first, currentTerm: first }).code,
    ).toBe("AFTER_LAST_TERM");
  });

  it("no terms at all → NO_TERMS_CONFIGURED", () => {
    expect(classifyAttendanceDate({ ...base, date: "2026-12-18", currentTerm: null }).code).toBe(
      "NO_TERMS_CONFIGURED",
    );
  });

  it("ended current term with a next term carries the rollover link", () => {
    const d = classifyAttendanceDate({ ...base, date: "2026-12-18", previousTerm: first, nextTerm: second });
    expect(d.rollover).toEqual({
      sourceTermId: "t1",
      targetTermId: "t2",
      href: "/enrollments/promote?sourceTermId=t1&targetTermId=t2",
    });
  });
});
