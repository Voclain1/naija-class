import { randomUUID } from "node:crypto";

import {
  ConflictError,
  ValidationError,
  type AcademicImpactBlocker,
  type AcademicImpactCounts,
  type AcademicImpactPreview,
  type AcademicImpactWarning,
  type AcademicRiskLevel,
  type AcademicStrategyOption,
  type ConfirmationRequirements,
  type GradingChangeProposal,
  type ScoreStrategy,
} from "@school-kit/types";

import { loadResolutionContext, resolveCellIn, type ResolutionContext, type TenantDb } from "../grading/grading-resolution";
import { cellCounts, markedCells, rowsInCells, type Cell } from "./cell-scope";
import { findIncompatibleCells, termDigest } from "./config-digest";
import {
  generateComponentKey,
  hashOf,
  planMigration,
  summariseComponents,
  validateMappings,
  type MigrationPlan,
  type SourceColumnInfo,
  type SourceScoreRow,
} from "./grading-change.rules";

// The analysis half of a grading-scheme change: validate the proposal against
// the school's real data, decide what happens to every term, and describe the
// impact. It WRITES NOTHING. The same function runs again inside the execute
// transaction (under the exclusive lock) and its fingerprint must match the
// one the administrator previewed, which is what makes a stale preview
// detectable instead of silently wrong.

export interface TermInfo {
  id: string;
  name: string;
  academicYearId: string;
  academicYearName: string;
  pin: string | null; // grading_revision_id
  resolvedRevisionId: string;
  scoreCount: number;
}

export interface NormalisedDraft {
  continuesComponentId: string | null;
  label: string;
  weight: number;
  key: string;
  orderIndex: number;
}

export type TermHandling = AcademicImpactPreview["termPlan"][number]["handling"];

export interface GradingAnalysis {
  schemeId: string;
  baseRevisionId: string;
  baseVersion: number;
  baseSummary: string;
  drafts: NormalisedDraft[];
  newSummary: string;
  strategy: ScoreStrategy;
  terms: TermInfo[];
  /** Terms whose scores are migrated or reset. */
  applyTermIds: string[];
  /** Terms kept on the scheme they use now: termId -> revision to pin. */
  pinToPrevious: Map<string, string>;
  /** Terms explicitly bound to the new revision (TERMS / ACADEMIC_YEAR targets). */
  bindToNew: string[];
  /** Terms whose exam-paper links move to the new revision. */
  rebindPaperTermIds: string[];
  /**
   * The exact cells whose marks are migrated or reset: cells of applyTermIds that
   * resolve to the new scheme after the change. A cell under an override that
   * still wins keeps its marks untouched.
   */
  applyCells: Cell[];
  /** The exam papers whose cell resolves to the new scheme after the change. */
  rebindPaperIds: string[];
  termHandling: Map<string, TermHandling>;
  migration: MigrationPlan | null;
  sourceRows: SourceScoreRow[];
  sourceColumns: Map<string, SourceColumnInfo>;
  impact: AcademicImpactPreview;
  fingerprint: string;
  riskLevel: AcademicRiskLevel;
  confirmation: ConfirmationRequirements;
  proposalHash: string;
}

const APPROVED_STATUSES = ["PRINCIPAL_APPROVED", "RELEASED"] as const;

function fail(code: string, message: string, issues?: Array<{ message: string; code?: string }>): never {
  throw new ValidationError(code, message, issues ? { issues } : undefined);
}

