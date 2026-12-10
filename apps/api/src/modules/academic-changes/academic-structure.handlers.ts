import {
  ConflictError, NotFoundError, ValidationError,
  enrolmentReassignProposalSchema, structureArchiveProposalSchema, structureRemoveProposalSchema, termSetCurrentProposalSchema,
  type AcademicImpactBlocker, type AcademicImpactCounts, type AcademicImpactPreview, type AcademicImpactWarning,
  type AcademicRiskLevel, type ConfirmationRequirements,
  type EnrolmentReassignProposal, type StructureArchiveProposal, type StructureRemoveProposal, type TermSetCurrentProposal,
} from "@school-kit/types";
import type { ZodTypeAny } from "zod";

import type { ChangeHandler, PreparedChange } from "./change-handler";
import { hashOf } from "./grading-change.rules";
import type { TenantDb } from "../grading/grading-resolution";

// Stage 3: reviewed changes to the academic structure. See
// packages/types/src/academic-change/academic-structure.dto.ts for the kinds.
// Nothing here rewrites a mark. A change that would strand existing records is
// a blocker that names what to do instead (archive, move, reopen), never a
// dead end, and never a silent cascade.

const NO_COUNTS: AcademicImpactCounts = {
  terms: 0, termsWithScores: 0, classArms: 0, subjects: 0, students: 0, teachers: 0, assessmentScores: 0, gradebookEntries: 0,
  examPaperLinks: 0, cbtSittings: 0, draftReportCards: 0, reviewedReportCards: 0, approvedReportCards: 0, releasedReportCards: 0,
  rankings: 0, cumulativeResults: 0, promotionRecords: 0,
};
const ACK: ConfirmationRequirements = { typedPhrase: null, acknowledgementRequired: true, reasonRequired: false, reauthenticationRequired: false };
const NONE: ConfirmationRequirements = { typedPhrase: null, acknowledgementRequired: false, reasonRequired: false, reauthenticationRequired: false };
const DANGER: ConfirmationRequirements = { typedPhrase: "REMOVE FROM SCHOOL", acknowledgementRequired: true, reasonRequired: true, reauthenticationRequired: true };

function parseWith<T>(schema: ZodTypeAny, raw: unknown): T {
  const checked = schema.safeParse(raw);
  if (!checked.success) {
    throw new ValidationError(checked.error.issues[0]?.message ?? "That request is not valid.", { issues: checked.error.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })) });
  }
  return checked.data as T;
}

function finish<Plan>(
  riskLevel: AcademicRiskLevel, confirmation: ConfirmationRequirements, counts: AcademicImpactCounts,
  parts: { warnings: AcademicImpactWarning[]; blockers: AcademicImpactBlocker[]; consequences: string[] },
  proposal: unknown, state: unknown, baseRef: string, plan: Plan,
): PreparedChange<Plan> {
  const impact: AcademicImpactPreview = { riskLevel, counts, termPlan: [], ...parts, migration: null, strategies: [] };
  const proposalHash = hashOf(proposal);
  return { riskLevel, confirmation, impact, fingerprint: hashOf({ proposalHash, state }), proposalHash, baseRef, strategy: null, plan };
}

function assertUnblocked(prepared: PreparedChange<unknown>): void {
  if (prepared.impact.blockers.length > 0) throw new ConflictError("PREVIEW_BLOCKED", prepared.impact.blockers[0]!.message);
}

// ---------------------------------------------------------------------------
// Dependants. Discovered from the live catalog (every foreign key into the
// table) plus the references that are plain text columns, so a table added
// tomorrow is counted without anyone remembering to list it. Row counts are
// school-scoped by RLS.
// ---------------------------------------------------------------------------

export interface Dependant { table: string; count: number }

const PLAIN_REFERENCES: Record<string, Array<[string, string]>> = {
  class_arms: [["assessments", "class_arm_id"], ["report_cards", "class_arm_id"]],
  subjects: [["assessments", "subject_id"], ["assessment_scores", "subject_id"]],
  terms: [["assessments", "term_id"], ["assessment_scores", "term_id"], ["report_cards", "term_id"], ["grading_overrides", "term_id"]],
  academic_years: [["assessments", "academic_year_id"], ["report_cards", "academic_year_id"], ["grading_overrides", "academic_year_id"]],
};

