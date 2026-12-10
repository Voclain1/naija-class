import { ConflictError, ValidationError, gradingOverrideProposalSchema, type AcademicImpactBlocker, type AcademicImpactPreview, type AcademicImpactWarning, type ConfirmationRequirements, type GradingOverrideProposal } from "@school-kit/types";

import type { ApplyContext, ChangeHandler, PreparedChange } from "./change-handler";
import { digestKey, findIncompatibleCells, findIncompatiblePapers, findIncompatibleTerms, restampDraftCards, termDigest } from "./config-digest";
import { newId, readCounts } from "./grading-change.analysis";
import { generateComponentKey, hashOf, summariseComponents } from "./grading-change.rules";
import { loadResolutionContext, overrideSpecificity, resolveCellIn, type OverrideRow, type TenantDb } from "../grading/grading-resolution";

// Grading overrides as a reviewed change: set or remove the scheme used for a
// session, class level, subject (or a term with a class level or subject).
// Resolution, specificity and the scope shapes are defined in
// grading-resolution.ts and the DTO. The change never moves a mark: where marks
// already exist for a cell it would affect, it is blocked with the way forward,
// and the integrity check runs again inside the same transaction.

export interface OverridePlan {
  scope: { academicYearId: string | null; termId: string | null; classLevelId: string | null; subjectId: string | null };
  active: { id: string; revisionId: string; version: number } | null;
  nextVersion: number;
  newRevision: { drafts: Array<{ label: string; weight: number }>; summary: string; schemeId: string } | null;
  revisionId: string | null;
  scopeTermIds: string[];
  revisionSummary: string | null;
}

const fail = (code: string, message: string): never => {
  throw new ValidationError(code, message);
};

