// Wave 10 pure summary rules: what an exam-paper / CBT slideover may show.
//
// The summary is deliberately narrower than the full editor / sitting
// pages. A paper detail response carries every question (and, through the
// question bank shape, answer material); a CBT sitting has audited code
// and candidate/result surfaces beside it. None of that belongs in a
// quick-look panel, so these helpers strip a detail response down to
// counts and readiness words before anything renders — the panel cannot
// leak a field it never receives. Editing, finalising, unlocking,
// publishing, marking and code sheets stay on their full pages.

import type {
  CbtSittingDto,
  ExamPaperDto,
  ExamPaperSummaryDto,
} from "@school-kit/types";

export interface ExamPaperSectionSummary {
  id: string;
  title: string;
  marks: number;
  questionCount: number;
}

export interface ExamPaperSlideoverSummary {
  paper: ExamPaperSummaryDto;
  sections: ExamPaperSectionSummary[];
  /** Readiness problems from the server, in words; empty when finalisable. */
  problems: string[];
}

/** Strip question bodies/answers: keep section titles, marks and counts. */
export function examPaperSlideoverSummary(
  detail: ExamPaperDto,
): ExamPaperSlideoverSummary {
  const { sections, problems, ...paper } = detail;
  return {
    paper,
    sections: sections.map((section) => ({
      id: section.id,
      title: section.title,
      marks: section.marks,
      questionCount: section.questions.length,
    })),
    problems: [...problems],
  };
}

export interface CbtSlideoverSummary {
  id: string;
  title: string;
  status: CbtSittingDto["status"];
  paperTitle: string;
  subjectName: string;
  classLevelName: string;
  termName: string;
  armNames: string[];
  startsAt: string;
  windowEndsAt: string;
  durationMinutes: number;
  candidateCount: number;
  versionCount: number;
  objectiveQuestionCount: number;
  objectiveTotal: number;
  onPaperQuestionCount: number;
  onPaperTotal: number;
  paperTotal: number;
  publishedAt: string | null;
  closedAt: string | null;
  packBuiltAt: string | null;
}

/**
 * Pick only scheduling/count facts. No access or unlock codes (the
 * invigilator sheet is a separate audited read), no candidate rows, no
 * results or theory marks.
 */
export function cbtSlideoverSummary(
  sitting: CbtSittingDto,
): CbtSlideoverSummary {
  return {
    id: sitting.id,
    title: sitting.title,
    status: sitting.status,
    paperTitle: sitting.paperTitle,
    subjectName: sitting.subjectName,
    classLevelName: sitting.classLevelName,
    termName: sitting.termName,
    armNames: [...sitting.armNames],
    startsAt: sitting.startsAt,
    windowEndsAt: sitting.windowEndsAt,
    durationMinutes: sitting.durationMinutes,
    candidateCount: sitting.candidateCount,
    versionCount: sitting.versionCount,
    objectiveQuestionCount: sitting.objectiveQuestionCount,
    objectiveTotal: sitting.objectiveTotal,
    onPaperQuestionCount: sitting.onPaperQuestionCount,
    onPaperTotal: sitting.onPaperTotal,
    paperTotal: sitting.paperTotal,
    publishedAt: sitting.publishedAt,
    closedAt: sitting.closedAt,
    packBuiltAt: sitting.packBuiltAt,
  };
}