export async function analyseGradingChange(
  db: TenantDb,
  proposal: GradingChangeProposal,
): Promise<GradingAnalysis> {
  // ---- scheme + base revision ---------------------------------------------
  const scheme = await db.gradingScheme.findFirst({ select: { id: true, currentRevisionId: true, currentBoundarySetId: true } });
  if (!scheme) fail("SCHEME_COMPONENT_INVALID", "This school has no grading scheme.");
  if (scheme.currentRevisionId !== proposal.baseRevisionId) {
    throw new ConflictError(
      "SCHEME_BASE_STALE",
      "The grading scheme was changed after you opened this page. Reload to see the current scheme, then make your change again.",
    );
  }
  const baseRevision = await db.gradingSchemeRevision.findUniqueOrThrow({
    where: { id: scheme.currentRevisionId },
    select: { version: true, summary: true },
  });
  const baseComponents = await db.gradingComponent.findMany({
    where: { revisionId: scheme.currentRevisionId },
    select: { id: true, key: true, label: true, weight: true, orderIndex: true },
    orderBy: { orderIndex: "asc" },
  });
  const baseById = new Map(baseComponents.map((c) => [c.id, c]));

  // ---- drafts ----------------------------------------------------------------
  const taken = new Set<string>();
  const drafts: NormalisedDraft[] = proposal.components.map((c, index) => {
    let key: string;
    if (c.continuesComponentId) {
      const source = baseById.get(c.continuesComponentId);
      if (!source) {
        fail("SCHEME_COMPONENT_INVALID", `"${c.label}" continues a column that is not part of the current scheme. Reload and try again.`);
      }
      key = source.key;
    } else {
      key = "";
    }
    taken.add(key);
    return { continuesComponentId: c.continuesComponentId ?? null, label: c.label, weight: c.weight, key, orderIndex: index + 1 };
  });
  for (const d of drafts) {
    if (d.key === "") {
      d.key = generateComponentKey(d.label, taken);
      taken.add(d.key);
    }
  }
  const newSummary = summariseComponents(drafts);

  const sameShape =
    drafts.length === baseComponents.length &&
    drafts.every((d) => d.continuesComponentId && baseById.get(d.continuesComponentId)?.weight === d.weight) &&
    new Set(drafts.map((d) => d.continuesComponentId)).size === baseComponents.length;
  // A change of names or order alone is NOT edited in place: existing revisions
  // are immutable history. It becomes a new revision like any other, and terms
  // that already hold scores keep reading the old names unless the administrator
  // chooses to move them (docs/modules/academic-flexibility.md, D1).
  if (sameShape && proposal.target.type === "SCHOOL_DEFAULT") {
    const unchanged = drafts.every((d) => {
      const b = baseById.get(d.continuesComponentId!)!;
      return b.label === d.label && b.orderIndex === d.orderIndex;
    });
    if (unchanged) fail("SCHEME_NO_CHANGE", "Nothing would change: these are the columns and marks the school already uses.");
  }

  // ---- terms and scores -------------------------------------------------------
  const termRows = await db.term.findMany({
    select: { id: true, name: true, academicYearId: true, gradingRevisionId: true, academicYear: { select: { label: true } } },
    orderBy: [{ startDate: "asc" }],
  });
  const scoreGroups = await db.assessmentScore.groupBy({ by: ["termId"], _count: { _all: true } });
  const scoresByTerm = new Map(scoreGroups.map((g) => [g.termId, g._count._all]));
  const terms: TermInfo[] = termRows.map((t) => ({
    id: t.id,
    name: t.name,
    academicYearId: t.academicYearId,
    academicYearName: t.academicYear.label,
    pin: t.gradingRevisionId,
    resolvedRevisionId: t.gradingRevisionId ?? scheme.currentRevisionId,
    scoreCount: scoresByTerm.get(t.id) ?? 0,
  }));
  const termById = new Map(terms.map((t) => [t.id, t]));

  // ---- scope -----------------------------------------------------------------
  const plan = proposal.existingScores;
  const strategy = plan.strategy;
  const termHandling = new Map<string, TermHandling>();
  const pinToPrevious = new Map<string, string>();
  let applyTermIds: string[] = [];
  let bindToNew: string[] = [];
  let rebindPaperTermIds: string[] = [];

  {
    if (proposal.target.type === "SCHOOL_DEFAULT") {
      const followers = terms.filter((t) => t.pin === null);
      const affected = followers.filter((t) => t.scoreCount > 0);
      if (strategy === "PRESERVE") {
        for (const t of affected) pinToPrevious.set(t.id, t.resolvedRevisionId);
      } else {
        const chosen = new Set(plan.applyToTermIds);
        for (const id of chosen) {
          if (!affected.some((t) => t.id === id)) {
            fail("SCOPE_INVALID", "You chose a term that has no scores on the current scheme, or does not follow the school's scheme. Pick from the terms that hold scores.");
          }
        }
        if (affected.length > 0 && chosen.size === 0) {
          fail("STRATEGY_REQUIRED", "Choose which terms' scores to migrate or reset. Terms you do not choose keep their scores on the current scheme.");
        }
        applyTermIds = affected.filter((t) => chosen.has(t.id)).map((t) => t.id);
        for (const t of affected) if (!chosen.has(t.id)) pinToPrevious.set(t.id, t.resolvedRevisionId);
      }
      rebindPaperTermIds = followers.filter((t) => !pinToPrevious.has(t.id)).map((t) => t.id);
    } else {
      const ids =
        proposal.target.type === "TERMS"
          ? [...new Set(proposal.target.termIds)]
          : terms.filter((t) => t.academicYearId === (proposal.target as { academicYearId: string }).academicYearId).map((t) => t.id);
      if (ids.length === 0 || ids.some((id) => !termById.has(id))) {
        fail("SCOPE_INVALID", "One of the selected terms or sessions does not exist in this school.");
      }
      const affected = ids.filter((id) => termById.get(id)!.scoreCount > 0);
      if (strategy === "PRESERVE" && affected.length > 0) {
        throw new ValidationError(
          "PRESERVE_CONFLICTS_WITH_SCOPE",
          "Some selected terms already hold scores, so the new scheme cannot apply to them without changing those scores. Remove those terms from the selection, or choose to migrate or archive their scores.",
          { issues: [{ message: "Terms holding scores: " + affected.map((id) => termById.get(id)!.name).join(", ") }], termIds: affected },
        );
      }
      applyTermIds = strategy === "PRESERVE" ? [] : affected;
      bindToNew = ids;
      rebindPaperTermIds = ids;
    }
  }

  // ---- term handling labels ---------------------------------------------------
  for (const t of terms) {
    let h: TermHandling = "UNCHANGED";
    {
      if (applyTermIds.includes(t.id)) h = strategy === "MIGRATE" ? "SCORES_MIGRATED" : "SCORES_ARCHIVED_AND_RESET";
      else if (pinToPrevious.has(t.id)) h = "PINNED_TO_PREVIOUS_SCHEME";
      else if (bindToNew.includes(t.id) || (proposal.target.type === "SCHOOL_DEFAULT" && t.pin === null)) h = "INHERITS_NEW_SCHEME";
    }
    termHandling.set(t.id, h);
  }

  // ---- migration plan -----------------------------------------------------------
  // ---- exactly which cells (term x class level x subject) move to the new scheme ----
  const NEW = "pending-new-revision";
  const before = await loadResolutionContext(db);
  const afterCtx: ResolutionContext = {
    ...before,
    defaultRevisionId: proposal.target.type === "SCHOOL_DEFAULT" ? NEW : before.defaultRevisionId,
    terms: new Map([...before.terms].map(([id, t]) => [id, { ...t, pin: pinToPrevious.get(id) ?? (bindToNew.includes(id) ? NEW : t.pin) }])),
  };
  const applyCells: Cell[] = (await markedCells(db, applyTermIds))
    .filter((c) => resolveCellIn(afterCtx, c).revisionId === NEW)
    .map(({ termId, subjectId, classLevelId }) => ({ termId, subjectId, classLevelId }));
  const paperCandidates = rebindPaperTermIds.length
    ? await db.examPaper.findMany({ where: { termId: { in: rebindPaperTermIds }, componentId: { not: null } }, select: { id: true, termId: true, classLevelId: true, subjectId: true } })
    : [];
  const rebindPaperIds = paperCandidates.filter((p) => resolveCellIn(afterCtx, p).revisionId === NEW).map((p) => p.id);

  let migration: MigrationPlan | null = null;
  let sourceRows: SourceScoreRow[] = [];
  const sourceColumns = new Map<string, SourceColumnInfo>();
  const blockers: AcademicImpactBlocker[] = [];
  if (applyTermIds.length > 0 && strategy !== "PRESERVE") {
    sourceRows = (await rowsInCells(db, applyCells)).scores.map(({ id, studentId, subjectId, termId, componentId, score }) => ({ id, studentId, subjectId, termId, componentId, score }));
    const compIds = [...new Set(sourceRows.map((r) => r.componentId))];
    const comps = await db.gradingComponent.findMany({
      where: { id: { in: compIds } },
      select: { id: true, label: true, weight: true, revisionId: true },
    });
    for (const c of comps) sourceColumns.set(c.id, c);

    if (strategy === "MIGRATE") {
      const problems = validateMappings({
        mappings: plan.mappings,
        sourceColumns: new Map(comps.map((c) => [c.id, c.label])),
        targetCount: drafts.length,
        targetLabels: drafts.map((d) => d.label),
        incompleteMerge: plan.incompleteMerge,
      });
      if (problems.length > 0) {
        const first = problems[0]!;
        throw new ValidationError(first.code, first.message, { issues: problems.map((p) => ({ code: p.code, message: p.message })) });
      }
      migration = planMigration({
        rows: sourceRows,
        columns: sourceColumns,
        mappings: plan.mappings,
        targetWeights: drafts.map((d) => d.weight),
        targetLabels: drafts.map((d) => d.label),
        rounding: plan.rounding,
        incompleteMerge: plan.incompleteMerge,
        termRevision: new Map(applyTermIds.map((id) => [id, termById.get(id)!.resolvedRevisionId])),
      });
      if (migration.cellsOverflowing > 0) {
        blockers.push({
          code: "MIGRATION_OVERFLOW",
          message: `${migration.cellsOverflowing} student mark(s) would exceed the marks of the column they are moved to.`,
          remedy: "Use the proportional method for that column, or archive it instead.",
        });
      }
    }
  }

  // ---- counts over the terms this change decides about ---------------------------
  const touchedTermIds = [...new Set([...applyTermIds, ...pinToPrevious.keys(), ...bindToNew])];
  const counts = await readCounts(db, touchedTermIds, applyTermIds, rebindPaperTermIds);
  if (applyTermIds.length > 0) {
    // Marks that are migrated or reset: exactly the cells that move, not every class of the term.
    const exact = (await cellCounts(db, applyCells)).counts;
    Object.assign(counts, {
      students: exact.students, subjects: exact.subjects, classArms: exact.classArms, assessmentScores: exact.assessmentScores,
      gradebookEntries: exact.gradebookEntries, rankings: exact.rankings, draftReportCards: exact.draftReportCards,
      reviewedReportCards: exact.reviewedReportCards, approvedReportCards: exact.approvedReportCards, releasedReportCards: exact.releasedReportCards,
    });
  }
  counts.examPaperLinks = rebindPaperIds.length;

  // ---- blockers: a term pin must not pull a cell away from the override its marks were entered under ----
  if (pinToPrevious.size > 0) {
    const ctx = await loadResolutionContext(db);
    const after = { ...ctx, terms: new Map(ctx.terms) };
    for (const [termId, revisionId] of pinToPrevious) {
      const t = after.terms.get(termId);
      if (t) after.terms.set(termId, { ...t, pin: revisionId });
    }
    const mixed = (await findIncompatibleCells(db, after)).filter((m) => pinToPrevious.has(m.termId));
    if (mixed.length > 0) {
      blockers.push({
        code: "MIXED_SCHEMES_IN_TERM",
        message: "Some classes or subjects in these terms use their own override, so keeping the whole term on its previous scheme would move their marks into the wrong columns.",
        remedy: "Remove or change the override for those classes and subjects first (Grading overrides), then run this change again.",
        termIds: [...new Set(mixed.map((m) => m.termId))],
      });
    }
  }

  // ---- blockers: approved or released results in terms whose scores change -----
  if (applyTermIds.length > 0) {
    const approved = await db.reportCard.findMany({
      where: { termId: { in: applyTermIds }, status: { in: [...APPROVED_STATUSES] } },
      select: { termId: true },
      distinct: ["termId"],
    });
    if (approved.length > 0) {
      blockers.push({
        code: "RESULTS_APPROVED_IN_SCOPE",
        message: "Some report cards in the terms you chose are already approved or released. Their scores cannot change underneath them.",
        remedy: "Reopen those report cards first (Report cards → Reopen), then run this change. Or leave those terms on their current scheme.",
        termIds: approved.map((a) => a.termId),
      });
    }
  }

  // ---- risk + confirmation --------------------------------------------------------
  const recordsRewritten = applyTermIds.some((id) => (termById.get(id)?.scoreCount ?? 0) > 0);
  const anythingPinned = pinToPrevious.size > 0;
  let riskLevel: AcademicRiskLevel = "ROUTINE";
  if (recordsRewritten) riskLevel = "DANGER_ZONE";
  else if (anythingPinned) riskLevel = "SIGNIFICANT";

  const confirmation: ConfirmationRequirements =
    riskLevel === "DANGER_ZONE"
      ? {
          typedPhrase: strategy === "ARCHIVE_AND_RESET" ? "RESET ASSESSMENT SCORES" : "CHANGE GRADING SCHEME",
          acknowledgementRequired: true,
          reasonRequired: true,
          reauthenticationRequired: true,
        }
      : riskLevel === "SIGNIFICANT"
        ? { typedPhrase: null, acknowledgementRequired: true, reasonRequired: false, reauthenticationRequired: false }
        : { typedPhrase: null, acknowledgementRequired: false, reasonRequired: false, reauthenticationRequired: false };

  // ---- warnings, consequences, strategies --------------------------------------------
  const warnings: AcademicImpactWarning[] = [];
  const consequences: string[] = [];
  consequences.push(`The school moves from "${baseRevision.summary}" to "${newSummary}".`);
  for (const [termId] of pinToPrevious) {
    const t = termById.get(termId)!;
    consequences.push(`${t.name} (${t.academicYearName}) keeps ${baseRevision.summary}: its ${t.scoreCount} scores and report cards are not changed.`);
  }
  if (anythingPinned) {
    warnings.push({ code: "MIXED_SCHEMES", message: "Earlier terms stay on their own scheme, so their columns will differ from this one. Cumulative results use each term's total out of 100 and are not affected." });
  }
  if (strategy === "MIGRATE" && migration) {
    consequences.push(`${migration.cellsConverted} gradebook entries are converted with the ${plan.rounding.replace("_", " ").toLowerCase()} rule. The original scores are archived and can be restored.`);
    if (migration.cellsSkippedIncomplete > 0) warnings.push({ code: "MERGE_SKIPPED", message: `${migration.cellsSkippedIncomplete} entries are missing one of the merged columns and will be archived without a merged mark.` });
    if (migration.archivedWithoutDestination > 0) warnings.push({ code: "SCORES_ARCHIVED_WITHOUT_DESTINATION", message: `${migration.archivedWithoutDestination} scores are archived without being carried to a new column.` });
  }
  if (strategy === "ARCHIVE_AND_RESET" && applyTermIds.length > 0) {
    consequences.push(`${counts.assessmentScores} scores and ${counts.gradebookEntries} gradebook entries in the chosen terms are archived and removed so scores can be entered again. The archive can be restored.`);
  }
  if (applyTermIds.length > 0) {
    if (counts.draftReportCards + counts.reviewedReportCards > 0) warnings.push({ code: "REPORT_CARDS_NEED_REBUILD", message: "Report cards in these terms go back to draft. Rebuild them after the scores are in." });
    if (counts.rankings > 0) warnings.push({ code: "RANKINGS_RECOMPUTED", message: "Positions are recalculated from the new totals." });
    warnings.push({ code: "SIGN_OFF_CLEARED", message: "Subject teachers' sign-offs in these terms are cleared and must be done again." });
  }
  if (counts.examPaperLinks > 0) {
    const carried = drafts.some((d) => d.continuesComponentId);
    warnings.push({
      code: "EXAM_PAPER_LINKS",
      message: carried
        ? `${counts.examPaperLinks} examination papers are linked to a column. Papers follow a column that continues into the new scheme; papers whose column does not continue become unlinked.`
        : `${counts.examPaperLinks} examination papers are linked to a column. None of the new columns continues an existing one, so they become unlinked.`,
    });
  }

  const strategies = strategyOptions({ hasAffected: terms.some((t) => t.scoreCount > 0 && t.pin === null) || applyTermIds.length > 0, target: proposal.target.type, affectedInScope: proposal.target.type !== "SCHOOL_DEFAULT" && termsOfTarget(proposal, terms).some((id) => (termById.get(id)?.scoreCount ?? 0) > 0) });

  const termPlan: AcademicImpactPreview["termPlan"] = terms
    .filter((t) => t.scoreCount > 0 || (termHandling.get(t.id) ?? "UNCHANGED") !== "UNCHANGED")
    .map((t) => ({
      termId: t.id,
      termName: t.name,
      academicYearName: t.academicYearName,
      scoreCount: t.scoreCount,
      handling: termHandling.get(t.id) ?? "UNCHANGED",
    }));

  const proposalHash = hashOf(proposal);

  const impact: AcademicImpactPreview = {
    riskLevel,
    counts,
    termPlan,
    warnings,
    blockers,
    strategies,
    migration: migration
      ? { cellsConverted: migration.cellsConverted, cellsSkippedIncomplete: migration.cellsSkippedIncomplete, cellsOverflowing: migration.cellsOverflowing, sample: migration.sample }
      : null,
    consequences,
  };

  const fingerprint = await fingerprintOf(db, {
    scheme: scheme.currentRevisionId,
    boundarySet: scheme.currentBoundarySetId,
    pins: terms.map((t) => [t.id, t.pin]),
    touched: [...touchedTermIds, ...rebindPaperTermIds].sort(),
    cells: applyCells.map((c) => `${c.termId}|${c.subjectId}|${c.classLevelId ?? ""}`).sort(),
    papers: rebindPaperIds.sort(),
    strategy,
    proposalHash,
  });

  return {
    schemeId: scheme.id,
    baseRevisionId: scheme.currentRevisionId,
    baseVersion: baseRevision.version,
    baseSummary: baseRevision.summary,
    drafts,
    newSummary,
    strategy,
    terms,
    applyTermIds,
    pinToPrevious,
    bindToNew,
    rebindPaperTermIds,
    applyCells,
    rebindPaperIds,
    termHandling,
    migration,
    sourceRows,
    sourceColumns,
    impact,
    fingerprint,
    riskLevel,
    confirmation,
    proposalHash,
  };
}

