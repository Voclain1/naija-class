import { Prisma } from "@school-kit/db";
import type { AcademicRestorePreview } from "@school-kit/types";

import { loadResolutionContext, resolveCellIn, type TenantDb } from "../grading/grading-resolution";
import { cellDigest, cellKey, deleteRows, markedCells, rowsInCells, type Cell } from "./cell-scope";
import { digestKey, findIncompatiblePapers, findIncompatibleTerms, restampDraftCards, termDigest } from "./config-digest";
import { hashOf } from "./grading-change.rules";
import { analyseBoundaryRestore, applyBoundaryRestore } from "./boundary-restore";
import { analyseOverrideRestore, applyOverrideRestore } from "./override-restore";

// Restoring a snapshot puts back what the change took away, and refuses (with
// the reason) if anything it would overwrite has moved since. Nothing is merged
// or guessed: a restore is all-or-nothing, in one transaction.
//
// The rule that makes a restore safe is the same one every change obeys: after it,
// every score belongs to a column of the revision its term resolves to. A restore
// moves the school default back, which silently changes what every term that
// FOLLOWS the default resolves to, including terms created, and scored, after the
// change. So the restore plans every binding first (`planBindings`), keeps a term
// on the newer scheme where its scores need it, and finishes by proving the rule.

export interface BindingPlan {
  restoredDefault: string;
  /** Pin of every term after the restore. */
  pinsAfter: Map<string, string | null>;
  /** Terms that keep the newer scheme because scores entered after the change use it. */
  keptOnNewScheme: Map<string, string>;
  /** Exam-paper link of every paper that will change: paperId -> component (null = unlinked). */
  paperTargets: Map<string, { from: string | null; to: string | null }>;
  papersUnlinkedForLackOfEquivalent: number;
  problems: Array<{ code: string; message: string; count?: number }>;
}

export interface RestoreAnalysis {
  snapshot: {
    id: string;
    operationId: string;
    status: string;
    previousState: Record<string, unknown>;
    newState: Record<string, unknown>;
    scope: Record<string, unknown>;
    rowCount: number;
  };
  conflicts: AcademicRestorePreview["conflicts"];
  willRestore: AcademicRestorePreview["willRestore"];
  willPreserve: AcademicRestorePreview["willPreserve"];
  willSkip: AcademicRestorePreview["willSkip"];
  plan: BindingPlan | null;
  /** Boundary restores only. */
  boundaryPlan?: import("./boundary-restore").BoundaryRestorePlan | null;
  dangerous: boolean;
  fingerprint: string;
}

const DATE_KEYS = new Set(["createdAt", "updatedAt", "enteredAt", "computedAt", "positionsComputedAt", "subjectSignedOffAt"]);

export function revivePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) out[k] = DATE_KEYS.has(k) && typeof v === "string" ? new Date(v) : v;
  return out;
}

type Pin = string | null;

// Walk a column's lineage (`sourceComponentId`) until one belongs to `revisionId`.
async function equivalentInRevision(db: TenantDb, componentId: string, revisionId: string, cache: Map<string, string | null>): Promise<string | null> {
  const key = `${componentId}>${revisionId}`;
  if (cache.has(key)) return cache.get(key)!;
  let current: string | null = componentId;
  let found: string | null = null;
  for (let hops = 0; current && hops < 200; hops += 1) {
    const row: { id: string; revisionId: string; sourceComponentId: string | null } | null = await db.gradingComponent.findUnique({
      where: { id: current },
      select: { id: true, revisionId: true, sourceComponentId: true },
    });
    if (!row) break;
    if (row.revisionId === revisionId) {
      found = row.id;
      break;
    }
    current = row.sourceComponentId;
  }
  if (!found) {
    // The other direction: a column of the target revision that continues this one.
    const down = await db.gradingComponent.findFirst({ where: { revisionId, sourceComponentId: componentId }, select: { id: true } });
    found = down?.id ?? null;
  }
  cache.set(key, found);
  return found;
}