export async function analyseOverrideChange(db: TenantDb, proposal: GradingOverrideProposal): Promise<PreparedChange<OverridePlan>> {
  const scope = {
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

  const sameScope = { academicYearId: scope.academicYearId, termId: scope.termId, classLevelId: scope.classLevelId, subjectId: scope.subjectId };
  const active = await db.gradingOverride.findFirst({ where: { ...sameScope, active: true }, select: { id: true, revisionId: true, version: true } });
  const latest = await db.gradingOverride.aggregate({ where: sameScope, _max: { version: true } });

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

  // Terms the scope can touch.
  const terms = await db.term.findMany({ select: { id: true, academicYearId: true } });
  const scopeTermIds = terms.filter((t) => (scope.termId ? t.id === scope.termId : scope.academicYearId ? t.academicYearId === scope.academicYearId : true)).map((t) => t.id);

  // What would resolve after the change, compared with where marks already sit.
  const ctx = await loadResolutionContext(db);
  const after = { ...ctx, overrides: ctx.overrides.filter((o) => o.id !== active?.id) };
  if (proposal.action === "SET") {
    const placeholder: OverrideRow = { id: "pending", ...sameScope, revisionId: revisionId ?? "pending-new-revision" };
    after.overrides = [...after.overrides, placeholder];
  }
  const mismatched = await findIncompatibleCells(db, after);
  const blockedTerms = [...new Set(mismatched.filter((m) => scopeTermIds.includes(m.termId)).map((m) => m.termId))];
  const blockers: AcademicImpactBlocker[] = [];
  if (blockedTerms.length > 0) {
    blockers.push({
      code: "SCORES_EXIST_IN_SCOPE",
      message: "Marks have already been entered, under the scheme these classes and subjects use now, for part of what you chose. This change would leave those marks in columns that no longer apply.",
      remedy: "Choose a scope that has no marks yet (a later term or session), or move those marks to the new columns first with Change grading scheme.",
      termIds: blockedTerms,
    });
  }
  const paperMismatch = (await findIncompatiblePapers(db, after)).length;
  if (paperMismatch > 0) {
    blockers.push({ code: "EXAM_PAPERS_LINKED", message: `${paperMismatch} exam paper(s) are linked to a column the new scheme would not have.`, remedy: "Unlink or relink those papers to the new columns, then try again." });
  }

  const counts = await readCounts(db, scopeTermIds, [], []);
  const confirmation: ConfirmationRequirements = { typedPhrase: null, acknowledgementRequired: true, reasonRequired: false, reauthenticationRequired: false };
  const consequences: string[] = [];
  const where = [scope.academicYearId ? "every term of the chosen session (including terms added later)" : null, scope.termId ? "the chosen term" : null, scope.classLevelId ? "the chosen class level" : null, scope.subjectId ? "the chosen subject" : null].filter(Boolean).join(", ");
  if (proposal.action === "SET") {
    consequences.push(`${where.charAt(0).toUpperCase()}${where.slice(1)} will use: ${revisionSummary}.`);
    consequences.push("Where several overrides apply to the same class and subject, the most specific wins: subject, then class level, then term, then session, then the school default.");
    if (active) consequences.push("The override now in place is kept in the history and replaced by this one.");
  } else {
    consequences.push(`The override for ${where} is removed. Those classes and subjects go back to the next most specific scheme that applies, or the school default.`);
    consequences.push("The removed override stays in the history and can be set again.");
  }
  const warnings: AcademicImpactWarning[] = [];
  const overlapping = ctx.overrides.filter((o) => o.id !== active?.id && overrideSpecificity(o) !== overrideSpecificity(scope) && Object.entries(scope).every(([k, v]) => !(o as unknown as Record<string, string | null>)[k] || v === null || (o as unknown as Record<string, string | null>)[k] === v)).length;
  if (overlapping > 0) warnings.push({ code: "OVERLAPS_OTHER_OVERRIDES", message: `${overlapping} other override(s) overlap this scope. The more specific one decides each class and subject.` });

  const impact: AcademicImpactPreview = {
    riskLevel: "SIGNIFICANT", counts, termPlan: [], warnings, blockers, consequences, migration: null, strategies: [],
  };
  const proposalHash = hashOf(proposal);
  const digest = await termDigest(db, scopeTermIds);
  const fingerprint = hashOf({ proposalHash, base: scheme.currentRevisionId, active, scopeTermIds, digest: digestKey(digest), overrides: ctx.overrides.map((o) => o.id).sort() });
  void resolveCellIn;
  return {
    riskLevel: "SIGNIFICANT", confirmation, impact, fingerprint, proposalHash, baseRef: scheme.currentRevisionId, strategy: null,
    plan: { scope, active, nextVersion: (latest._max.version ?? 0) + 1, newRevision, revisionId, scopeTermIds, revisionSummary },
  };
}

export async function applyOverrideChange(db: TenantDb, ctx: ApplyContext, proposal: GradingOverrideProposal, p: OverridePlan) {
  const now = new Date();
  let revisionId = p.revisionId;
  if (proposal.action === "SET" && p.newRevision) {
    const latest = await db.gradingSchemeRevision.aggregate({ where: { schemeId: p.newRevision.schemeId }, _max: { version: true } });
    revisionId = newId();
    await db.gradingSchemeRevision.create({
      data: { id: revisionId, schoolId: ctx.schoolId, schemeId: p.newRevision.schemeId, version: (latest._max.version ?? 0) + 1, summary: p.newRevision.summary, createdBy: ctx.actorId, reason: ctx.reason ?? proposal.note ?? null, operationId: ctx.operationId },
    });
    const taken = new Set<string>();
    await db.gradingComponent.createMany({
      data: p.newRevision.drafts.map((d, i) => {
        const key = generateComponentKey(d.label, taken);
        taken.add(key);
        return { id: newId(), schoolId: ctx.schoolId, schemeId: p.newRevision!.schemeId, revisionId: revisionId!, key, label: d.label, weight: d.weight, orderIndex: i + 1, sourceComponentId: null };
      }),
    });
  }
  if (p.active) {
    await db.gradingOverride.update({ where: { id: p.active.id }, data: { active: false, endedAt: now, endedBy: ctx.actorId, endedOperationId: ctx.operationId } });
  }
  let overrideId: string | null = null;
  if (proposal.action === "SET") {
    overrideId = newId();
    await db.gradingOverride.create({
      data: { id: overrideId, schoolId: ctx.schoolId, ...p.scope, revisionId: revisionId!, version: p.nextVersion, active: true, reason: ctx.reason ?? proposal.note ?? null, operationId: ctx.operationId, createdBy: ctx.actorId },
    });
  }
  // The integrity rule, inside this transaction: every mark sits in a column of the scheme its cell resolves to.
  const bad = await findIncompatibleTerms(db);
  const badPapers = await findIncompatiblePapers(db);
  if (bad.length > 0 || badPapers.length > 0) {
    throw new ConflictError("PREVIEW_STALE", "Marks or exam papers changed while this was being applied, so nothing was changed. Preview again.");
  }
  const restamped = await restampDraftCards(db, p.scopeTermIds);
  return {
    result: { action: proposal.action, overrideId, revisionId, version: p.nextVersion, endedOverrideId: p.active?.id ?? null, draftReportCardsRestamped: restamped },
    snapshotId: null,
    auditAction: "academic-change.grading-override.execute",
    audit: { action: proposal.action, scope: p.scope, revisionId, overrideId, endedOverrideId: p.active?.id ?? null, version: p.nextVersion },
  };
}

export const gradingOverrideHandler: ChangeHandler<GradingOverrideProposal, OverridePlan> = {
  kind: "GRADING_OVERRIDE_CHANGE",
  parse(raw) {
    const checked = gradingOverrideProposalSchema.safeParse(raw);
    if (!checked.success) {
      throw new ValidationError(checked.error.issues[0]?.message ?? "That override is not valid.", { issues: checked.error.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })) });
    }
    return checked.data;
  },
  analyse: (db, proposal) => analyseOverrideChange(db, proposal),
  apply: (db, ctx, proposal, prepared) => applyOverrideChange(db, ctx, proposal, prepared.plan),
};