function termsOfTarget(proposal: GradingChangeProposal, terms: TermInfo[]): string[] {
  if (proposal.target.type === "TERMS") return proposal.target.termIds;
  if (proposal.target.type === "ACADEMIC_YEAR") return terms.filter((t) => t.academicYearId === (proposal.target as { academicYearId: string }).academicYearId).map((t) => t.id);
  return [];
}

function strategyOptions(p: { hasAffected: boolean; target: string; affectedInScope: boolean }): AcademicStrategyOption[] {
  const preserveAvailable = p.target === "SCHOOL_DEFAULT" || !p.affectedInScope;
  return [
    {
      strategy: "PRESERVE",
      available: preserveAvailable,
      description: preserveAvailable
        ? "Keep every existing score and result exactly as it is, under the scheme it was entered with. The new scheme applies to terms without scores."
        : "Not available: the selected terms already hold scores. Remove them from the selection or choose another option.",
      riskLevel: "SIGNIFICANT",
    },
    {
      strategy: "MIGRATE",
      available: p.hasAffected,
      description: p.hasAffected
        ? "Convert existing scores to the new columns using mappings you approve, then recalculate totals, grades and positions. Originals are archived and restorable."
        : "Not available: no term holds scores that would need converting.",
      riskLevel: "DANGER_ZONE",
    },
    {
      strategy: "ARCHIVE_AND_RESET",
      available: p.hasAffected,
      description: p.hasAffected
        ? "Archive the scores in the terms you choose and clear them for fresh entry. The archive is restorable. Other terms are untouched."
        : "Not available: no term holds scores.",
      riskLevel: "DANGER_ZONE",
    },
  ];
}