export async function planBindings(db: TenantDb, snapshot: RestoreAnalysis["snapshot"]): Promise<BindingPlan> {
  const previous = snapshot.previousState;
  const next = snapshot.newState;
  const restoredDefault = previous.defaultRevisionId as string;
  const previousPins = (previous.termPins as Record<string, Pin>) ?? {};
  const applied = new Set((next.appliedTermIds as string[]) ?? []);
  const problems: BindingPlan["problems"] = [];

  const terms = await db.term.findMany({ select: { id: true, gradingRevisionId: true } });
  const pinsAfter = new Map<string, Pin>();
  for (const t of terms) pinsAfter.set(t.id, t.id in previousPins ? previousPins[t.id]! : t.gradingRevisionId);

  // Which revisions do the marks that will REMAIN (not restored from the snapshot) use?
  // Only cells governed by the term binding count: a cell an override wins keeps its
  // override whatever the term is bound to. Snapshots taken before changes were
  // cell-scoped restore whole terms.
  const restoredCells = next.cells ? new Set((next.cells as Cell[]).map(cellKey)) : null;
  const ctx = await loadResolutionContext(db);
  const revisionsByTerm = new Map<string, Set<string>>();
  for (const c of await markedCells(db)) {
    if (restoredCells ? restoredCells.has(cellKey(c)) : applied.has(c.termId)) continue;
    if (resolveCellIn(ctx, c).from === "OVERRIDE") continue;
    const set = revisionsByTerm.get(c.termId) ?? new Set<string>();
    set.add(c.revisionId);
    revisionsByTerm.set(c.termId, set);
  }
  const keptOnNewScheme = new Map<string, string>();
  for (const [termId, revs] of revisionsByTerm) {
    const resolved = pinsAfter.get(termId) ?? restoredDefault;
    if (revs.size === 1 && revs.has(resolved)) continue;
    if (applied.has(termId)) {
      problems.push({
        code: "MARKS_ENTERED_SINCE_ON_NEW_SCHEME",
        message: "Marks were entered on the new scheme, in classes or subjects of these terms, after this change. Restoring would leave the term on two schemes.",
      });
      continue;
    }
    if (revs.size === 1) {
      const only = [...revs][0]!;
      keptOnNewScheme.set(termId, only);
      pinsAfter.set(termId, only);
    } else {
      problems.push({ code: "TERM_HAS_MIXED_SCHEMES", message: "A term holds scores under more than one grading scheme, so it cannot be restored automatically. Contact support." });
    }
  }

  // Exam papers: put back what the change moved (only where nothing moved since),
  // then make every paper agree with its term's scheme.
  const papers = await db.examPaper.findMany({ select: { id: true, termId: true, componentId: true, component: { select: { revisionId: true } } } });
  const originalLinks = new Map(((previous.paperLinks as Array<{ paperId: string; componentId: string }>) ?? []).map((p) => [p.paperId, p.componentId]));
  const relinkedByChange = new Map(((next.relinked as Array<{ paperId: string; componentId: string }>) ?? []).map((p) => [p.paperId, p.componentId]));
  const cache = new Map<string, string | null>();
  const paperTargets: BindingPlan["paperTargets"] = new Map();
  let unlinked = 0;
  for (const p of papers) {
    let target: string | null = p.componentId;
    const original = originalLinks.get(p.id);
    if (original !== undefined) {
      const movedTo = relinkedByChange.get(p.id) ?? null;
      if (p.componentId === movedTo) target = original;
    }
    const resolved = pinsAfter.get(p.termId) ?? restoredDefault;
    if (target) {
      const targetRevision = target === p.componentId ? p.component?.revisionId : (await db.gradingComponent.findUnique({ where: { id: target }, select: { revisionId: true } }))?.revisionId;
      if (targetRevision !== resolved) {
        const equivalent = await equivalentInRevision(db, target, resolved, cache);
        if (!equivalent) unlinked += 1;
        target = equivalent;
      }
    }
    if (target !== p.componentId) paperTargets.set(p.id, { from: p.componentId, to: target });
  }
  return { restoredDefault, pinsAfter, keptOnNewScheme, paperTargets, papersUnlinkedForLackOfEquivalent: unlinked, problems };
}

