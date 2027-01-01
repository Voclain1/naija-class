import { describe, expect, it } from "vitest";

import { adjacentId, bottomSheetUrl, positionLabel } from "./bottom-sheet";

// Waves 11-12: sheet Prev/Next stay inside the visible list, the deep
// link preserves other parameters, and the pathname is never rewritten —
// a parent at a school address keeps /parents, a student keeps /student.

describe("adjacentId / positionLabel", () => {
  const ids = ["a", "b", "c"];
  it("steps within the list and stops at both ends", () => {
    expect(adjacentId(ids, "b", -1)).toBe("a");
    expect(adjacentId(ids, "b", 1)).toBe("c");
    expect(adjacentId(ids, "a", -1)).toBeNull();
    expect(adjacentId(ids, "c", 1)).toBeNull();
  });
  it("a deep-linked record outside the list cannot step", () => {
    expect(adjacentId(ids, "elsewhere", 1)).toBeNull();
    expect(positionLabel(ids, "elsewhere")).toBeNull();
    expect(positionLabel(ids, "b")).toBe("2 of 3");
  });
});

describe("bottomSheetUrl", () => {
  it("sets/removes the record, preserving other parameters", () => {
    expect(bottomSheetUrl("/announcements", "", "notice", "n1")).toBe(
      "/announcements?notice=n1",
    );
    expect(
      bottomSheetUrl("/students/s1", "invoice=i1", "invoice", null),
    ).toBe("/students/s1");
  });
  it("keeps the reached pathname exactly (school-hosted + student)", () => {
    expect(bottomSheetUrl("/parents/announcements", "", "notice", "n1")).toBe(
      "/parents/announcements?notice=n1",
    );
    expect(bottomSheetUrl("/student", "", "term", "t1")).toBe(
      "/student?term=t1",
    );
  });
});