export async function readCounts(
  db: TenantDb,
  touchedTermIds: string[],
  applyTermIds: string[],
  paperTermIds: string[],
): Promise<AcademicImpactCounts> {
  const empty: AcademicImpactCounts = {
    terms: touchedTermIds.length,
    termsWithScores: 0,
    classArms: 0,
    subjects: 0,
    students: 0,
    teachers: 0,
    assessmentScores: 0,
    gradebookEntries: 0,
    examPaperLinks: 0,
    cbtSittings: 0,
    draftReportCards: 0,
    reviewedReportCards: 0,
    approvedReportCards: 0,
    releasedReportCards: 0,
    rankings: 0,
    cumulativeResults: 0,
    promotionRecords: 0,
  };
  if (touchedTermIds.length === 0 && paperTermIds.length === 0) return empty;
  const inTouched = { termId: { in: touchedTermIds } };

  const [scoreRows, summaries, cards, teachers, papers] = await Promise.all([
    db.assessmentScore.findMany({ where: inTouched, select: { termId: true, studentId: true, subjectId: true } }),
    db.assessment.findMany({ where: inTouched, select: { classArmId: true, classPosition: true, subjectPosition: true } }),
    db.reportCard.findMany({ where: inTouched, select: { status: true, cumulativeAverage: true, promotionStatus: true } }),
    db.teacherAssignment.findMany({ where: inTouched, select: { teacherId: true }, distinct: ["teacherId"] }),
    db.examPaper.findMany({
      where: { termId: { in: paperTermIds }, componentId: { not: null } },
      select: { id: true, _count: { select: { cbtSittings: true } } },
    }),
  ]);
  const withScores = new Set(scoreRows.map((r) => r.termId));
  return {
    terms: touchedTermIds.length,
    termsWithScores: withScores.size,
    classArms: new Set(summaries.map((s) => s.classArmId)).size,
    subjects: new Set(scoreRows.map((r) => r.subjectId)).size,
    students: new Set(scoreRows.map((r) => r.studentId)).size,
    teachers: teachers.length,
    assessmentScores: scoreRows.length,
    gradebookEntries: summaries.length,
    examPaperLinks: papers.length,
    cbtSittings: papers.reduce((s, p) => s + p._count.cbtSittings, 0),
    draftReportCards: cards.filter((c) => c.status === "DRAFT").length,
    reviewedReportCards: cards.filter((c) => c.status === "SUBJECT_REVIEWED" || c.status === "FORM_REVIEWED").length,
    approvedReportCards: cards.filter((c) => c.status === "PRINCIPAL_APPROVED").length,
    releasedReportCards: cards.filter((c) => c.status === "RELEASED").length,
    rankings: summaries.filter((s) => s.classPosition !== null || s.subjectPosition !== null).length,
    cumulativeResults: cards.filter((c) => c.cumulativeAverage !== null).length,
    promotionRecords: cards.filter((c) => c.promotionStatus !== null).length,
  };
}

// What must be unchanged between preview and execute: the configuration, every
// term binding, and a per-row content digest of everything the change reads or
// rewrites (see config-digest.ts for why not "count + newest timestamp").
async function fingerprintOf(
  db: TenantDb,
  base: { scheme: string; boundarySet: string; pins: unknown; touched: string[]; cells: string[]; papers: string[]; strategy: string; proposalHash: string },
): Promise<string> {
  const digest = await termDigest(db, base.touched);
  return hashOf({ ...base, digest });
}

export function newId(): string {
  return randomUUID();
}
