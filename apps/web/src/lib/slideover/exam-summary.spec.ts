import { describe, expect, it } from "vitest";

import type { CbtSittingDto, ExamPaperDto } from "@school-kit/types";

import { cbtSlideoverSummary, examPaperSlideoverSummary } from "./exam-summary";

// Wave 10 gates: the slideover summary must never carry question text,
// answers, CBT codes, candidates or results, even though the underlying
// detail responses sit beside those surfaces. Fictional records only.

const paper = {
  id: "paper-1",
  subjectId: "subject-1",
  subjectName: "Mathematics",
  classLevelId: "level-1",
  classLevelName: "JSS 2",
  termId: "term-1",
  termName: "Second Term",
  componentId: null,
  componentLabel: null,
  title: "Second Term Examination",
  durationMinutes: 90,
  instructions: null,
  versionCount: 2,
  status: "DRAFT",
  totalMarks: 60,
  questionCount: 3,
  createdBy: "user-1",
  createdByName: "A. Teacher",
  finalisedByName: null,
  finalisedAt: null,
  duplicatedFromId: null,
  createdAt: "2027-01-01T00:00:00Z",
  updatedAt: "2027-01-01T00:00:00Z",
  sections: [
    {
      id: "section-1",
      title: "Objective",
      instructions: null,
      marks: 30,
      questions: [{ id: "q1", text: "SECRET QUESTION" }, { id: "q2", text: "SECRET 2" }],
    },
  ],
  problems: ["Section B has no questions."],
} as unknown as ExamPaperDto;

describe("examPaperSlideoverSummary", () => {
  it("keeps counts and readiness, drops question bodies", () => {
    const summary = examPaperSlideoverSummary(paper);
    expect(summary.sections).toEqual([
      { id: "section-1", title: "Objective", marks: 30, questionCount: 2 },
    ]);
    expect(summary.problems).toEqual(["Section B has no questions."]);
    expect(JSON.stringify(summary)).not.toContain("SECRET");
  });
});

const sitting = {
  id: "sitting-1",
  title: "JSS 2 Mathematics",
  status: "PUBLISHED",
  paperId: "paper-1",
  paperTitle: "Second Term Examination",
  subjectName: "Mathematics",
  classLevelName: "JSS 2",
  termName: "Second Term",
  armNames: ["JSS 2A"],
  startsAt: "2027-03-10T08:00:00Z",
  windowEndsAt: "2027-03-10T08:30:00Z",
  durationMinutes: 40,
  candidateCount: 32,
  classLevelId: "level-1",
  subjectId: "subject-1",
  classArmIds: ["arm-1"],
  versionCount: 2,
  objectiveQuestionCount: 30,
  objectiveTotal: 30,
  onPaperQuestionCount: 2,
  onPaperTotal: 20,
  paperTotal: 50,
  publishedAt: "2027-03-01T00:00:00Z",
  closedAt: null,
  packBuiltAt: "2027-03-01T00:00:00Z",
} as CbtSittingDto;

describe("cbtSlideoverSummary", () => {
  it("keeps scheduling/count facts and no code/candidate/result keys", () => {
    const summary = cbtSlideoverSummary(sitting);
    expect(summary.candidateCount).toBe(32);
    expect(summary.objectiveQuestionCount).toBe(30);
    for (const key of ["accessCode", "unlockCode", "candidates", "results"]) {
      expect(summary).not.toHaveProperty(key);
    }
  });
});
