import type { AcademicRestorePreview } from "@school-kit/types";

import { type TenantDb } from "../grading/grading-resolution";
import { digestKey, termDigest } from "./config-digest";
import { hashOf } from "./grading-change.rules";
import type { RestoreAnalysis } from "./snapshot-restore";

// Restoring a boundary change: the default set and the term pins go back, and the
// stored letters and remarks of recalculated terms are put back from the
// snapshot. The set the change created is kept (history is never deleted); it
// simply stops being the default. Refused, with the reason, if anything the
// restore would overwrite moved since.

type Pins = Record<string, string | null>;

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
  willRestore.schemeBindings = Object.keys(previous.termPins).length + 1;

  const fingerprint = hashOf({
    snapshotId: view.id, status: view.status, defaultNow: scheme.currentBoundarySetId,
    conflicts: conflicts.map((c) => c.code), willRestore,
    appliedDigest: applied.length ? digestKey(await termDigest(db, applied)) : null,
    pins: terms.map((t) => [t.id, t.boundarySetId]).sort(),
  });
  return { snapshot: view, conflicts, willRestore, willPreserve, willSkip, plan: null, dangerous: willRestore.summaries > 0, fingerprint };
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
  for (const [termId, pin] of Object.entries(previous.termPins)) await db.term.update({ where: { id: termId }, data: { boundarySetId: pin } });
  await db.gradingScheme.updateMany({ data: { currentBoundarySetId: previous.defaultSetId } });
  await db.academicSnapshot.update({
    where: { id: snapshot.id },
    data: { status: "RESTORED", restoredAt: new Date(), restoredBy: actorId, restoreResult: { summariesRestored } },
  });
  await db.academicChangeOperation.updateMany({ where: { id: snapshot.operationId, schoolId }, data: { status: "RESTORED" } });
  return { scoresRestored: 0, summariesRestored, papersRelinked: 0, termsKeptOnNewScheme: 0 };
}
