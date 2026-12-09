import { ConflictError, ValidationError, gradeBoundaryChangeProposalSchema, resolveLetterGrade, type AcademicImpactBlocker, type AcademicImpactPreview, type AcademicImpactWarning, type AcademicRiskLevel, type ConfirmationRequirements, type GradeBoundaryChangeProposal } from "@school-kit/types";
import type { Prisma } from "@school-kit/db";

import type { AppliedChange, ApplyContext, ChangeHandler, PreparedChange } from "./change-handler";
import { digestKey, restampDraftCards, termDigest } from "./config-digest";
import { newId, readCounts } from "./grading-change.analysis";
import { insertSnapshotRows } from "./grading-change.apply";
import { hashOf } from "./grading-change.rules";
import { type TenantDb } from "../grading/grading-resolution";

// Letter-grade bands as an academic change. A change creates the next immutable
// boundary set. Terms that already hold graded results keep the set they were
// graded under (PRESERVE) unless the administrator chooses to recalculate their
// stored grades from the unchanged totals (RECALCULATE). Marks never change.

interface TermRow {
  id: string;
  name: string;
  academicYearId: string;
  academicYearName: string;
  pin: string | null;
  resolvedSetId: string;
  assessmentCount: number;
}

export interface BoundaryPlan {
  schemeId: string;
  baseSetId: string;
  baseVersion: number;
  baseSummary: string;
  drafts: Array<{ letter: string; minScore: number; maxScore: number; remark: string | null; orderIndex: number }>;
  newSummary: string;
  strategy: "PRESERVE" | "RECALCULATE";
  recalcTermIds: string[];
  pinToPrevious: Map<string, string>;
  bindToNew: string[];
  touched: string[];
  terms: TermRow[];
}

export const summariseBands = (b: ReadonlyArray<{ letter: string; minScore: number; maxScore: number }>) => b.map((x) => `${x.letter} ${x.minScore}-${x.maxScore}`).join(", ");

function fail(code: string, message: string): never {
  throw new ValidationError(code, message);
}

