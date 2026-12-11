import type { AcademicRestorePreview } from "@school-kit/types";

import { type TenantDb } from "../grading/grading-resolution";
import { digestKey, restampDraftCards, termDigest } from "./config-digest";
import { hashOf } from "./grading-change.rules";
import type { RestoreAnalysis } from "./snapshot-restore";

// Restoring a boundary change: the default set and the term pins go back, and the
// stored letters and remarks of recalculated terms are put back from the
// snapshot. The set the change created is kept (history is never deleted); it
// simply stops being the default. Refused, with the reason, if anything the
// restore would overwrite moved since.

type Pins = Record<string, string | null>;

export interface BoundaryRestorePlan {
  /** Pin of every term the restore touches, after it runs. */
  pinsAfter: Map<string, string | null>;
  /** Terms that follow the default and were graded after the change: they keep the new bands. */
  keptOnNewSet: string[];
}

// What a restore writes. Terms the change itself pinned or recalculated go back
// to what they had. A term that follows the default and holds graded results
// the change did not create (it was graded, or had its grades edited, under the
// new bands) must NOT silently start reading the old bands: it is pinned to the
// set it was graded under. A term with no results simply follows the default.
export async function planBoundaryRestore(db: TenantDb, view: RestoreAnalysis["snapshot"]): Promise<BoundaryRestorePlan> {
  const previous = view.previousState as { defaultSetId: string; termPins: Pins };
  const next = view.newState as { defaultSetId: string };
  const pinsAfter = new Map<string, string | null>(Object.entries(previous.termPins));
  const keptOnNewSet: string[] = [];
  if (previous.defaultSetId !== next.defaultSetId) {
    const terms = await db.term.findMany({ select: { id: true, boundarySetId: true } });
    const graded = new Set((await db.assessment.groupBy({ by: ["termId"], _count: { _all: true } })).map((g) => g.termId));
    for (const t of terms) {
      if (pinsAfter.has(t.id)) continue;
      if (t.boundarySetId === null && graded.has(t.id)) {
        pinsAfter.set(t.id, next.defaultSetId);
        keptOnNewSet.push(t.id);
      }
    }
  }
  return { pinsAfter, keptOnNewSet };
}

