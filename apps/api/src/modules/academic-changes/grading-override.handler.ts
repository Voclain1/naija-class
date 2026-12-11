import { Prisma } from "@school-kit/db";
import {
  ConflictError, ValidationError, gradingOverrideProposalSchema, resolveLetterGrade, sumComponentScores,
  type AcademicImpactBlocker, type AcademicImpactPreview, type AcademicImpactWarning, type AcademicRiskLevel,
  type AcademicStrategyOption, type ConfirmationRequirements, type GradingOverrideProposal,
} from "@school-kit/types";

import type { AggregationService } from "../assessment/aggregation.service";
import type { ApplyContext, ChangeHandler, PreparedChange } from "./change-handler";
import { cellCounts, cellDigest, cellKey, deleteRows, levelIndex, markedCells, rowsInCells, type Cell, type CellRows } from "./cell-scope";
import { findIncompatiblePapers, findIncompatibleTerms, restampDraftCards } from "./config-digest";
import { insertSnapshotRows } from "./grading-change.apply";
import { newId } from "./grading-change.analysis";
import { generateComponentKey, hashOf, planMigration, summariseComponents, validateMappings, type PlannedScore, type SourceColumnInfo } from "./grading-change.rules";
import { boundariesForCell } from "../grading/boundary-resolution";
import { loadResolutionContext, overrideSpecificity, resolveCellIn, type OverrideRow, type ResolutionContext, type TenantDb } from "../grading/grading-resolution";

// Grading overrides as a reviewed change: set or remove the scheme used for a
// session, class level, subject, or a term with a class level or subject.
// Resolution and specificity are defined in grading-resolution.ts.
//
// Where marks (or exam-paper links) already sit in cells the change would move to
// another scheme, the administrator chooses what happens to exactly those cells
// (existingScores.strategy): keep them on their scheme (PRESERVE, by a
// preservation override per cell), move them by explicit mappings (MIGRATE), or
// archive and reset them (ARCHIVE_AND_RESET). Nothing outside those cells is
// read for counts, moved or reset. MIGRATE and ARCHIVE_AND_RESET keep every row
// they replace in a snapshot; every override change can be undone through the
// snapshot restore (override-restore.ts).

const PENDING = "pending-new-revision";
const APPROVED = ["PRINCIPAL_APPROVED", "RELEASED"] as const;
const CHUNK = 5000;

type Scope = { academicYearId: string | null; termId: string | null; classLevelId: string | null; subjectId: string | null };
const scopeKey = (s: Scope) => `${s.academicYearId ?? ""}|${s.termId ?? ""}|${s.classLevelId ?? ""}|${s.subjectId ?? ""}`;

interface AffectedCell extends Cell { fromRevisionId: string; toRevisionId: string }
interface PaperMove { paperId: string; from: string; toIndex: number | null; cell: Cell }

export interface OverridePlan {
  scope: Scope;
  active: { id: string; revisionId: string; version: number } | null;
  nextVersion: number;
  newRevision: { drafts: Array<{ label: string; weight: number }>; summary: string; schemeId: string } | null;
  revisionId: string | null;
  scopeTermIds: string[];
  revisionSummary: string | null;
  strategy: "NONE" | "PRESERVE" | "MIGRATE" | "ARCHIVE_AND_RESET";
  affected: AffectedCell[];
  /** PRESERVE: one override per cell (or paper cell) that keeps its current scheme. */
  pins: Array<{ scope: Scope; revisionId: string; version: number }>;
  /** MIGRATE: the target revision (PENDING = the one this change creates) and its column count. */
  target: { revisionId: string; componentIds: string[] } | null;
  planned: PlannedScore[];
  papers: PaperMove[];
}

const fail = (code: string, message: string): never => {
  throw new ValidationError(code, message);
};

/** The context after the change: the active override at this scope ended, and (SET) the new one in its place. */
function contextAfter(ctx: ResolutionContext, scope: Scope, activeId: string | null, set: boolean, revisionId: string | null, pins: OverridePlan["pins"] = []): ResolutionContext {
  const overrides: OverrideRow[] = ctx.overrides.filter((o) => o.id !== activeId);
  if (set) overrides.push({ id: "pending", ...scope, revisionId: revisionId ?? PENDING });
  pins.forEach((p, i) => overrides.push({ id: `pin-${i}`, ...p.scope, revisionId: p.revisionId }));
  return { ...ctx, overrides };
}

