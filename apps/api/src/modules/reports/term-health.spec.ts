import { describe, expect, it } from "vitest";

import { computeTermHealth, TERM_ENDING_SOON_DAYS } from "./term-health.js";

// #627 — unit spec over a fake tenant handle: computeTermHealth is one raw
// query plus signal shaping, so the row is stubbed and the shaping (the part
// that changed) is asserted exactly. SQL itself is covered by the dashboard /
// completeness integration specs against a real DB.

const current = {
  id: "term-1",
  name: "First Term",
  start_date: "2026-09-01",
  end_date: "2026-12-15",
  academic_year_id: "year-1",
};
const next = {
  id: "term-2",
  name: "Second Term",
  start_date: "2027-01-05",
  end_date: "2027-04-01",
  academic_year_id: "year-1",
};

function fakeDb(row: Record<string, unknown>) {
  return {
    $queryRawUnsafe: async () => [
      {
        has_current: 1,
        current_ended: false,
        current_end: current.end_date,
        days_until_end: 60,
        current_term: current,
        next_term: next,
        selected_term: current,
        previous_term: null,
        later_term_exists: true,
        has_selected: 1,
        active_students: 10,
        enrolled: 10,
        prev_enrolled: 10,
        arms_no_form: [],
        arms_no_subject: [],
        ...row,
      },
    ],
  } as never;
}

describe("computeTermHealth term lifecycle (#627)", () => {
  it("warns when the current term ends within the ending-soon window, with rollover data", async () => {
    const signals = await computeTermHealth(
      fakeDb({ days_until_end: TERM_ENDING_SOON_DAYS }),
      "school-1",
      null,
      "2026-12-01",
    );
    const soon = signals.find((s) => s.code === "CURRENT_TERM_ENDING_SOON");
    expect(soon).toBeTruthy();
    expect(soon?.daysUntilEnd).toBe(TERM_ENDING_SOON_DAYS);
    expect(soon?.term?.id).toBe("term-1");
    expect(soon?.nextTerm?.id).toBe("term-2");
    expect(soon?.href).toBe("/enrollments/promote?sourceTermId=term-1&targetTermId=term-2");
  });

  it("does not warn outside the window, or before the term has started", async () => {
    const early = await computeTermHealth(
      fakeDb({ days_until_end: TERM_ENDING_SOON_DAYS + 1 }),
      "school-1",
      null,
      "2026-11-30",
    );
    expect(early.map((s) => s.code)).not.toContain("CURRENT_TERM_ENDING_SOON");

    const future = await computeTermHealth(
      fakeDb({ days_until_end: 5 }),
      "school-1",
      null,
      "2026-08-20", // before current.startDate
    );
    expect(future.map((s) => s.code)).not.toContain("CURRENT_TERM_ENDING_SOON");
  });

  it("ended current term carries daysSinceEnd and the exact promote href; next term named", async () => {
    const signals = await computeTermHealth(
      fakeDb({ current_ended: true, days_until_end: -3 }),
      "school-1",
      null,
      "2026-12-18",
    );
    const ended = signals.find((s) => s.code === "CURRENT_TERM_ENDED");
    expect(ended?.daysSinceEnd).toBe(3);
    expect(ended?.daysUntilEnd).toBeNull();
    expect(ended?.href).toBe("/enrollments/promote?sourceTermId=term-1&targetTermId=term-2");
    const notCurrent = signals.find((s) => s.code === "NEXT_TERM_NOT_CURRENT");
    expect(notCurrent?.message).toContain("Second Term");
    expect(notCurrent?.nextTerm?.id).toBe("term-2");
  });

  it("enrollment not rolled over links the exact source/target pair", async () => {
    const signals = await computeTermHealth(
      fakeDb({
        enrolled: 0,
        prev_enrolled: 8,
        selected_term: next,
        previous_term: current,
      }),
      "school-1",
      "term-2",
      "2026-11-01",
    );
    const rollover = signals.find((s) => s.code === "ENROLLMENT_NOT_ROLLED_OVER");
    expect(rollover?.href).toBe("/enrollments/promote?sourceTermId=term-1&targetTermId=term-2");
    expect(rollover?.previousTerm?.id).toBe("term-1");
    expect(rollover?.term?.id).toBe("term-2");
  });
});