export async function analyseRestore(db: TenantDb, snapshotId: string): Promise<RestoreAnalysis | null> {
  const snap = await db.academicSnapshot.findUnique({ where: { id: snapshotId } });
  if (!snap) return null;
  const previous = snap.previousState as Record<string, unknown>;
  const next = snap.newState as Record<string, unknown>;
  const scope = snap.scope as Record<string, unknown>;
  const conflicts: AcademicRestorePreview["conflicts"] = [];
  const willRestore = { scores: 0, summaries: 0, schemeBindings: 0, examPapersRelinked: 0 };
  const willPreserve = { termsKeptOnNewScheme: 0, examPapersLeftAsTheyAre: 0 };
  const willSkip = { scoresWithNewerEntries: 0 };
  const view = { id: snap.id, operationId: snap.operationId, status: snap.status, previousState: previous, newState: next, scope, rowCount: snap.rowCount };

  if (previous.kind === "BOUNDARIES") return analyseBoundaryRestore(db, view);
  if (previous.kind === "OVERRIDE") return analyseOverrideRestore(db, view);

  if (snap.status !== "AVAILABLE") {
    conflicts.push({ code: "SNAPSHOT_NOT_AVAILABLE", message: snap.status === "RESTORED" ? "This snapshot has already been restored." : "This snapshot is no longer available." });
  }

  const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true } });
  if (previous.defaultRevisionId !== next.defaultRevisionId && scheme.currentRevisionId !== next.defaultRevisionId) {
    conflicts.push({ code: "SCHEME_CHANGED_SINCE", message: "The school's grading scheme was changed again after this change. Restore the newer change first, or keep both." });
  }
  const newPins = (next.newPins as Record<string, Pin>) ?? {};
  const pinnedIds = Object.keys(newPins);
  const pinnedTerms = pinnedIds.length ? await db.term.findMany({ where: { id: { in: pinnedIds } }, select: { id: true, gradingRevisionId: true } }) : [];
  const moved = pinnedTerms.filter((t) => t.gradingRevisionId !== newPins[t.id]);
  if (moved.length > 0) conflicts.push({ code: "TERM_SCHEME_CHANGED_SINCE", message: `${moved.length} term(s) were moved to a different grading scheme after this change.`, count: moved.length });

  const applied = (next.appliedTermIds as string[]) ?? [];
  if (applied.length > 0) {
    const digest = await termDigest(db, applied);
    // Cell-scoped changes compare only the cells they rewrote; older snapshots compare whole terms.
    const changed = next.cellDigest ? (await cellDigest(db, next.cells as Cell[])) !== next.cellDigest : digestKey(digest) !== next.digest;
    if (changed) {
      willSkip.scoresWithNewerEntries = digest.scores.rows;
      conflicts.push({
        code: "SCORES_CHANGED_SINCE",
        message: "Scores, summaries, report cards or exam papers in these terms changed after this change. Restoring would overwrite that work.",
        count: digest.scores.rows,
      });
    }
    const studentIds = await snapshotStudents(db, snapshotId);
    const approved = await db.reportCard.count({ where: { termId: { in: applied }, studentId: { in: studentIds }, status: { in: ["PRINCIPAL_APPROVED", "RELEASED"] } } });
    if (approved > 0) conflicts.push({ code: "RESULTS_APPROVED_IN_SCOPE", message: "Report cards in these terms were approved or released after this change. Reopen them first.", count: approved });
    willRestore.scores = await db.academicSnapshotRow.count({ where: { snapshotId, tableName: "assessment_scores" } });
    willRestore.summaries = await db.academicSnapshotRow.count({ where: { snapshotId, tableName: "assessments" } });
  }

  let plan: BindingPlan | null = null;
  if (conflicts.length === 0) {
    plan = await planBindings(db, view);
    for (const p of plan.problems) conflicts.push(p);
    willRestore.schemeBindings = [...plan.pinsAfter.entries()].length;
    willRestore.examPapersRelinked = [...plan.paperTargets.values()].filter((t) => t.to !== null).length;
    willPreserve.termsKeptOnNewScheme = plan.keptOnNewScheme.size;
    willPreserve.examPapersLeftAsTheyAre = 0;
  }

  const fingerprint = hashOf({
    snapshotId,
    status: snap.status,
    defaultNow: scheme.currentRevisionId,
    conflicts: conflicts.map((c) => c.code),
    willRestore,
    willPreserve,
    willSkip,
    appliedDigest: applied.length ? (next.cells ? await cellDigest(db, next.cells as Cell[]) : digestKey(await termDigest(db, applied))) : null,
    // Every binding the restore would write, so a change to any of them (a term
    // scored, a paper relinked, a term created) between preview and execute
    // invalidates the preview.
    pins: plan ? [...plan.pinsAfter.entries()].sort(([a], [b]) => (a < b ? -1 : 1)) : null,
    papers: plan ? [...plan.paperTargets.entries()].sort(([a], [b]) => (a < b ? -1 : 1)) : null,
  });
  return { snapshot: view, conflicts, willRestore, willPreserve, willSkip, plan, dangerous: willRestore.scores + willRestore.summaries > 0, fingerprint };
}