export async function analyseBoundaryChange(db: TenantDb, proposal: GradeBoundaryChangeProposal): Promise<PreparedChange<BoundaryPlan>> {
  const scheme = await db.gradingScheme.findFirst({ select: { id: true, currentBoundarySetId: true } });
  if (!scheme) fail("SCHEME_COMPONENT_INVALID", "This school has no grading scheme.");
  if (scheme.currentBoundarySetId !== proposal.baseBoundarySetId) {
    throw new ConflictError("SCHEME_BASE_STALE", "The grade boundaries were changed after you opened this page. Reload to see the current boundaries, then make your change again.");
  }
  const baseSet = await db.gradeBoundarySet.findUniqueOrThrow({ where: { id: scheme.currentBoundarySetId }, select: { version: true, summary: true } });
  const baseBands = await db.gradeBoundary.findMany({ where: { setId: scheme.currentBoundarySetId }, orderBy: { orderIndex: "asc" }, select: { letter: true, minScore: true, maxScore: true, remark: true } });
  const drafts = [...proposal.boundaries]
    .sort((a, b) => b.minScore - a.minScore)
    .map((b, i) => ({ letter: b.letter, minScore: b.minScore, maxScore: b.maxScore, remark: b.remark ?? null, orderIndex: i + 1 }));
  const newSummary = summariseBands(drafts);

  const same = baseBands.length === drafts.length && drafts.every((d) => baseBands.some((b) => b.letter === d.letter && b.minScore === d.minScore && b.maxScore === d.maxScore && (b.remark ?? null) === d.remark));
  if (same && proposal.target.type === "SCHOOL_DEFAULT") fail("SCHEME_NO_CHANGE", "Nothing would change: these are the grade boundaries the school already uses.");

  const termRows = await db.term.findMany({
    select: { id: true, name: true, academicYearId: true, boundarySetId: true, academicYear: { select: { label: true } } },
    orderBy: [{ startDate: "asc" }],
  });
  const groups = await db.assessment.groupBy({ by: ["termId"], _count: { _all: true } });
  const counts = new Map(groups.map((g) => [g.termId, g._count._all]));
  const terms: TermRow[] = termRows.map((t) => ({
    id: t.id, name: t.name, academicYearId: t.academicYearId, academicYearName: t.academicYear.label,
    pin: t.boundarySetId, resolvedSetId: t.boundarySetId ?? scheme.currentBoundarySetId, assessmentCount: counts.get(t.id) ?? 0,
  }));
  const byId = new Map(terms.map((t) => [t.id, t]));

  const strategy = proposal.existingResults.strategy;
  const pinToPrevious = new Map<string, string>();
  let recalcTermIds: string[] = [];
  let bindToNew: string[] = [];
  if (proposal.target.type === "SCHOOL_DEFAULT") {
    const affected = terms.filter((t) => t.pin === null && t.assessmentCount > 0);
    if (strategy === "PRESERVE") {
      for (const t of affected) pinToPrevious.set(t.id, t.resolvedSetId);
    } else {
      const chosen = new Set(proposal.existingResults.applyToTermIds);
      for (const id of chosen) if (!affected.some((t) => t.id === id)) fail("SCOPE_INVALID", "You chose a term that holds no graded results, or that does not follow the school's boundaries.");
      if (affected.length > 0 && chosen.size === 0) fail("STRATEGY_REQUIRED", "Choose which terms' grades to recalculate. Terms you do not choose keep their grades.");
      recalcTermIds = affected.filter((t) => chosen.has(t.id)).map((t) => t.id);
      for (const t of affected) if (!chosen.has(t.id)) pinToPrevious.set(t.id, t.resolvedSetId);
    }
  } else {
    const ids = proposal.target.type === "TERMS" ? [...new Set(proposal.target.termIds)] : terms.filter((t) => t.academicYearId === (proposal.target as { academicYearId: string }).academicYearId).map((t) => t.id);
    if (ids.length === 0 || ids.some((id) => !byId.has(id))) fail("SCOPE_INVALID", "One of the selected terms or sessions does not exist in this school.");
    const affected = ids.filter((id) => byId.get(id)!.assessmentCount > 0);
    if (strategy === "PRESERVE" && affected.length > 0) {
      throw new ValidationError("PRESERVE_CONFLICTS_WITH_SCOPE", "Some selected terms already hold graded results, so the new boundaries cannot apply to them without recalculating their grades. Remove those terms, or choose to recalculate.", { termIds: affected });
    }
    recalcTermIds = strategy === "RECALCULATE" ? affected : [];
    bindToNew = ids;
  }

  const touched = [...new Set([...recalcTermIds, ...pinToPrevious.keys(), ...bindToNew])];
  const impactCounts = await readCounts(db, touched, recalcTermIds, []);

  const blockers: AcademicImpactBlocker[] = [];
  if (recalcTermIds.length > 0) {
    const issued = await db.reportCard.findMany({ where: { termId: { in: recalcTermIds }, status: { in: ["PRINCIPAL_APPROVED", "RELEASED"] } }, select: { termId: true }, distinct: ["termId"] });
    if (issued.length > 0) {
      blockers.push({ code: "RESULTS_APPROVED_IN_SCOPE", message: "Some report cards in the terms you chose are already approved or released, and their grades would change.", remedy: "Reopen those results first (Results → Reopen), then recalculate. Or leave those terms on their current boundaries.", termIds: issued.map((i) => i.termId) });
    }
  }

  const recalcRows = recalcTermIds.length > 0;
  const riskLevel: AcademicRiskLevel = recalcRows ? "DANGER_ZONE" : pinToPrevious.size > 0 ? "SIGNIFICANT" : "ROUTINE";
  const confirmation: ConfirmationRequirements =
    riskLevel === "DANGER_ZONE"
      ? { typedPhrase: "CHANGE GRADE BOUNDARIES", acknowledgementRequired: true, reasonRequired: true, reauthenticationRequired: true }
      : riskLevel === "SIGNIFICANT"
        ? { typedPhrase: null, acknowledgementRequired: true, reasonRequired: false, reauthenticationRequired: false }
        : { typedPhrase: null, acknowledgementRequired: false, reasonRequired: false, reauthenticationRequired: false };

  const warnings: AcademicImpactWarning[] = [];
  const consequences = [`The grade boundaries move from "${baseSet.summary}" to "${newSummary}". Marks and totals do not change.`];
  for (const [id] of pinToPrevious) consequences.push(`${byId.get(id)!.name} (${byId.get(id)!.academicYearName}) keeps its existing grades and the boundaries it was graded under.`);
  if (recalcRows) {
    consequences.push(`${impactCounts.gradebookEntries} stored grades in the chosen terms are recalculated from their totals. The previous grades are archived and can be restored.`);
    warnings.push({ code: "GRADES_RECALCULATED", message: "Letter grades and remarks in these terms change; report cards must be regenerated to show them." });
  }

  const termPlan: AcademicImpactPreview["termPlan"] = terms
    .filter((t) => t.assessmentCount > 0 || recalcTermIds.includes(t.id) || pinToPrevious.has(t.id) || bindToNew.includes(t.id))
    .map((t) => ({
      termId: t.id, termName: t.name, academicYearName: t.academicYearName, scoreCount: t.assessmentCount,
      handling: recalcTermIds.includes(t.id) ? "GRADES_RECALCULATED" : pinToPrevious.has(t.id) ? "PINNED_TO_PREVIOUS_BOUNDARIES" : bindToNew.includes(t.id) || (proposal.target.type === "SCHOOL_DEFAULT" && t.pin === null) ? "INHERITS_NEW_BOUNDARIES" : "UNCHANGED",
    }));

  const anyAffected = terms.some((t) => t.pin === null && t.assessmentCount > 0);
  const impact: AcademicImpactPreview = {
    riskLevel, counts: impactCounts, termPlan, warnings, blockers, consequences, migration: null,
    strategies: [
      { strategy: "PRESERVE", available: proposal.target.type === "SCHOOL_DEFAULT" || !termRows.some((t) => bindToNew.includes(t.id) && (counts.get(t.id) ?? 0) > 0), description: "Keep every stored grade as it is, under the boundaries it was graded with. The new boundaries apply to terms without graded results.", riskLevel: "SIGNIFICANT" },
      { strategy: "RECALCULATE", available: anyAffected || recalcRows || bindToNew.length > 0, description: "Recalculate the stored letter grades and remarks of the terms you choose from their unchanged totals. The previous grades are archived and restorable.", riskLevel: "DANGER_ZONE" },
    ],
  };

  const proposalHash = hashOf(proposal);
  const digest = await termDigest(db, touched);
  const fingerprint = hashOf({ base: scheme.currentBoundarySetId, pins: terms.map((t) => [t.id, t.pin]), digest: digestKey(digest), proposalHash });
  return {
    riskLevel, confirmation, impact, fingerprint, proposalHash, baseRef: scheme.currentBoundarySetId, strategy,
    plan: { schemeId: scheme.id, baseSetId: scheme.currentBoundarySetId, baseVersion: baseSet.version, baseSummary: baseSet.summary, drafts, newSummary, strategy, recalcTermIds, pinToPrevious, bindToNew, touched, terms },
  };
}

