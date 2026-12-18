import { describe, expect, it } from "vitest";

import { CBT_STAFF_ROLES } from "../cbt/cbt-sittings.service";
import { EXAM_PAPER_STAFF_ROLES } from "../exam-papers/exam-papers.service";
import {
  QUESTION_STAFF_ROLES,
  isWholeSchoolQuestionScope,
} from "./question-bank.service";

// Sprint 3 (B3): Exam Officer whole-school for question bank, exam papers
// and CBT — but AI question generation stays subject-scoped.
describe("exam officer whole-school scope", () => {
  it("all three exam surfaces admit the Exam Officer at the service gate", () => {
    for (const roles of [QUESTION_STAFF_ROLES, EXAM_PAPER_STAFF_ROLES, CBT_STAFF_ROLES]) {
      expect(roles).toContain("exam_officer");
      expect(roles).not.toContain("hod_coordinator");
      expect(roles).not.toContain("vice_principal");
    }
  });

  it("exam officer is whole-school except for AI generation", () => {
    expect(isWholeSchoolQuestionScope(["exam_officer"])).toBe(true);
    expect(isWholeSchoolQuestionScope(["teacher", "exam_officer"])).toBe(true);
    expect(isWholeSchoolQuestionScope(["teacher", "exam_officer"], false)).toBe(false);
    expect(isWholeSchoolQuestionScope(["exam_officer"], false)).toBe(false);
  });

  it("teacher alone and other duties are not whole-school", () => {
    expect(isWholeSchoolQuestionScope(["teacher"])).toBe(false);
    expect(isWholeSchoolQuestionScope(["hod_coordinator"])).toBe(false);
    expect(isWholeSchoolQuestionScope(["owner"], false)).toBe(true);
    expect(isWholeSchoolQuestionScope(["admin"], false)).toBe(true);
  });
});
