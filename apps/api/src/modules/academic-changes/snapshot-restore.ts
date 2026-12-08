import { Prisma } from "@school-kit/db";
import type { AcademicRestorePreview } from "@school-kit/types";

import { type TenantDb } from "../grading/grading-resolution";
import { hashOf } from "./grading-change.rules";

// Restoring a snapshot puts back exactly what the change took away, and
// refuses (with the reason) if anything it would overwrite has moved since.
// Nothing is merged or guessed: a restore is all-or-nothing.

export interface RestoreAnalysis {
  snapshot: {
    id: string;
    operationId: string;
    status: string;
    expiresAt: Date;
    previousState: Record<string, unknown>;
    newState: Record<string, unknown>;
    scope: Record<string, unknown>;
    rowCount: number;
  };
  conflicts: AcademicRestorePreview["conflicts"];
  willRestore: AcademicRestorePreview["willRestore"];
  willSkip: AcademicRestorePreview["willSkip"];
  dangerous: boolean;
  fingerprint: string;
}

const DATE_KEYS = new Set([
  "createdAt",
  "updatedAt",
  "enteredAt",
  "computedAt",
  "positionsComputedAt",
  "subjectSignedOffAt",
]);

export function revivePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    out[k] = DATE_KEYS.has(k) && typeof v === "string" ? new Date(v) : v;
  }
  return out;
}

export async function analyseRestore(db: TenantDb, snapshotId: string): Promise<RestoreAnalysis | null> {
  const snap = await db.academicSnapshot.findUnique({ where: { id: snapshotId } });
  if (!snap) return null;
  const previous = snap.previousState as Record<string, unknown>;
  const next = snap.newState as Record<string, unknown>;
  const scope = snap.scope as Record<string, unknown>;
  const conflicts: AcademicRestorePreview["conflicts"] = [];
  const willRestore = { scores: 0, summaries: 0, schemeBindings: 0 };
  const willSkip = { scoresWithNewerEntries: 0 };

  if (snap.status !== "AVAILABLE") {
    conflicts.push({ code: "SNAPSHOT_NOT_AVAILABLE", message: snap.status === "RESTORED" ? "This snapshot has already been restored." : "This snapshot is no longer available." });
  } else if (snap.expiresAt.getTime() <= Date.now()) {
    conflicts.push({ code: "SNAPSHOT_EXPIRED", message: "This snapshot passed its retention period and can no longer be restored." });
  }

  if (previous.kind === "LABELS") {
    const labels = (next.labels as Array<{ id: string; label: string; orderIndex: number }>) ?? [];
    const current = await db.gradingComponent.findMany({ where: { id: { in: labels.map((l) => l.id) } }, select: { id: true, label: true, orderIndex: true } });
    const same = labels.every((l) => current.find((c) => c.id === l.id && c.label === l.label && c.orderIndex === l.orderIndex));
    if (!same) conflicts.push({ code: "SCHEME_CHANGED_SINCE", message: "The column names were changed again after this change. Restoring would overwrite that newer edit." });
    willRestore.schemeBindings = labels.length;
  } else {
    const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true } });
    if (previous.defaultRevisionId !== next.defaultRevisionId && scheme.currentRevisionId !== next.defaultRevisionId) {
      conflicts.push({ code: "SCHEME_CHANGED_SINCE", message: "The school's grading scheme was changed again after this change. Restore the newer change first, or keep both." });
    }
    const newPins = (next.newPins as Record<string, string | null>) ?? {};
    const termIds = Object.keys(newPins);
    const terms = termIds.length ? await db.term.findMany({ where: { id: { in: termIds } }, select: { id: true, gradingRevisionId: true } }) : [];
    const moved = terms.filter((t) => t.gradingRevisionId !== newPins[t.id]);
    if (moved.length > 0) conflicts.push({ code: "TERM_SCHEME_CHANGED_SINCE", message: `${moved.length} term(s) were moved to a different grading scheme after this change.`, count: moved.length });
    willRestore.schemeBindings = termIds.length + (previous.defaultRevisionId !== next.defaultRevisionId ? 1 : 0);

    const applied = (next.appliedTermIds as string[]) ?? [];
    if (applied.length > 0) {
      const agg = await db.assessmentScore.aggregate({ where: { termId: { in: applied } }, _count: { _all: true }, _max: { updatedAt: true } });
      const now = hashOf([agg._count._all, agg._max.updatedAt?.toISOString() ?? null]);
      if (now !== next.scoresFingerprint) {
        willSkip.scoresWithNewerEntries = agg._count._all;
        conflicts.push({ code: "SCORES_CHANGED_SINCE", message: "Scores were entered or corrected under the new scheme after this change. Restoring would overwrite them.", count: agg._count._all });
      }
      const approved = await db.reportCard.count({ where: { termId: { in: applied }, status: { in: ["PRINCIPAL_APPROVED", "RELEASED"] } } });
      if (approved > 0) conflicts.push({ code: "RESULTS_APPROVED_IN_SCOPE", message: "Report cards in these terms were approved or released after this change. Reopen them first.", count: approved });
      willRestore.scores = await db.academicSnapshotRow.count({ where: { snapshotId, tableName: "assessment_scores" } });
      willRestore.summaries = await db.academicSnapshotRow.count({ where: { snapshotId, tableName: "assessments" } });
    }
  }

  const fingerprint = hashOf({ snapshotId, status: snap.status, conflicts: conflicts.map((c) => c.code), willRestore, newState: next });
  return {
    snapshot: { id: snap.id, operationId: snap.operationId, status: snap.status, expiresAt: snap.expiresAt, previousState: previous, newState: next, scope, rowCount: snap.rowCount },
    conflicts,
    willRestore,
    willSkip,
    dangerous: willRestore.scores + willRestore.summaries > 0,
    fingerprint,
  };
}

