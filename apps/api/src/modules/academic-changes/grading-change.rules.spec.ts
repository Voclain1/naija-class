import { describe, expect, it } from "vitest";

import { convertScore, generateComponentKey, hashOf, slugifyLabel, stableJson, summariseComponents } from "./grading-change.rules";

describe("convertScore", () => {
  it("scales proportionally and rounds as chosen", () => {
    const p = { marks: 15, sourceMarks: 20, targetMarks: 30 };
    expect(convertScore({ ...p, rounding: "HALF_UP" })).toBe(23);
    expect(convertScore({ ...p, rounding: "FLOOR" })).toBe(22);
    expect(convertScore({ ...p, rounding: "CEIL" })).toBe(23);
  });
  it("keeps the extremes exact in every mode", () => {
    for (const rounding of ["HALF_UP", "FLOOR", "CEIL"] as const) {
      expect(convertScore({ marks: 0, sourceMarks: 20, targetMarks: 30, rounding })).toBe(0);
      expect(convertScore({ marks: 20, sourceMarks: 20, targetMarks: 30, rounding })).toBe(30);
    }
  });
  it("never exceeds the new column's marks", () => {
    for (let m = 0; m <= 37; m += 1) {
      expect(convertScore({ marks: m, sourceMarks: 37, targetMarks: 11, rounding: "CEIL" })).toBeLessThanOrEqual(11);
    }
  });
  it("refuses impossible input instead of guessing", () => {
    expect(() => convertScore({ marks: 21, sourceMarks: 20, targetMarks: 30, rounding: "HALF_UP" })).toThrow(RangeError);
    expect(() => convertScore({ marks: 1, sourceMarks: 0, targetMarks: 30, rounding: "HALF_UP" })).toThrow(RangeError);
  });
  it("converts to and from zero-mark columns without dividing by zero", () => {
    for (const rounding of ["HALF_UP", "FLOOR", "CEIL"] as const) {
      expect(convertScore({ marks: 0, sourceMarks: 0, targetMarks: 30, rounding })).toBe(0);
      expect(convertScore({ marks: 0, sourceMarks: 30, targetMarks: 0, rounding })).toBe(0);
      expect(convertScore({ marks: 7, sourceMarks: 20, targetMarks: 0, rounding })).toBe(0);
    }
  });
});

describe("keys and hashes", () => {
  it("generates stable, unique, safe keys", () => {
    expect(slugifyLabel("Midterm Test!")).toBe("midterm-test");
    expect(slugifyLabel("???")).toBe("column");
    expect(generateComponentKey("Exam", new Set(["exam"]))).toBe("exam-2");
  });
  it("hashes independent of key order", () => {
    expect(stableJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(stableJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
    expect(hashOf({ a: 1 })).not.toBe(hashOf({ a: 2 }));
  });
  it("summarises columns for people", () => {
    expect(summariseComponents([{ label: "Midterm", weight: 30 }, { label: "Exam", weight: 70 }])).toBe("Midterm 30 + Exam 70");
  });
});