export async function applyBoundaryChange(db: TenantDb, ctx: ApplyContext, proposal: GradeBoundaryChangeProposal, p: BoundaryPlan): Promise<AppliedChange> {
  const now = new Date();
  const latest = await db.gradeBoundarySet.aggregate({ _max: { version: true } });
  const version = (latest._max.version ?? 0) + 1;
  const setId = newId();
  await db.gradeBoundarySet.create({ data: { id: setId, schoolId: ctx.schoolId, version, summary: p.newSummary, createdBy: ctx.actorId, reason: proposal.note ?? null, operationId: ctx.operationId } });
  await db.gradeBoundary.createMany({ data: p.drafts.map((d) => ({ schoolId: ctx.schoolId, setId, letter: d.letter, minScore: d.minScore, maxScore: d.maxScore, remark: d.remark, orderIndex: d.orderIndex })) });

  const previousPins: Record<string, string | null> = {};
  for (const id of p.touched) previousPins[id] = p.terms.find((t) => t.id === id)!.pin;

  const snapshotId = newId();
  const rows = p.recalcTermIds.length ? await db.assessment.findMany({ where: { termId: { in: p.recalcTermIds } }, select: { id: true, letterGrade: true, remark: true, totalScore: true } }) : [];
  await db.academicSnapshot.create({
    data: {
      id: snapshotId, schoolId: ctx.schoolId, operationId: ctx.operationId, createdBy: ctx.actorId,
      description: `Changed grade boundaries: ${p.baseSummary} → ${p.newSummary}`,
      scope: { termIds: p.touched },
      previousState: { kind: "BOUNDARIES", defaultSetId: p.baseSetId, termPins: previousPins },
      newState: { kind: "BOUNDARIES", defaultSetId: proposal.target.type === "SCHOOL_DEFAULT" ? setId : p.baseSetId, setId, appliedTermIds: p.recalcTermIds },
      rowCount: rows.length, status: "AVAILABLE",
      expiresAt: ctx.retentionDays ? new Date(now.getTime() + ctx.retentionDays * 86_400_000) : null,
    },
  });
  await insertSnapshotRows(db, ctx.schoolId, snapshotId, "assessments", rows as never);

  let recalculated = 0;
  if (p.recalcTermIds.length > 0) {
    const newBands = p.drafts;
    for (const band of newBands) {
      const res = await db.assessment.updateMany({
        where: { termId: { in: p.recalcTermIds }, totalScore: { gte: band.minScore, lte: band.maxScore } },
        data: { letterGrade: band.letter, remark: band.remark },
      });
      recalculated += res.count;
    }
    void resolveLetterGrade;
  }

  let pinned = 0;
  let bound = 0;
  if (proposal.target.type === "SCHOOL_DEFAULT") {
    for (const [termId, prev] of p.pinToPrevious) { await db.term.update({ where: { id: termId }, data: { boundarySetId: prev } }); pinned += 1; }
    await db.gradingScheme.update({ where: { id: p.schemeId }, data: { currentBoundarySetId: setId } });
  } else {
    for (const termId of p.bindToNew) { await db.term.update({ where: { id: termId }, data: { boundarySetId: setId } }); bound += 1; }
  }

  await restampDraftCards(db, p.recalcTermIds);
  const newPins: Record<string, string | null> = {};
  for (const id of p.touched) newPins[id] = (await db.term.findUniqueOrThrow({ where: { id }, select: { boundarySetId: true } })).boundarySetId;
  const snap = await db.academicSnapshot.findUniqueOrThrow({ where: { id: snapshotId }, select: { newState: true } });
  await db.academicSnapshot.update({
    where: { id: snapshotId },
    data: { newState: { ...(snap.newState as object), newPins, digest: digestKey(await termDigest(db, p.recalcTermIds)) } as Prisma.InputJsonValue },
  });
  return {
    result: { snapshotId, newBoundarySetId: setId, newVersion: version, strategy: p.strategy, gradesRecalculated: recalculated, termsPinnedToPrevious: pinned, termsBoundToNew: bound },
    snapshotId,
    auditAction: "academic-change.grade-boundaries.execute",
    audit: {
      previousConfiguration: { boundarySetId: p.baseSetId, version: p.baseVersion, summary: p.baseSummary },
      newConfiguration: { boundarySetId: setId, version, summary: p.newSummary },
      strategy: p.strategy, target: proposal.target.type, snapshotId,
    },
  };
}

export const gradeBoundaryHandler: ChangeHandler<GradeBoundaryChangeProposal, BoundaryPlan> = {
  kind: "GRADE_BOUNDARY_CHANGE",
  parse(raw) {
    const checked = gradeBoundaryChangeProposalSchema.safeParse(raw);
    if (!checked.success) {
      throw new ValidationError(checked.error.issues[0]?.message ?? "Those grade boundaries are not valid.", { issues: checked.error.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })) });
    }
    return checked.data;
  },
  analyse: (db, proposal) => analyseBoundaryChange(db, proposal),
  async apply(db, ctx, proposal, prepared) {
    return applyBoundaryChange(db, ctx, proposal, prepared.plan);
  },
};
