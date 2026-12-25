import { describe, expect, it } from "vitest";

import {
  adjacentId,
  canOpenAdmissionDocuments,
  canSeeStudentHealth,
  positionLabel,
  slideoverUrl,
} from "./detail-slideover";

// The detail-slideover queue rules: Prev/Next stay inside the filtered
// list, the deep link preserves the page's other parameters, and the two
// sensitive-section gates (admissions documents, student health) match the
// API's role lists exactly. Fictional ids only.

describe("adjacentId / positionLabel", () => {
  const ids = ["a", "b", "c"];

  it("steps within the visible list and stops at both ends", () => {
    expect(adjacentId(ids, "b", -1)).toBe("a");
    expect(adjacentId(ids, "b", 1)).toBe("c");
    expect(adjacentId(ids, "a", -1)).toBeNull();
    expect(adjacentId(ids, "c", 1)).toBeNull();
  });

  it("a deep-linked record outside the filter cannot step and has no position", () => {
    expect(adjacentId(ids, "elsewhere", 1)).toBeNull();
    expect(adjacentId(ids, "elsewhere", -1)).toBeNull();
    expect(positionLabel(ids, "elsewhere")).toBeNull();
  });

  it("labels the position in the filtered list", () => {
    expect(positionLabel(ids, "a")).toBe("1 of 3");
    expect(positionLabel(ids, "c")).toBe("3 of 3");
    expect(positionLabel([], "a")).toBeNull();
  });
});

describe("slideoverUrl", () => {
  it("sets and removes the panel record, preserving other parameters", () => {
    expect(slideoverUrl("/students", "", "student", "s1")).toBe(
      "/students?student=s1",
    );
    expect(slideoverUrl("/students", "status=ACTIVE", "student", "s1")).toBe(
      "/students?status=ACTIVE&student=s1",
    );
    expect(
      slideoverUrl("/students", "status=ACTIVE&student=s1", "student", null),
    ).toBe("/students?status=ACTIVE");
    expect(slideoverUrl("/admissions", "application=a1", "application", null)).toBe(
      "/admissions",
    );
  });

  it("stepping replaces the record in place", () => {
    expect(slideoverUrl("/students", "student=s1", "student", "s2")).toBe(
      "/students?student=s2",
    );
  });
});

describe("sensitive-section gates", () => {
  it("admissions documents open for owner, admin and the Admissions officer only", () => {
    for (const key of ["owner", "admin", "admission_officer"]) {
      expect(canOpenAdmissionDocuments([key])).toBe(true);
    }
    // Deputies and the rest of leadership review without documents; the
    // Secretary reads the list. A teacher who is also the officer opens.
    for (const key of [
      "principal",
      "head_teacher",
      "vice_principal",
      "assistant_head_teacher",
      "secretary",
      "teacher",
      "bursar",
    ]) {
      expect(canOpenAdmissionDocuments([key])).toBe(false);
    }
    expect(canOpenAdmissionDocuments(["teacher", "admission_officer"])).toBe(true);
    expect(canOpenAdmissionDocuments([])).toBe(false);
  });

  it("student health is owner, admin and health officer only", () => {
    for (const key of ["owner", "admin", "health_officer"]) {
      expect(canSeeStudentHealth([key])).toBe(true);
    }
    for (const key of [
      "principal",
      "vice_principal",
      "secretary",
      "teacher",
      "bursar",
      "guidance_counsellor",
      "exam_officer",
    ]) {
      expect(canSeeStudentHealth([key])).toBe(false);
    }
    expect(canSeeStudentHealth([])).toBe(false);
  });
});