const CHUNK = 2000;

/** The students whose rows a snapshot holds (ids only), to scope approval checks. */
export async function snapshotStudents(db: TenantDb, snapshotId: string): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT DISTINCT payload->>'studentId' AS id FROM academic_snapshot_rows WHERE snapshot_id = ${snapshotId} AND payload ? 'studentId'`;
  return rows.map((r) => r.id);
}

export async function applyRestore(
  db: TenantDb,
  schoolId: string,
  analysis: RestoreAnalysis,
  actorId: string,
  operationId: string | null = null,
): Promise<{ scoresRestored: number; summariesRestored: number; papersRelinked: number; termsKeptOnNewScheme: number }> {
  const { snapshot, plan } = analysis;
  if (snapshot.previousState.kind === "BOUNDARIES") return applyBoundaryRestore(db, schoolId, analysis, actorId);
  if (snapshot.previousState.kind === "OVERRIDE") return applyOverrideRestore(db, schoolId, analysis, actorId, operationId);
  if (!plan) throw new Error("a restore cannot run without its binding plan");
  const next = snapshot.newState;
  let scoresRestored = 0;
  let summariesRestored = 0;

  const applied = (next.appliedTermIds as string[]) ?? [];
  if (applied.length > 0) {
    if (next.cells) {
      await deleteRows(db, await rowsInCells(db, next.cells as Cell[]));
    } else {
      await db.assessmentScore.deleteMany({ where: { termId: { in: applied } } });
      await db.assessment.deleteMany({ where: { termId: { in: applied } } });
    }
    const rows = await db.academicSnapshotRow.findMany({ where: { snapshotId: snapshot.id }, select: { tableName: true, payload: true } });
    const scores = rows.filter((r) => r.tableName === "assessment_scores").map((r) => revivePayload(r.payload as Record<string, unknown>));
    const summaries = rows.filter((r) => r.tableName === "assessments").map((r) => revivePayload(r.payload as Record<string, unknown>));
    for (let i = 0; i < scores.length; i += CHUNK) await db.assessmentScore.createMany({ data: scores.slice(i, i + CHUNK) as Prisma.AssessmentScoreCreateManyInput[] });
    for (let i = 0; i < summaries.length; i += CHUNK) await db.assessment.createMany({ data: summaries.slice(i, i + CHUNK) as Prisma.AssessmentCreateManyInput[] });
    scoresRestored = scores.length;
    summariesRestored = summaries.length;
  }

  for (const [termId, pin] of plan.pinsAfter) {
    await db.term.update({ where: { id: termId }, data: { gradingRevisionId: pin } });
  }
  await db.gradingScheme.updateMany({ data: { currentRevisionId: plan.restoredDefault } });

  let papersRelinked = 0;
  for (const [paperId, t] of plan.paperTargets) {
    const res = await db.examPaper.updateMany({ where: { id: paperId, componentId: t.from }, data: { componentId: t.to } });
    papersRelinked += res.count;
  }

  await restampDraftCards(db, applied);

  // Prove the rule before committing. A violation rolls the whole restore back.
  const badTerms = await findIncompatibleTerms(db);
  const badPapers = await findIncompatiblePapers(db);
  if (badTerms.length > 0 || badPapers.length > 0) {
    throw new Error(`restore would leave ${badTerms.length} term(s) and ${badPapers.length} exam paper(s) on an incompatible grading scheme`);
  }

  await db.academicSnapshot.update({
    where: { id: snapshot.id },
    data: { status: "RESTORED", restoredAt: new Date(), restoredBy: actorId, restoreResult: { scoresRestored, summariesRestored, papersRelinked, termsKeptOnNewScheme: plan.keptOnNewScheme.size } },
  });
  await db.academicChangeOperation.updateMany({ where: { id: snapshot.operationId, schoolId }, data: { status: "RESTORED" } });
  return { scoresRestored, summariesRestored, papersRelinked, termsKeptOnNewScheme: plan.keptOnNewScheme.size };
}