export async function analyseOverrideChange(db: TenantDb, proposal: GradingOverrideProposal): Promise<PreparedChange<OverridePlan>> {
  const scope: Scope = {
    academicYearId: proposal.scope.academicYearId ?? null,
    termId: proposal.scope.termId ?? null,
    classLevelId: proposal.scope.classLevelId ?? null,
    subjectId: proposal.scope.subjectId ?? null,
  };
  const [year, term, level, subject] = await Promise.all([
    scope.academicYearId ? db.academicYear.findUnique({ where: { id: scope.academicYearId }, select: { id: true } }) : Promise.resolve(true),
    scope.termId ? db.term.findUnique({ where: { id: scope.termId }, select: { id: true } }) : Promise.resolve(true),
    scope.classLevelId ? db.classLevel.findUnique({ where: { id: scope.classLevelId }, select: { id: true } }) : Promise.resolve(true),
    scope.subjectId ? db.subject.findUnique({ where: { id: scope.subjectId }, select: { id: true } }) : Promise.resolve(true),
  ]);
  if (!year || !term || !level || !subject) fail("SCOPE_INVALID", "One of the selected sessions, terms, class levels or subjects does not exist in this school.");

  const scheme = await db.gradingScheme.findFirst({ select: { id: true, currentRevisionId: true } });
  if (!scheme) return fail("SCHEME_COMPONENT_INVALID", "This school has no grading scheme.");

  const active = await db.gradingOverride.findFirst({ where: { ...scope, active: true }, select: { id: true, revisionId: true, version: true } });
  const latest = await db.gradingOverride.aggregate({ where: scope, _max: { version: true } });

  let revisionId: string | null = null;
  let revisionSummary: string | null = null;
  let newRevision: OverridePlan["newRevision"] = null;
  if (proposal.action === "REMOVE") {
    if (!active) fail("OVERRIDE_NOT_FOUND", "There is no override at this scope to remove.");
  } else if (proposal.revisionId) {
    const rev = await db.gradingSchemeRevision.findUnique({ where: { id: proposal.revisionId }, select: { id: true, summary: true } });
    if (!rev) return fail("REVISION_NOT_FOUND", "That grading scheme does not exist in this school.");
    revisionId = rev.id;
    revisionSummary = rev.summary;
    if (active?.revisionId === rev.id) fail("SCHEME_NO_CHANGE", "This scope already uses that grading scheme.");
  } else {
    const drafts = proposal.components!.map((c) => ({ label: c.label, weight: c.weight }));
    newRevision = { drafts, summary: summariseComponents(drafts), schemeId: scheme.id };
    revisionSummary = newRevision.summary;
  }

  const terms = await db.term.findMany({ select: { id: true, academicYearId: true } });
  const scopeTermIds = terms.filter((t) => (scope.termId ? t.id === scope.termId : scope.academicYearId ? t.academicYearId === scope.academicYearId : true)).map((t) => t.id);

  // ---- exactly which cells move, and which of them hold marks ----------------------------
  const ctx = await loadResolutionContext(db);
  const after = contextAfter(ctx, scope, active?.id ?? null, proposal.action === "SET", revisionId);
  const marked = await markedCells(db, scopeTermIds);
  const affected: AffectedCell[] = [];
  for (const c of marked) {
    const to = resolveCellIn(after, c).revisionId;
    if (to !== c.revisionId) affected.push({ termId: c.termId, subjectId: c.subjectId, classLevelId: c.classLevelId, fromRevisionId: c.revisionId, toRevisionId: to });
  }
  const paperRows = await db.$queryRaw<Array<{ id: string; term_id: string; subject_id: string; class_level_id: string; component_id: string; revision_id: string }>>`
    SELECT p.id, p.term_id, p.subject_id, p.class_level_id, p.component_id, c.revision_id
    FROM exam_papers p JOIN grading_components c ON c.id = p.component_id
    WHERE p.term_id = ANY(${scopeTermIds})`;
  const movedPapers = paperRows.filter((p) => resolveCellIn(after, { termId: p.term_id, classLevelId: p.class_level_id, subjectId: p.subject_id }).revisionId !== p.revision_id);

  const blockers: AcademicImpactBlocker[] = [];
  const warnings: AcademicImpactWarning[] = [];
  const consequences: string[] = [];
  const requested = proposal.existingScores?.strategy;
  const strategy: OverridePlan["strategy"] = affected.length === 0 && movedPapers.length === 0 ? "NONE" : requested ?? "NONE";
  const paperPolicy = proposal.examPaperLinks ?? (strategy === "MIGRATE" ? "FOLLOW_MAPPING" : strategy === "ARCHIVE_AND_RESET" ? "UNLINK" : "PRESERVE");

  if ((affected.length > 0 || movedPapers.length > 0) && !requested) {
    blockers.push({
      code: "STRATEGY_REQUIRED",
      message: `Marks already sit in ${affected.length} class-and-subject group(s) this change would move to another scheme${movedPapers.length ? `, and ${movedPapers.length} exam paper(s) are linked to their columns` : ""}.`,
      remedy: "Choose what happens to them: keep them on the scheme they were entered under, move them into the new columns, or archive and reset them. Only those groups are affected.",
    });
  }

  // ---- PRESERVE: one preservation override per cell, at the most specific scope ----------
  const pins: OverridePlan["pins"] = [];
  if (strategy === "PRESERVE" || (paperPolicy === "PRESERVE" && movedPapers.length > 0 && strategy !== "NONE")) {
    const want = new Map<string, { scope: Scope; revisionId: string }>();
    const addPin = (cell: Cell, rev: string) => {
      const s: Scope = { academicYearId: null, termId: cell.termId, classLevelId: cell.classLevelId, subjectId: cell.subjectId };
      want.set(scopeKey(s), { scope: s, revisionId: rev });
    };
    if (strategy === "PRESERVE") for (const c of affected) addPin(c, c.fromRevisionId);
    if (paperPolicy === "PRESERVE") for (const p of movedPapers) addPin({ termId: p.term_id, classLevelId: p.class_level_id, subjectId: p.subject_id }, p.revision_id);
    for (const w of want.values()) {
      if (scopeKey(w.scope) === scopeKey(scope)) {
        blockers.push({ code: "PRESERVE_NOT_POSSIBLE", message: "This change is already at the most specific level (one term, class level and subject), so its marks cannot be kept on their scheme while the change applies.", remedy: "Move the marks into the new columns, or archive and reset them." });
        break;
      }
      const v = await db.gradingOverride.aggregate({ where: w.scope, _max: { version: true } });
      pins.push({ scope: w.scope, revisionId: w.revisionId, version: (v._max.version ?? 0) + 1 });
    }
  }

  // ---- MIGRATE: one target scheme, explicit mappings ----------------------------------
  let target: OverridePlan["target"] = null;
  let planned: PlannedScore[] = [];
  let rows: CellRows = { scores: [], summaries: [] };
  if ((strategy === "MIGRATE" || strategy === "ARCHIVE_AND_RESET") && affected.length > 0) rows = await rowsInCells(db, affected);
  if (strategy === "MIGRATE" && affected.length > 0) {
    const targets = [...new Set(affected.map((a) => a.toRevisionId))];
    if (targets.length > 1) {
      blockers.push({ code: "MIGRATE_TARGETS_DIFFER", message: "After this change these classes and subjects would use different schemes, so one set of mappings cannot move all their marks.", remedy: "Keep these marks on their scheme or archive and reset them, or change the narrower overrides first so they share one scheme." });
    } else {
      const targetId = targets[0]!;
      const targetCols = targetId === PENDING
        ? newRevision!.drafts.map((d, i) => ({ id: `new-${i}`, label: d.label, weight: d.weight }))
        : await db.gradingComponent.findMany({ where: { revisionId: targetId }, orderBy: { orderIndex: "asc" }, select: { id: true, label: true, weight: true } });
      target = { revisionId: targetId, componentIds: targetCols.map((c) => c.id) };
      const compIds = [...new Set(rows.scores.map((r) => r.componentId))];
      const comps = await db.gradingComponent.findMany({ where: { id: { in: compIds } }, select: { id: true, label: true, weight: true, revisionId: true } });
      const columns = new Map<string, SourceColumnInfo>(comps.map((c) => [c.id, c]));
      const mappings = proposal.existingScores!.mappings;
      const problems = validateMappings({ mappings, sourceColumns: new Map(comps.map((c) => [c.id, c.label])), targetCount: targetCols.length, targetLabels: targetCols.map((c) => c.label), incompleteMerge: proposal.existingScores!.incompleteMerge });
      for (const p of problems) blockers.push({ code: p.code, message: p.message, remedy: "Map every column that holds marks to a column of the new scheme, or choose to archive it." });
      if (problems.length === 0) {
        // One plan per source revision: a merge only counts sources of the same revision.
        const byRev = new Map<string, typeof rows.scores>();
        for (const r of rows.scores) {
          const rev = columns.get(r.componentId)!.revisionId;
          byRev.set(rev, [...(byRev.get(rev) ?? []), r]);
        }
        let overflow = 0;
        for (const [rev, group] of byRev) {
          const plan = planMigration({
            rows: group, columns, mappings, rounding: proposal.existingScores!.rounding, incompleteMerge: proposal.existingScores!.incompleteMerge,
            targetWeights: targetCols.map((c) => c.weight), targetLabels: targetCols.map((c) => c.label),
            termRevision: new Map(group.map((r) => [r.termId, rev])),
          });
          planned = planned.concat(plan.planned);
          overflow += plan.cellsOverflowing;
        }
        if (overflow > 0) blockers.push({ code: "MIGRATION_OVERFLOW", message: `${overflow} student mark(s) would exceed the marks of the column they are moved to.`, remedy: "Use the proportional method for that column, or archive it instead." });
      }
    }
  }

  // ---- exam papers --------------------------------------------------------------------
  const papers: PaperMove[] = [];
  if (paperPolicy !== "PRESERVE") {
    const mapping = new Map((proposal.existingScores?.mappings ?? []).map((m) => [m.fromComponentId, m]));
    for (const p of movedPapers) {
      const m = paperPolicy === "FOLLOW_MAPPING" ? mapping.get(p.component_id) : undefined;
      papers.push({ paperId: p.id, from: p.component_id, toIndex: m && m.method !== "ARCHIVE_ONLY" && m.toComponentIndex !== undefined ? m.toComponentIndex : null, cell: { termId: p.term_id, classLevelId: p.class_level_id, subjectId: p.subject_id } });
    }
    const unlinked = papers.filter((p) => p.toIndex === null).length;
    if (unlinked > 0) warnings.push({ code: "EXAM_PAPERS_UNLINKED", message: `${unlinked} exam paper(s) will be unlinked from their column. The papers and their questions are kept; link them again from the paper.` });
  }

  // ---- results already approved or released are never rewritten silently --------------
  const touchesMarks = (strategy === "MIGRATE" || strategy === "ARCHIVE_AND_RESET") && affected.length > 0;
  const { counts, students } = await cellCounts(db, affected);
  counts.examPaperLinks = movedPapers.length;
  if (touchesMarks) {
    const approved = await db.reportCard.count({ where: { termId: { in: [...new Set(affected.map((a) => a.termId))] }, studentId: { in: students }, status: { in: [...APPROVED] } } });
    if (approved > 0) {
      blockers.push({ code: "RESULTS_PUBLISHED", message: `${approved} report card(s) of these students were approved or released, so their marks cannot change here.`, remedy: "Reopen the results of the classes concerned first (Reopen results). The issued versions are kept. Then run this change again." });
    }
  }

  // ---- the full simulation: after this change, no mark or paper is left in a column its cell does not use
  if (blockers.length === 0 && strategy !== "NONE") {
    const final = contextAfter(ctx, scope, active?.id ?? null, proposal.action === "SET", revisionId, pins);
    const affectedKeys = new Set(affected.map(cellKey));
    for (const c of marked) {
      const resolved = resolveCellIn(final, c).revisionId;
      const moves = affectedKeys.has(cellKey(c));
      const expected = moves && strategy === "MIGRATE" ? target?.revisionId : moves && strategy === "ARCHIVE_AND_RESET" ? resolved : c.revisionId;
      if (resolved !== expected) {
        blockers.push({ code: "PRESERVE_NOT_POSSIBLE", message: "Some marks could not be kept on their scheme without moving others (students not enrolled in a class for the term).", remedy: "Enrol those students in a class for the term, or move or archive their marks instead." });
        break;
      }
    }
  }

  // ---- risk and confirmation ---------------------------------------------------------
  const riskLevel: AcademicRiskLevel = touchesMarks ? "DANGER_ZONE" : "SIGNIFICANT";
  const confirmation: ConfirmationRequirements = touchesMarks
    ? { typedPhrase: strategy === "MIGRATE" ? "CHANGE GRADING SCHEME" : "RESET ASSESSMENT SCORES", acknowledgementRequired: true, reasonRequired: true, reauthenticationRequired: true }
    : { typedPhrase: null, acknowledgementRequired: true, reasonRequired: false, reauthenticationRequired: false };

  const where = [scope.academicYearId ? "every term of the chosen session (including terms added later)" : null, scope.termId ? "the chosen term" : null, scope.classLevelId ? "the chosen class level" : null, scope.subjectId ? "the chosen subject" : null].filter(Boolean).join(", ") || "the school";
  if (proposal.action === "SET") {
    consequences.push(`${where.charAt(0).toUpperCase()}${where.slice(1)} will use: ${revisionSummary}.`);
    consequences.push("Where several overrides apply to the same class and subject, the most specific wins: subject, then class level, then term, then session, then the school default.");
    if (active) consequences.push("The override now in place is kept in the history and replaced by this one.");
  } else {
    consequences.push(`The override for ${where} is removed. Those classes and subjects go back to the next most specific scheme that applies, or the school default.`);
  }
  if (strategy === "PRESERVE") consequences.push(`${affected.length} class-and-subject group(s) holding marks keep the scheme their marks were entered under, through ${pins.length} preservation override(s) you can see and remove later.`);
  if (strategy === "MIGRATE") consequences.push(`${counts.assessmentScores} marks in ${affected.length} group(s) move into the new columns. The originals are kept in a snapshot you can restore.`);
  if (strategy === "ARCHIVE_AND_RESET") consequences.push(`${counts.assessmentScores} marks and ${counts.gradebookEntries} gradebook entries in ${affected.length} group(s) are archived in a snapshot and cleared, so teachers enter them again on the new scheme.`);
  if (touchesMarks && counts.reviewedReportCards > 0) consequences.push(`${counts.reviewedReportCards} reviewed report card(s) go back to draft.`);
  consequences.push("Nothing outside these classes and subjects is changed.");
  const overlapping = ctx.overrides.filter((o) => o.id !== active?.id && overrideSpecificity(o) !== overrideSpecificity(scope) && Object.entries(scope).every(([k, v]) => !(o as unknown as Record<string, string | null>)[k] || v === null || (o as unknown as Record<string, string | null>)[k] === v)).length;
  if (overlapping > 0) warnings.push({ code: "OVERLAPS_OTHER_OVERRIDES", message: `${overlapping} other override(s) overlap this scope. The more specific one decides each class and subject.` });

  const strategies: AcademicStrategyOption[] = affected.length + movedPapers.length === 0 ? [] : [
    { strategy: "PRESERVE", available: !blockers.some((b) => b.code === "PRESERVE_NOT_POSSIBLE"), riskLevel: "SIGNIFICANT", description: "Keep these marks on the scheme they were entered under. The new scheme applies to classes and subjects without marks." },
    { strategy: "MIGRATE", available: true, riskLevel: "DANGER_ZONE", description: "Move these marks into the new columns using mappings you choose. The originals are kept in a snapshot." },
    { strategy: "ARCHIVE_AND_RESET", available: true, riskLevel: "DANGER_ZONE", description: "Archive these marks in a snapshot and clear them, so teachers enter them again on the new scheme." },
  ];

  const impact: AcademicImpactPreview = {
    riskLevel, counts, termPlan: [], warnings, blockers, consequences, strategies,
    migration: strategy === "MIGRATE" ? { cellsConverted: new Set(planned.map((p) => `${p.studentId}|${p.subjectId}|${p.termId}`)).size, cellsSkippedIncomplete: 0, cellsOverflowing: 0, sample: [] } : null,
  };
  const proposalHash = hashOf(proposal);
  const fingerprint = hashOf({
    proposalHash, base: scheme.currentRevisionId, active, overrides: ctx.overrides.map((o) => [o.id, o.revisionId]).sort(),
    marked: marked.map((c) => [cellKey(c), c.revisionId, c.scores]).sort(),
    cells: affected.length ? await cellDigest(db, affected) : null,
    papers: paperRows.map((p) => [p.id, p.component_id]).sort(),
  });
  return {
    riskLevel, confirmation, impact, fingerprint, proposalHash, baseRef: scheme.currentRevisionId, strategy: strategy === "NONE" ? null : strategy,
    plan: { scope, active, nextVersion: (latest._max.version ?? 0) + 1, newRevision, revisionId, scopeTermIds, revisionSummary, strategy, affected, pins, target, planned, papers },
  };
}