// Assessments whose stored letter disagrees with the bands their term resolves to.
async function letterDisagreements(db: TenantDb, termIds: string[]): Promise<number> {
  if (termIds.length === 0) return 0;
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n
      FROM assessments a
      JOIN terms t ON t.id = a.term_id
      JOIN grading_schemes g ON g.school_id = a.school_id
      LEFT JOIN grade_boundaries b
        ON b.set_id = COALESCE(t.boundary_set_id, g.current_boundary_set_id)
       AND a.total_score BETWEEN b.min_score AND b.max_score
     WHERE a.term_id = ANY(${termIds}::text[]) AND a.letter_grade IS NOT NULL
       AND b.letter IS DISTINCT FROM a.letter_grade`;
  return Number(rows[0]?.n ?? 0n);
}

export async function analyseBoundaryRestore(db: TenantDb, view: RestoreAnalysis["snapshot"]): Promise<RestoreAnalysis> {
  const previous = view.previousState as { defaultSetId: string; termPins: Pins };
  const next = view.newState as { defaultSetId: string; newPins?: Pins; appliedTermIds?: string[]; digest?: string };
  const conflicts: AcademicRestorePreview["conflicts"] = [];
  const willRestore = { scores: 0, summaries: 0, schemeBindings: 0, examPapersRelinked: 0 };
  const willPreserve = { termsKeptOnNewScheme: 0, examPapersLeftAsTheyAre: 0 };
  const willSkip = { scoresWithNewerEntries: 0 };

  if (view.status !== "AVAILABLE") {
    conflicts.push({ code: "SNAPSHOT_NOT_AVAILABLE", message: view.status === "RESTORED" ? "This snapshot has already been restored." : "This snapshot is no longer available." });
  }
  const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentBoundarySetId: true } });
  if (previous.defaultSetId !== next.defaultSetId && scheme.currentBoundarySetId !== next.defaultSetId) {
    conflicts.push({ code: "BOUNDARIES_CHANGED_SINCE", message: "The school's grade boundaries were changed again after this change. Restore the newer change first, or keep both." });
  }
  const newPins = next.newPins ?? {};
  const termIds = Object.keys(newPins);
  const terms = termIds.length ? await db.term.findMany({ where: { id: { in: termIds } }, select: { id: true, boundarySetId: true } }) : [];
  const moved = terms.filter((t) => t.boundarySetId !== newPins[t.id]);
  if (moved.length > 0) conflicts.push({ code: "TERM_BOUNDARIES_CHANGED_SINCE", message: `${moved.length} term(s) were moved to different grade boundaries after this change.`, count: moved.length });

  const applied = next.appliedTermIds ?? [];
  if (applied.length > 0) {
    const digest = await termDigest(db, applied);
    if (digestKey(digest) !== next.digest) {
      willSkip.scoresWithNewerEntries = digest.scores.rows;
      conflicts.push({ code: "SCORES_CHANGED_SINCE", message: "Scores, grades, report cards or exam papers in these terms changed after this change. Restoring would overwrite that work.", count: digest.scores.rows });
    }
    const approved = await db.reportCard.count({ where: { termId: { in: applied }, status: { in: ["PRINCIPAL_APPROVED", "RELEASED"] } } });
    if (approved > 0) conflicts.push({ code: "RESULTS_APPROVED_IN_SCOPE", message: "Report cards in these terms were approved or released after this change. Reopen them first.", count: approved });
    willRestore.summaries = await db.academicSnapshotRow.count({ where: { snapshotId: view.id, tableName: "assessments" } });
  }
  let plan: BoundaryRestorePlan | null = null;
  if (conflicts.length === 0) {
    plan = await planBoundaryRestore(db, view);
    willRestore.schemeBindings = plan.pinsAfter.size + 1;
    willPreserve.termsKeptOnNewScheme = plan.keptOnNewSet.length;
  }

  const fingerprint = hashOf({
    snapshotId: view.id, status: view.status, defaultNow: scheme.currentBoundarySetId,
    conflicts: conflicts.map((c) => c.code), willRestore,
    appliedDigest: applied.length ? digestKey(await termDigest(db, applied)) : null,
    pins: terms.map((t) => [t.id, t.boundarySetId]).sort(),
    // Every binding the restore would write, so a term created, graded or pinned
    // between preview and execute invalidates the preview.
    plan: plan ? [...plan.pinsAfter.entries()].sort(([a], [b]) => (a < b ? -1 : 1)) : null,
  });
  return { snapshot: view, conflicts, willRestore, willPreserve, willSkip, plan: null, boundaryPlan: plan, dangerous: willRestore.summaries > 0, fingerprint };
}

export async function applyBoundaryRestore(db: TenantDb, schoolId: string, analysis: RestoreAnalysis, actorId: string) {
  const { snapshot } = analysis;
  const previous = snapshot.previousState as { defaultSetId: string; termPins: Pins };
  const applied = (snapshot.newState.appliedTermIds as string[] | undefined) ?? [];
  let summariesRestored = 0;
  if (applied.length > 0) {
    const rows = await db.academicSnapshotRow.findMany({ where: { snapshotId: snapshot.id, tableName: "assessments" }, select: { payload: true } });
    for (const r of rows) {
      const p = r.payload as { id: string; letterGrade: string | null; remark: string | null };
      const res = await db.assessment.updateMany({ where: { id: p.id }, data: { letterGrade: p.letterGrade, remark: p.remark } });
      summariesRestored += res.count;
    }
  }
  const plan = analysis.boundaryPlan;
  if (!plan) throw new Error("a boundary restore cannot run without its plan");
  const touched = [...new Set([...plan.pinsAfter.keys(), ...applied])];
  const before = await letterDisagreements(db, touched);
  for (const [termId, pin] of plan.pinsAfter) await db.term.update({ where: { id: termId }, data: { boundarySetId: pin } });
  await db.gradingScheme.updateMany({ data: { currentBoundarySetId: previous.defaultSetId } });
  await restampDraftCards(db, touched);
  // Prove before committing: no term the restore touched may end up reading bands
  // that disagree with its stored letters more than it did before. A violation rolls it all back.
  if ((await letterDisagreements(db, touched)) > before) {
    throw new Error("restore would leave a term's stored grades disagreeing with the grade boundaries it reads");
  }
  await db.academicSnapshot.update({
    where: { id: snapshot.id },
    data: { status: "RESTORED", restoredAt: new Date(), restoredBy: actorId, restoreResult: { summariesRestored, termsKeptOnNewScheme: plan.keptOnNewSet.length } },
  });
  await db.academicChangeOperation.updateMany({ where: { id: snapshot.operationId, schoolId }, data: { status: "RESTORED" } });
  return { scoresRestored: 0, summariesRestored, papersRelinked: 0, termsKeptOnNewScheme: plan.keptOnNewSet.length };
}