const CHUNK = 2000;

export async function applyRestore(db: TenantDb, schoolId: string, analysis: RestoreAnalysis, actorId: string): Promise<{ scoresRestored: number; summariesRestored: number; papersRestored: number }> {
  const { snapshot } = analysis;
  const previous = snapshot.previousState;
  const next = snapshot.newState;
  let scoresRestored = 0;
  let summariesRestored = 0;
  let papersRestored = 0;

  if (previous.kind === "LABELS") {
    for (const l of (previous.labels as Array<{ id: string; label: string; orderIndex: number }>) ?? []) {
      await db.gradingComponent.update({ where: { id: l.id }, data: { label: l.label, orderIndex: l.orderIndex } });
    }
    await db.gradingSchemeRevision.update({ where: { id: previous.revisionId as string }, data: { summary: previous.summary as string } });
  } else {
    const applied = (next.appliedTermIds as string[]) ?? [];
    if (applied.length > 0) {
      await db.assessmentScore.deleteMany({ where: { termId: { in: applied } } });
      await db.assessment.deleteMany({ where: { termId: { in: applied } } });
      const rows = await db.academicSnapshotRow.findMany({ where: { snapshotId: snapshot.id }, select: { tableName: true, payload: true } });
      const scores = rows.filter((r) => r.tableName === "assessment_scores").map((r) => revivePayload(r.payload as Record<string, unknown>));
      const summaries = rows.filter((r) => r.tableName === "assessments").map((r) => revivePayload(r.payload as Record<string, unknown>));
      for (let i = 0; i < scores.length; i += CHUNK) {
        await db.assessmentScore.createMany({ data: scores.slice(i, i + CHUNK) as Prisma.AssessmentScoreCreateManyInput[] });
      }
      for (let i = 0; i < summaries.length; i += CHUNK) {
        await db.assessment.createMany({ data: summaries.slice(i, i + CHUNK) as Prisma.AssessmentCreateManyInput[] });
      }
      scoresRestored = scores.length;
      summariesRestored = summaries.length;
    }
    for (const [termId, pin] of Object.entries((previous.termPins as Record<string, string | null>) ?? {})) {
      await db.term.update({ where: { id: termId }, data: { gradingRevisionId: pin } });
    }
    if (previous.defaultRevisionId !== next.defaultRevisionId) {
      await db.gradingScheme.updateMany({ data: { currentRevisionId: previous.defaultRevisionId as string } });
    }
    // Put exam papers back, but only those still where the change left them.
    const relinked = (next.relinked as Array<{ paperId: string; componentId: string }>) ?? [];
    const original = new Map(((previous.paperLinks as Array<{ paperId: string; componentId: string }>) ?? []).map((p) => [p.paperId, p.componentId]));
    for (const r of relinked) {
      const back = original.get(r.paperId);
      if (!back) continue;
      const res = await db.examPaper.updateMany({ where: { id: r.paperId, componentId: r.componentId }, data: { componentId: back } });
      papersRestored += res.count;
    }
    // Papers the change unlinked (to = null) are restored too.
    const unlinked = [...original.keys()].filter((id) => !relinked.some((r) => r.paperId === id));
    for (const id of unlinked) {
      const res = await db.examPaper.updateMany({ where: { id, componentId: null }, data: { componentId: original.get(id)! } });
      papersRestored += res.count;
    }
  }
  await db.academicSnapshot.update({
    where: { id: snapshot.id },
    data: { status: "RESTORED", restoredAt: new Date(), restoredBy: actorId, restoreResult: { scoresRestored, summariesRestored, papersRestored } },
  });
  await db.academicChangeOperation.updateMany({ where: { id: snapshot.operationId, schoolId }, data: { status: "RESTORED" } });
  return { scoresRestored, summariesRestored, papersRestored };
}
