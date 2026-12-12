import type { Prisma } from "@school-kit/db";

type AssessmentScore = Prisma.AssessmentScoreGetPayload<object>;
type Assessment = Prisma.AssessmentGetPayload<object>;

import { hashOf } from "./grading-change.rules";
import type { TenantDb } from "../grading/grading-resolution";

// A "cell" is one (term, class level, subject): the unit grading and boundary
// configuration resolves for. Every change that moves, resets or restores marks
// works on an exact list of cells, never on whole terms, so a change scoped to one
// class level or subject cannot touch any other class or subject in the term, and
// its counts describe exactly what it touches.
//
// A student's class level for a term is the level of the arm they are enrolled in
// for that term (the same rule the integrity check uses). A student with no
// enrolment in the term has no level (null); such a cell matches only overrides
// that name no class level.

export interface Cell {
  termId: string;
  subjectId: string;
  classLevelId: string | null;
}

export const cellKey = (c: Cell): string => `${c.termId}|${c.subjectId}|${c.classLevelId ?? ""}`;

export interface MarkedCell extends Cell {
  /** The grading revision the cell's marks sit in (one per cell while the integrity rule holds). */
  revisionId: string;
  scores: number;
}

/** Cells holding at least one score, with the revision their columns belong to. */
export async function markedCells(db: TenantDb, termIds?: readonly string[]): Promise<MarkedCell[]> {
  const ids = termIds ? [...termIds] : null;
  if (ids && ids.length === 0) return [];
  const rows = await db.$queryRaw<Array<{ term_id: string; subject_id: string; class_level_id: string | null; revision_id: string; n: number }>>`
    SELECT s.term_id, s.subject_id, a.class_level_id, c.revision_id, count(*)::int AS n
    FROM assessment_scores s
    JOIN grading_components c ON c.id = s.component_id
    LEFT JOIN enrollments e ON e.student_id = s.student_id AND e.term_id = s.term_id
    LEFT JOIN class_arms a ON a.id = e.class_arm_id
    WHERE ${ids === null} OR s.term_id = ANY(${ids ?? []})
    GROUP BY 1, 2, 3, 4`;
  return rows.map((r) => ({ termId: r.term_id, subjectId: r.subject_id, classLevelId: r.class_level_id, revisionId: r.revision_id, scores: r.n }));
}

/** student|term -> class level, for the terms given. */
export async function levelIndex(db: TenantDb, termIds: readonly string[]): Promise<Map<string, string | null>> {
  if (termIds.length === 0) return new Map();
  const rows = await db.$queryRaw<Array<{ student_id: string; term_id: string; class_level_id: string }>>`
    SELECT e.student_id, e.term_id, a.class_level_id
    FROM enrollments e JOIN class_arms a ON a.id = e.class_arm_id
    WHERE e.term_id = ANY(${[...termIds]})`;
  return new Map(rows.map((r) => [`${r.student_id}|${r.term_id}`, r.class_level_id]));
}

export interface CellRows {
  scores: AssessmentScore[];
  summaries: Assessment[];
}

/** Every score and gradebook row inside the given cells (and nothing outside them). */
export async function rowsInCells(db: TenantDb, cells: readonly Cell[]): Promise<CellRows> {
  if (cells.length === 0) return { scores: [], summaries: [] };
  const termIds = [...new Set(cells.map((c) => c.termId))];
  const subjectIds = [...new Set(cells.map((c) => c.subjectId))];
  const keys = new Set(cells.map(cellKey));
  const levels = await levelIndex(db, termIds);
  const inCell = (r: { studentId: string; subjectId: string; termId: string }) =>
    keys.has(`${r.termId}|${r.subjectId}|${levels.get(`${r.studentId}|${r.termId}`) ?? ""}`);
  const [scores, summaries] = await Promise.all([
    db.assessmentScore.findMany({ where: { termId: { in: termIds }, subjectId: { in: subjectIds } }, orderBy: { id: "asc" } }),
    db.assessment.findMany({ where: { termId: { in: termIds }, subjectId: { in: subjectIds } }, orderBy: { id: "asc" } }),
  ]);
  return { scores: scores.filter(inCell), summaries: summaries.filter(inCell) };
}