async function recomputeSummaries(db: TenantDb, rows: CellRows, planned: Array<PlannedScore & { componentId: string }>, revisionId: string, levelOf: Map<string, string | null>, now: Date): Promise<{ updated: number; removed: number }> {
  const cells = new Map<string, number[]>();
  for (const p of planned) {
    const k = `${p.studentId}|${p.subjectId}|${p.termId}`;
    cells.set(k, [...(cells.get(k) ?? []), p.score]);
  }
  const orphans: string[] = [];
  const updates: Array<{ id: string; total: number; letter: string | null; remark: string | null }> = [];
  const bounds = new Map<string, Awaited<ReturnType<typeof boundariesForCell>>>();
  for (const s of rows.summaries) {
    const scores = cells.get(`${s.studentId}|${s.subjectId}|${s.termId}`);
    if (!scores) { orphans.push(s.id); continue; }
    const cell = { termId: s.termId, subjectId: s.subjectId, classLevelId: levelOf.get(`${s.studentId}|${s.termId}`) ?? null };
    const bk = cellKey(cell);
    if (!bounds.has(bk)) bounds.set(bk, await boundariesForCell(db, cell));
    const b = bounds.get(bk)!;
    const total = sumComponentScores(scores);
    const letter = resolveLetterGrade(total, b.rows);
    updates.push({ id: s.id, total, letter, remark: letter ? b.rows.find((x) => x.letter === letter)?.remark ?? null : null });
  }
  for (let i = 0; i < orphans.length; i += CHUNK) await db.assessment.deleteMany({ where: { id: { in: orphans.slice(i, i + CHUNK) } } });
  for (let i = 0; i < updates.length; i += CHUNK) {
    const part = updates.slice(i, i + CHUNK);
    await db.$executeRaw`
      UPDATE assessments a SET total_score = v.total, letter_grade = v.letter, remark = v.remark, grading_revision_id = ${revisionId},
        subject_position = NULL, class_position = NULL, positions_computed_at = NULL,
        subject_signed_off_at = NULL, subject_signed_off_by = NULL, computed_at = ${now}, updated_at = ${now}
      FROM unnest(${part.map((u) => u.id)}::text[], ${part.map((u) => u.total)}::int[], ${part.map((u) => u.letter)}::text[], ${part.map((u) => u.remark)}::text[])
           AS v(id, total, letter, remark)
      WHERE a.id = v.id`;
  }
  return { updated: updates.length, removed: orphans.length };
}