const LABELS: Record<string, string> = {
  enrollments: "student enrolments", assessments: "gradebook entries", assessment_scores: "scores", report_cards: "report cards",
  teacher_assignments: "teacher assignments", class_subjects: "class subjects", timetables: "timetables", terms: "terms",
  exam_papers: "exam papers", subject_hides: "subject hides", grading_overrides: "grading overrides", class_arms: "class arms",
};
export const labelOf = (table: string): string => LABELS[table] ?? table.replace(/_/g, " ");

export async function dependantsOf(db: TenantDb, table: "class_arms" | "subjects" | "terms" | "academic_years", id: string): Promise<Dependant[]> {
  const fks = await db.$queryRaw<Array<{ tbl: string; col: string }>>`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f' AND c.confrelid = ${table}::regclass AND a.attname <> 'school_id'`;
  const seen = new Set<string>();
  const refs: Array<[string, string]> = [];
  for (const r of fks) {
    const key = `${r.tbl}.${r.col}`;
    if (!seen.has(key) && /^[a-z_]+$/.test(r.tbl) && /^[a-z_]+$/.test(r.col)) { seen.add(key); refs.push([r.tbl, r.col]); }
  }
  for (const [t, c] of PLAIN_REFERENCES[table] ?? []) if (!seen.has(`${t}.${c}`)) { seen.add(`${t}.${c}`); refs.push([t, c]); }
  const out: Dependant[] = [];
  for (const [t, c] of refs.sort()) {
    const rows = await db.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "${t}" WHERE "${c}" = $1`, id);
    const n = rows[0]?.n ?? 0;
    if (n > 0) out.push({ table: t, count: n });
  }
  return out;
}

const dependantText = (d: Dependant[]) => d.map((x) => `${x.count} ${labelOf(x.table)}`).join(", ");

// ---------------------------------------------------------------------------
// ENROLMENT_REASSIGN
// ---------------------------------------------------------------------------

export interface ReassignPlan { termId: string; fromClassArmId: string; toClassArmId: string; enrolmentIds: string[]; studentIds: string[] }

export const enrolmentReassignHandler: ChangeHandler<EnrolmentReassignProposal, ReassignPlan> = {
  kind: "ENROLMENT_REASSIGN",
  parse: (raw) => parseWith<EnrolmentReassignProposal>(enrolmentReassignProposalSchema, raw),
  async analyse(db, p) {
    const term = await db.term.findUnique({ where: { id: p.termId }, select: { id: true } });
    if (!term) throw new NotFoundError("Term not found.");
    const [from, to] = await Promise.all([
      db.classArm.findUnique({ where: { id: p.fromClassArmId }, select: { id: true, classLevelId: true } }),
      db.classArm.findUnique({ where: { id: p.toClassArmId }, select: { id: true, classLevelId: true, isActive: true, capacity: true } }),
    ]);
    if (!from || !to) throw new NotFoundError("Class arm not found.");

    const inSource = await db.enrollment.findMany({ where: { termId: p.termId, classArmId: p.fromClassArmId, status: "ENROLLED" }, select: { id: true, studentId: true }, orderBy: { id: "asc" } });
    const wanted = p.studentIds ? new Set(p.studentIds) : null;
    const moving = wanted ? inSource.filter((e) => wanted.has(e.studentId)) : inSource;
    const blockers: AcademicImpactBlocker[] = [];
    const warnings: AcademicImpactWarning[] = [];
    if (wanted && moving.length !== wanted.size) {
      blockers.push({ code: "STUDENT_NOT_IN_SOURCE", message: `${wanted.size - moving.length} of the chosen students are not enrolled in the source class for this term.`, remedy: "Remove them from the selection, or choose the class they are actually in." });
    }
    if (moving.length === 0) blockers.push({ code: "NOBODY_TO_MOVE", message: "There is no student to move.", remedy: "Choose a class that has enrolled students this term." });
    if (!to.isActive) blockers.push({ code: "TARGET_ARCHIVED", message: "The class you are moving students into is archived.", remedy: "Restore the class first, or choose another." });

    const studentIds = moving.map((e) => e.studentId);
    const cards = await db.reportCard.findMany({ where: { termId: p.termId, studentId: { in: studentIds } }, select: { id: true, status: true } });
    const locked = cards.filter((c) => c.status !== "DRAFT").length;
    if (locked > 0) blockers.push({ code: "RESULTS_NOT_OPEN", message: `${locked} of these students already have report cards past draft.`, remedy: "Reopen the results of the class they are in first (Reopen results), then move them." });

    const [scores, summaries, targetCount] = await Promise.all([
      db.assessmentScore.count({ where: { termId: p.termId, studentId: { in: studentIds } } }),
      db.assessment.count({ where: { termId: p.termId, studentId: { in: studentIds } } }),
      db.enrollment.count({ where: { termId: p.termId, classArmId: p.toClassArmId, status: "ENROLLED" } }),
    ]);
    if (to.capacity !== null && targetCount + moving.length > to.capacity) {
      warnings.push({ code: "OVER_CAPACITY", message: `The class will hold ${targetCount + moving.length} students, above its capacity of ${to.capacity}. You can still go ahead.` });
    }
    if (from.classLevelId !== to.classLevelId) {
      warnings.push({ code: "LEVEL_CHANGES", message: "The students move to a different class level. Scores already entered stay recorded, but the new level may not teach every subject they have scores in." });
    }
    const consequences = [`${moving.length} students move to the new class for this term only. Earlier and later terms are not touched.`];
    if (summaries > 0) consequences.push("Their scores and gradebook entries move with them. Positions in both classes are cleared and calculated again the next time results are built.");

    const riskLevel: AcademicRiskLevel = scores > 0 ? "SIGNIFICANT" : "ROUTINE";
    const counts = { ...NO_COUNTS, terms: 1, classArms: 2, students: moving.length, assessmentScores: scores, gradebookEntries: summaries, draftReportCards: cards.length - locked };
    return finish(riskLevel, scores > 0 ? ACK : NONE, counts, { warnings, blockers, consequences }, p,
      { moving: moving.map((e) => e.id), cards: cards.map((c) => [c.id, c.status]), toActive: to.isActive },
      `${p.termId}:${p.fromClassArmId}:${p.toClassArmId}`,
      { termId: p.termId, fromClassArmId: p.fromClassArmId, toClassArmId: p.toClassArmId, enrolmentIds: moving.map((e) => e.id), studentIds });
  },
  async apply(db, ctx, p, prepared) {
    assertUnblocked(prepared);
    const plan = prepared.plan;
    const moved = await db.enrollment.updateMany({ where: { id: { in: plan.enrolmentIds }, termId: plan.termId, classArmId: plan.fromClassArmId, status: "ENROLLED" }, data: { classArmId: plan.toClassArmId } });
    if (moved.count !== plan.enrolmentIds.length) throw new ConflictError("PREVIEW_STALE", "Enrolments changed while this was being applied, so nothing was changed. Preview again.");
    const cleared = { subjectPosition: null, classPosition: null, positionsComputedAt: null };
    await db.assessment.updateMany({ where: { termId: plan.termId, studentId: { in: plan.studentIds } }, data: { classArmId: plan.toClassArmId } });
    await db.assessment.updateMany({ where: { termId: plan.termId, classArmId: { in: [plan.fromClassArmId, plan.toClassArmId] } }, data: cleared });
    await db.reportCard.updateMany({ where: { termId: plan.termId, studentId: { in: plan.studentIds } }, data: { classArmId: plan.toClassArmId } });
    await db.reportCard.updateMany({ where: { termId: plan.termId, classArmId: { in: [plan.fromClassArmId, plan.toClassArmId] } }, data: { overallPosition: null, cumulativePosition: null } });
    return {
      result: { studentsMoved: moved.count },
      snapshotId: null,
      auditAction: "academic-change.enrolment-reassign.execute",
      audit: { termId: plan.termId, fromClassArmId: plan.fromClassArmId, toClassArmId: plan.toClassArmId, studentsMoved: moved.count, reason: ctx.reason ?? p.note ?? null },
    };
  },
};

// ---------------------------------------------------------------------------
// STRUCTURE_ARCHIVE (class arm, subject): kept, hidden from new work, restorable.
// ---------------------------------------------------------------------------

export interface ArchivePlan { target: "CLASS_ARM" | "SUBJECT"; targetId: string; active: boolean }

export const structureArchiveHandler: ChangeHandler<StructureArchiveProposal, ArchivePlan> = {
  kind: "STRUCTURE_ARCHIVE",
  parse: (raw) => parseWith<StructureArchiveProposal>(structureArchiveProposalSchema, raw),
  async analyse(db, p) {
    const row = p.target === "CLASS_ARM"
      ? await db.classArm.findUnique({ where: { id: p.targetId }, select: { id: true, isActive: true } })
      : await db.subject.findUnique({ where: { id: p.targetId }, select: { id: true, isActive: true } });
    if (!row) throw new NotFoundError(p.target === "CLASS_ARM" ? "Class arm not found." : "Subject not found.");
    const blockers: AcademicImpactBlocker[] = [];
    const warnings: AcademicImpactWarning[] = [];
    const consequences: string[] = [];
    const wantActive = p.action === "RESTORE";
    if (row.isActive === wantActive) {
      blockers.push({ code: wantActive ? "ALREADY_ACTIVE" : "ALREADY_ARCHIVED", message: wantActive ? "This is already active." : "This is already archived.", remedy: "Nothing to do." });
    }
    const counts = { ...NO_COUNTS };
    let risk: AcademicRiskLevel = "ROUTINE";
    if (p.target === "CLASS_ARM") {
      const current = await db.term.findFirst({ where: { isCurrent: true }, select: { id: true } });
      const enrolled = current ? await db.enrollment.count({ where: { classArmId: p.targetId, termId: current.id, status: "ENROLLED" } }) : 0;
      counts.classArms = 1; counts.students = enrolled;
      if (!wantActive && enrolled > 0) { risk = "SIGNIFICANT"; warnings.push({ code: "STUDENTS_ENROLLED", message: `${enrolled} students are enrolled in this class this term. They stay enrolled and keep their results; the class is only hidden from new enrolment and new work.` }); }
      if (wantActive) warnings.push({ code: "CLASHES_MAY_RETURN", message: "Restoring a class brings its timetables back into clash checks." });
      consequences.push(wantActive ? "The class becomes available again for enrolment, timetables and score entry." : "The class and everything recorded against it are kept. Reports and history still show it.");
    } else {
      const links = await db.classSubject.count({ where: { subjectId: p.targetId } });
      const scores = await db.assessmentScore.count({ where: { subjectId: p.targetId } });
      counts.subjects = 1; counts.assessmentScores = scores;
      if (!wantActive && links + scores > 0) { risk = "SIGNIFICANT"; warnings.push({ code: "SUBJECT_IN_USE", message: `This subject is linked to ${links} classes and holds ${scores} scores. They are kept and still appear on past report cards.` }); }
      consequences.push(wantActive ? "The subject can be offered, assigned and scored again." : "The subject and its past results are kept. It is no longer offered for new work.");
    }
    return finish(risk, risk === "SIGNIFICANT" ? ACK : NONE, counts, { warnings, blockers, consequences }, p, { active: row.isActive, counts }, `${p.target}:${p.targetId}`,
      { target: p.target, targetId: p.targetId, active: wantActive });
  },
  async apply(db, ctx, p, prepared) {
    assertUnblocked(prepared);
    const plan = prepared.plan;
    if (plan.target === "CLASS_ARM") await db.classArm.update({ where: { id: plan.targetId }, data: { isActive: plan.active } });
    else await db.subject.update({ where: { id: plan.targetId }, data: { isActive: plan.active } });
    return {
      result: { target: plan.target, targetId: plan.targetId, active: plan.active },
      snapshotId: null,
      auditAction: "academic-change.structure-archive.execute",
      audit: { target: plan.target, targetId: plan.targetId, action: p.action, reason: ctx.reason },
    };
  },
};

// ---------------------------------------------------------------------------
// TERM_SET_CURRENT: reopen a closed term (or move to the next) as the working term.
// ---------------------------------------------------------------------------

export interface SetCurrentPlan { termId: string; academicYearId: string; previousTermId: string | null }

export const termSetCurrentHandler: ChangeHandler<TermSetCurrentProposal, SetCurrentPlan> = {
  kind: "TERM_SET_CURRENT",
  parse: (raw) => parseWith<TermSetCurrentProposal>(termSetCurrentProposalSchema, raw),
  async analyse(db, p) {
    const term = await db.term.findUnique({ where: { id: p.termId }, select: { id: true, name: true, academicYearId: true, isCurrent: true, endDate: true } });
    if (!term) throw new NotFoundError("Term not found.");
    const prev = await db.term.findFirst({ where: { isCurrent: true }, select: { id: true } });
    const blockers: AcademicImpactBlocker[] = [];
    const warnings: AcademicImpactWarning[] = [];
    if (term.isCurrent) blockers.push({ code: "ALREADY_CURRENT", message: "This is already the current term.", remedy: "Nothing to do." });
    const released = await db.reportCard.count({ where: { termId: p.termId, status: "RELEASED" } });
    const scores = await db.assessmentScore.count({ where: { termId: p.termId } });
    if (term.endDate < new Date()) warnings.push({ code: "TERM_ALREADY_ENDED", message: "This term has ended. Making it current reopens it for score entry and attendance." });
    if (released > 0) warnings.push({ code: "RELEASED_RESULTS_EXIST", message: `${released} report cards for this term are released. They stay released; use Reopen results to change them.` });
    const consequences = ["The term and its session become the school's current ones. The previous current term is kept exactly as it is.", "No score, result or enrolment changes."];
    const counts = { ...NO_COUNTS, terms: 1, termsWithScores: scores > 0 ? 1 : 0, assessmentScores: scores, releasedReportCards: released };
    return finish("SIGNIFICANT", ACK, counts, { warnings, blockers, consequences }, p, { prev: prev?.id ?? null, current: term.isCurrent }, p.termId,
      { termId: term.id, academicYearId: term.academicYearId, previousTermId: prev?.id ?? null });
  },
  async apply(db, ctx, p, prepared) {
    assertUnblocked(prepared);
    const plan = prepared.plan;
    await db.term.updateMany({ where: { isCurrent: true, id: { not: plan.termId } }, data: { isCurrent: false } });
    await db.term.update({ where: { id: plan.termId }, data: { isCurrent: true } });
    await db.academicYear.updateMany({ where: { isCurrent: true, id: { not: plan.academicYearId } }, data: { isCurrent: false } });
    await db.academicYear.update({ where: { id: plan.academicYearId }, data: { isCurrent: true } });
    return {
      result: { termId: plan.termId, previousTermId: plan.previousTermId },
      snapshotId: null,
      auditAction: "academic-change.term-set-current.execute",
      audit: { termId: plan.termId, previousTermId: plan.previousTermId, reason: ctx.reason },
    };
  },
};

// ---------------------------------------------------------------------------
// STRUCTURE_REMOVE: only when nothing depends on it.
// ---------------------------------------------------------------------------

export interface RemovePlan { target: StructureRemoveProposal["target"]; targetId: string; dependants: Dependant[] }

export const structureRemoveHandler: ChangeHandler<StructureRemoveProposal, RemovePlan> = {
  kind: "STRUCTURE_REMOVE",
  parse: (raw) => parseWith<StructureRemoveProposal>(structureRemoveProposalSchema, raw),
  async analyse(db, p) {
    const blockers: AcademicImpactBlocker[] = [];
    let deps: Dependant[] = [];
    let exists = false;
    switch (p.target) {
      case "CLASS_ARM":
        exists = !!(await db.classArm.findUnique({ where: { id: p.targetId }, select: { id: true } }));
        if (exists) deps = await dependantsOf(db, "class_arms", p.targetId);
        break;
      case "SUBJECT":
        exists = !!(await db.subject.findUnique({ where: { id: p.targetId }, select: { id: true } }));
        if (exists) deps = await dependantsOf(db, "subjects", p.targetId);
        break;
      case "TERM": {
        const t = await db.term.findUnique({ where: { id: p.targetId }, select: { id: true, isCurrent: true } });
        exists = !!t;
        if (t?.isCurrent) blockers.push({ code: "TERM_IS_CURRENT", message: "This is the current term.", remedy: "Make another term current first (Set current term)." });
        if (t) deps = await dependantsOf(db, "terms", p.targetId);
        break;
      }
      case "ACADEMIC_YEAR": {
        const y = await db.academicYear.findUnique({ where: { id: p.targetId }, select: { id: true, isCurrent: true } });
        exists = !!y;
        if (y?.isCurrent) blockers.push({ code: "YEAR_IS_CURRENT", message: "This is the current session.", remedy: "Make a term in another session current first." });
        if (y) deps = await dependantsOf(db, "academic_years", p.targetId);
        break;
      }
      case "CLASS_SUBJECT": {
        const link = await db.classSubject.findUnique({ where: { id: p.targetId }, select: { id: true, classLevelId: true, subjectId: true } });
        exists = !!link;
        if (link) {
          const arms = await db.classArm.findMany({ where: { classLevelId: link.classLevelId }, select: { id: true } });
          const [scoreRows, taught] = await Promise.all([
            db.assessment.count({ where: { subjectId: link.subjectId, classArmId: { in: arms.map((a) => a.id) } } }),
            db.teacherAssignment.count({ where: { subjectId: link.subjectId, classArmId: { in: arms.map((a) => a.id) } } }),
          ]);
          if (scoreRows > 0) deps.push({ table: "assessments", count: scoreRows });
          if (taught > 0) deps.push({ table: "teacher_assignments", count: taught });
        }
        break;
      }
    }
    if (!exists) throw new NotFoundError("That record does not exist.");
    if (deps.length > 0) {
      blockers.push({
        code: "HAS_DEPENDANTS",
        message: `This cannot be removed because ${dependantText(deps)} depend on it.`,
        remedy: p.target === "CLASS_ARM" || p.target === "SUBJECT"
          ? "Archive it instead: it is kept with its history and hidden from new work. Or move the students and records elsewhere first."
          : p.target === "CLASS_SUBJECT" ? "Keep the link, or unassign the teachers and keep the marks. Marks are never deleted here."
          : "Keep it. Removing a session or term that holds records would erase history; remove or move those records first.",
      });
    }
    const consequences = deps.length === 0 ? ["Nothing depends on this, so removing it loses no result, score or enrolment.", "The removal is recorded in the audit log."] : [];
    const counts = { ...NO_COUNTS, ...(p.target === "TERM" ? { terms: 1 } : p.target === "CLASS_ARM" ? { classArms: 1 } : p.target === "SUBJECT" ? { subjects: 1 } : {}) };
    return finish("DANGER_ZONE", DANGER, counts, { warnings: [], blockers, consequences }, p, { exists, deps, flags: blockers.map((b) => b.code) }, `${p.target}:${p.targetId}`,
      { target: p.target, targetId: p.targetId, dependants: deps });
  },
  async apply(db, ctx, p, prepared) {
    assertUnblocked(prepared);
    const plan = prepared.plan;
    // Counted again inside the transaction, under the exclusive lock: a record
    // that gained a dependant after the preview is refused, never cascaded.
    const again = plan.target === "CLASS_ARM" ? await dependantsOf(db, "class_arms", plan.targetId)
      : plan.target === "SUBJECT" ? await dependantsOf(db, "subjects", plan.targetId)
      : plan.target === "TERM" ? await dependantsOf(db, "terms", plan.targetId)
      : plan.target === "ACADEMIC_YEAR" ? await dependantsOf(db, "academic_years", plan.targetId) : plan.dependants;
    if (again.length > 0) throw new ConflictError("PREVIEW_STALE", "Something started depending on this while it was being removed, so nothing was changed. Preview again.");
    switch (plan.target) {
      case "CLASS_ARM": await db.classArm.delete({ where: { id: plan.targetId } }); break;
      case "SUBJECT": await db.subject.delete({ where: { id: plan.targetId } }); break;
      case "TERM": await db.term.delete({ where: { id: plan.targetId } }); break;
      case "ACADEMIC_YEAR": await db.academicYear.delete({ where: { id: plan.targetId } }); break;
      case "CLASS_SUBJECT": await db.classSubject.delete({ where: { id: plan.targetId } }); break;
    }
    return {
      result: { removed: plan.target, targetId: plan.targetId },
      snapshotId: null,
      auditAction: "academic-change.structure-remove.execute",
      audit: { target: plan.target, targetId: plan.targetId, reason: ctx.reason },
    };
  },
};