const CHUNK = 5000;

export async function deleteRows(db: TenantDb, rows: CellRows): Promise<void> {
  const scoreIds = rows.scores.map((r) => r.id);
  const summaryIds = rows.summaries.map((r) => r.id);
  for (let i = 0; i < scoreIds.length; i += CHUNK) await db.assessmentScore.deleteMany({ where: { id: { in: scoreIds.slice(i, i + CHUNK) } } });
  for (let i = 0; i < summaryIds.length; i += CHUNK) await db.assessment.deleteMany({ where: { id: { in: summaryIds.slice(i, i + CHUNK) } } });
}

/**
 * A digest of everything inside the cells a change touched, and of the report
 * cards of the students in them: a restore compares it with the digest taken
 * when the change committed, and refuses if anything in those cells moved.
 * Rows outside the cells (another class, another subject) never affect it.
 */
export async function cellDigest(db: TenantDb, cells: readonly Cell[]): Promise<string> {
  const rows = await rowsInCells(db, cells);
  const termIds = [...new Set(cells.map((c) => c.termId))];
  const students = [...new Set([...rows.scores, ...rows.summaries].map((r) => r.studentId))];
  const cards = students.length
    ? await db.reportCard.findMany({ where: { termId: { in: termIds }, studentId: { in: students } }, select: { id: true, status: true, overallTotal: true, updatedAt: true }, orderBy: { id: "asc" } })
    : [];
  return hashOf({
    scores: rows.scores.map((r) => [r.id, r.componentId, r.score, r.rawScore, r.rawOutOf, r.updatedAt.getTime()]),
    summaries: rows.summaries.map((r) => [r.id, r.totalScore, r.letterGrade, r.subjectPosition, r.classPosition, r.subjectSignedOffAt?.getTime() ?? null, r.updatedAt.getTime()]),
    cards: cards.map((c) => [c.id, c.status, c.overallTotal, c.updatedAt.getTime()]),
  });
}

/** Counts for an impact preview, over exactly these cells. Counts only, never identities. */
export async function cellCounts(db: TenantDb, cells: readonly Cell[]) {
  const rows = await rowsInCells(db, cells);
  const termIds = [...new Set(cells.map((c) => c.termId))];
  const students = [...new Set([...rows.scores, ...rows.summaries].map((r) => r.studentId))];
  const arms = new Set(rows.summaries.map((r) => r.classArmId));
  const cards = students.length
    ? await db.reportCard.groupBy({ by: ["status"], where: { termId: { in: termIds }, studentId: { in: students } }, _count: { _all: true } })
    : [];
  const byStatus = (s: string[]) => cards.filter((c) => s.includes(c.status)).reduce((n, c) => n + c._count._all, 0);
  return {
    rows,
    students,
    counts: {
      terms: termIds.length,
      termsWithScores: new Set(rows.scores.map((r) => r.termId)).size,
      classArms: arms.size,
      subjects: new Set(cells.map((c) => c.subjectId)).size,
      students: students.length,
      teachers: 0,
      assessmentScores: rows.scores.length,
      gradebookEntries: rows.summaries.length,
      examPaperLinks: 0,
      cbtSittings: 0,
      draftReportCards: byStatus(["DRAFT"]),
      reviewedReportCards: byStatus(["SUBJECT_REVIEWED", "FORM_REVIEWED"]),
      approvedReportCards: byStatus(["PRINCIPAL_APPROVED"]),
      releasedReportCards: byStatus(["RELEASED"]),
      rankings: rows.summaries.filter((r) => r.classPosition !== null).length,
      cumulativeResults: 0,
      promotionRecords: 0,
    },
  };
}