export async function applyOverrideChange(db: TenantDb, ctx: ApplyContext, proposal: GradingOverrideProposal, p: OverridePlan, aggregation: AggregationService | null) {
  const now = new Date();
  if (p.strategy === "NONE" && (p.affected.length > 0 || p.papers.length > 0)) throw new ConflictError("PREVIEW_BLOCKED", "Choose what happens to the marks already entered.");
  const reason = ctx.reason ?? proposal.note ?? null;

  // ---- the scheme the scope will use ---------------------------------------------------
  let revisionId = p.revisionId;
  let newComponentIds: string[] = [];
  if (proposal.action === "SET" && p.newRevision) {
    const latest = await db.gradingSchemeRevision.aggregate({ where: { schemeId: p.newRevision.schemeId }, _max: { version: true } });
    revisionId = newId();
    await db.gradingSchemeRevision.create({
      data: { id: revisionId, schoolId: ctx.schoolId, schemeId: p.newRevision.schemeId, version: (latest._max.version ?? 0) + 1, summary: p.newRevision.summary, createdBy: ctx.actorId, reason, operationId: ctx.operationId },
    });
    const taken = new Set<string>();
    newComponentIds = p.newRevision.drafts.map(() => newId());
    await db.gradingComponent.createMany({
      data: p.newRevision.drafts.map((d, i) => {
        const key = generateComponentKey(d.label, taken);
        taken.add(key);
        return { id: newComponentIds[i]!, schoolId: ctx.schoolId, schemeId: p.newRevision!.schemeId, revisionId: revisionId!, key, label: d.label, weight: d.weight, orderIndex: i + 1, sourceComponentId: null };
      }),
    });
  }
  const targetComponents = p.target ? (p.target.revisionId === PENDING ? newComponentIds : p.target.componentIds) : [];
  const targetRevisionId = p.target ? (p.target.revisionId === PENDING ? revisionId! : p.target.revisionId) : null;

  // ---- what is replaced, kept for the restore -------------------------------------------
  const rows = p.strategy === "MIGRATE" || p.strategy === "ARCHIVE_AND_RESET" ? await rowsInCells(db, p.affected) : { scores: [], summaries: [] };
  const snapshotId = newId();
  await db.academicSnapshot.create({
    data: {
      id: snapshotId, schoolId: ctx.schoolId, operationId: ctx.operationId, createdBy: ctx.actorId,
      description: `Grading override ${proposal.action === "SET" ? "set" : "removed"}${p.strategy !== "NONE" ? ` (${p.strategy.toLowerCase().replace(/_/g, " ")})` : ""}`,
      scope: { termIds: [...new Set(p.affected.map((a) => a.termId))], overrideScope: p.scope },
      previousState: { kind: "OVERRIDE", endedOverrideIds: p.active ? [p.active.id] : [], paperLinks: p.papers.map((x) => ({ paperId: x.paperId, componentId: x.from })) },
      newState: { kind: "OVERRIDE", strategy: p.strategy },
      rowCount: rows.scores.length + rows.summaries.length,
      status: "AVAILABLE",
      expiresAt: ctx.retentionDays ? new Date(now.getTime() + ctx.retentionDays * 86_400_000) : null,
    },
  });
  await insertSnapshotRows(db, ctx.schoolId, snapshotId, "assessment_scores", rows.scores as never);
  await insertSnapshotRows(db, ctx.schoolId, snapshotId, "assessments", rows.summaries as never);

  // ---- overrides --------------------------------------------------------------------------
  if (p.active) await db.gradingOverride.update({ where: { id: p.active.id }, data: { active: false, endedAt: now, endedBy: ctx.actorId, endedOperationId: ctx.operationId } });
  const created: string[] = [];
  let overrideId: string | null = null;
  if (proposal.action === "SET") {
    overrideId = newId();
    await db.gradingOverride.create({ data: { id: overrideId, schoolId: ctx.schoolId, ...p.scope, revisionId: revisionId!, version: p.nextVersion, active: true, reason, operationId: ctx.operationId, createdBy: ctx.actorId } });
    created.push(overrideId);
  }
  for (const pin of p.pins) {
    const id = newId();
    await db.gradingOverride.create({ data: { id, schoolId: ctx.schoolId, ...pin.scope, revisionId: pin.revisionId, version: pin.version, active: true, reason: "Keeps marks already entered on the scheme they were entered under", operationId: ctx.operationId, createdBy: ctx.actorId } });
    created.push(id);
  }

  // ---- marks -------------------------------------------------------------------------------
  let migrated = 0;
  if (p.strategy === "MIGRATE" || p.strategy === "ARCHIVE_AND_RESET") {
    const levels = await levelIndex(db, [...new Set(p.affected.map((a) => a.termId))]);
    await deleteRows(db, { scores: rows.scores, summaries: [] });
    if (p.strategy === "MIGRATE") {
      const toInsert = p.planned.map((x) => ({ ...x, id: newId(), componentId: targetComponents[x.targetIndex]! }));
      for (let i = 0; i < toInsert.length; i += CHUNK) {
        const part = toInsert.slice(i, i + CHUNK);
        await db.$executeRaw`
          INSERT INTO assessment_scores (id, school_id, student_id, subject_id, term_id, component_id, score, entered_by, entered_at, updated_at)
          SELECT x.id, ${ctx.schoolId}, x.student_id, x.subject_id, x.term_id, x.component_id, x.score, ${ctx.actorId}, ${now}, ${now}
          FROM unnest(${part.map((r) => r.id)}::text[], ${part.map((r) => r.studentId)}::text[], ${part.map((r) => r.subjectId)}::text[],
                      ${part.map((r) => r.termId)}::text[], ${part.map((r) => r.componentId)}::text[], ${part.map((r) => r.score)}::int[])
               AS x(id, student_id, subject_id, term_id, component_id, score)`;
      }
      migrated = (await recomputeSummaries(db, rows, toInsert, targetRevisionId!, levels, now)).updated;
    } else {
      await deleteRows(db, { scores: [], summaries: rows.summaries });
    }
    const studentIds = [...new Set(rows.summaries.map((r) => r.studentId))];
    const termIds = [...new Set(p.affected.map((a) => a.termId))];
    await db.reportCard.updateMany({ where: { termId: { in: termIds }, studentId: { in: studentIds }, status: { in: ["SUBJECT_REVIEWED", "FORM_REVIEWED"] } }, data: { status: "DRAFT", formReviewedAt: null, formReviewedBy: null } });
    if (aggregation && p.strategy === "MIGRATE") {
      const arms = new Set(rows.summaries.map((r) => `${r.termId}|${r.classArmId}`));
      for (const k of arms) {
        const [termId, armId] = k.split("|") as [string, string];
        await aggregation.aggregateArmInTx(db, termId, armId);
      }
    }
  }

  // ---- exam papers ---------------------------------------------------------------------------
  for (const x of p.papers) {
    const to = x.toIndex === null ? null : targetComponents[x.toIndex] ?? null;
    await db.examPaper.updateMany({ where: { id: x.paperId, componentId: x.from }, data: { componentId: to } });
  }

  // ---- the integrity rule, inside this transaction --------------------------------------------
  const bad = await findIncompatibleTerms(db);
  const badPapers = await findIncompatiblePapers(db);
  if (bad.length > 0 || badPapers.length > 0) {
    throw new ConflictError("PREVIEW_STALE", "Marks or exam papers changed while this was being applied, so nothing was changed. Preview again.");
  }
  const restamped = await restampDraftCards(db, p.scopeTermIds);

  await db.academicSnapshot.update({
    where: { id: snapshotId },
    data: {
      newState: {
        kind: "OVERRIDE", strategy: p.strategy, createdOverrideIds: created, cells: p.affected.map(({ termId, subjectId, classLevelId }) => ({ termId, subjectId, classLevelId })),
        digest: p.affected.length ? await cellDigest(db, p.affected) : null,
        paperLinksAfter: p.papers.map((x) => ({ paperId: x.paperId, componentId: x.toIndex === null ? null : targetComponents[x.toIndex] ?? null })),
      } as Prisma.InputJsonValue,
    },
  });
  return {
    result: {
      action: proposal.action, strategy: p.strategy, overrideId, revisionId, version: p.nextVersion, endedOverrideId: p.active?.id ?? null,
      preservationOverrides: p.pins.length, groupsAffected: p.affected.length, scoresArchived: rows.scores.length, gradebookEntriesArchived: rows.summaries.length,
      gradebookEntriesRecomputed: migrated, examPapersChanged: p.papers.length, draftReportCardsRestamped: restamped,
    },
    snapshotId,
    auditAction: "academic-change.grading-override.execute",
    audit: { action: proposal.action, strategy: p.strategy, scope: p.scope, revisionId, overrideId, endedOverrideId: p.active?.id ?? null, version: p.nextVersion, preservationOverrides: p.pins.length, groupsAffected: p.affected.length, scoresArchived: rows.scores.length },
  };
}

export function gradingOverrideHandler(aggregation: AggregationService | null): ChangeHandler<GradingOverrideProposal, OverridePlan> {
  return {
    kind: "GRADING_OVERRIDE_CHANGE",
    parse(raw) {
      const checked = gradingOverrideProposalSchema.safeParse(raw);
      if (!checked.success) {
        throw new ValidationError(checked.error.issues[0]?.message ?? "That override is not valid.", { issues: checked.error.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })) });
      }
      return checked.data;
    },
    analyse: (db, proposal) => analyseOverrideChange(db, proposal),
    async apply(db, ctx, proposal, prepared) {
      if (prepared.impact.blockers.length > 0) throw new ConflictError("PREVIEW_BLOCKED", prepared.impact.blockers[0]!.message);
      return applyOverrideChange(db, ctx, proposal, prepared.plan, aggregation);
    },
  };
}
