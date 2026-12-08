import { Prisma } from "@school-kit/db";
import { resolveLetterGrade, sumComponentScores } from "@school-kit/types";

import { type TenantDb } from "../grading/grading-resolution";
import type { AggregationService } from "../assessment/aggregation.service";
import { newId, type GradingAnalysis } from "./grading-change.analysis";
import { hashOf } from "./grading-change.rules";
import type { GradingChangeProposal } from "@school-kit/types";

// The execution half of a grading-scheme change. Runs INSIDE the execute
// transaction, under the school's exclusive academic-configuration lock, after
// the analysis has been re-run and its fingerprint matched. If anything throws,
// the whole transaction rolls back: no partly migrated scores, no half-moved
// default, no orphaned snapshot.

const CHUNK = 2000;

export interface ApplyResult {
  snapshotId: string;
  newRevisionId: string | null;
  newVersion: number | null;
  strategy: string;
  labelOnly: boolean;
  archivedScores: number;
  archivedSummaries: number;
  migratedCells: number;
  insertedScores: number;
  termsPinnedToPrevious: number;
  termsBoundToNew: number;
  examPapersRelinked: number;
  examPapersUnlinked: number;
  reportCardsReturnedToDraft: number;
}

async function insertSnapshotRows(
  db: TenantDb,
  schoolId: string,
  snapshotId: string,
  tableName: "assessment_scores" | "assessments",
  rows: Array<{ id: string } & Record<string, unknown>>,
): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) {
    await db.academicSnapshotRow.createMany({
      data: rows.slice(i, i + CHUNK).map((r) => ({
        schoolId,
        snapshotId,
        tableName,
        rowId: r.id,
        payload: JSON.parse(JSON.stringify(r)) as Prisma.InputJsonValue,
      })),
    });
  }
}

export async function applyGradingChange(
  db: TenantDb,
  args: {
    schoolId: string;
    actorId: string;
    operationId: string;
    proposal: GradingChangeProposal;
    analysis: GradingAnalysis;
    aggregation: AggregationService;
    retentionDays: number;
  },
): Promise<ApplyResult> {
  const { schoolId, actorId, operationId, proposal, analysis: a, aggregation } = args;
  const now = new Date();
  const snapshotId = newId();
  const result: ApplyResult = {
    snapshotId,
    newRevisionId: null,
    newVersion: null,
    strategy: a.strategy,
    labelOnly: a.labelOnly,
    archivedScores: 0,
    archivedSummaries: 0,
    migratedCells: 0,
    insertedScores: 0,
    termsPinnedToPrevious: 0,
    termsBoundToNew: 0,
    examPapersRelinked: 0,
    examPapersUnlinked: 0,
    reportCardsReturnedToDraft: 0,
  };

  const baseComponents = await db.gradingComponent.findMany({
    where: { revisionId: a.baseRevisionId },
    select: { id: true, label: true, orderIndex: true },
  });

  // ---- label-only change: display fields, in place --------------------------------
  if (a.labelOnly) {
    const previousLabels = baseComponents.map((c) => ({ id: c.id, label: c.label, orderIndex: c.orderIndex }));
    for (const d of a.drafts) {
      await db.gradingComponent.update({
        where: { id: d.continuesComponentId! },
        data: { label: d.label, orderIndex: d.orderIndex },
      });
    }
    await db.gradingSchemeRevision.update({ where: { id: a.baseRevisionId }, data: { summary: a.newSummary } });
    await db.academicSnapshot.create({
      data: {
        id: snapshotId,
        schoolId,
        operationId,
        description: `Renamed grading columns: ${a.baseSummary} → ${a.newSummary}`,
        createdBy: actorId,
        scope: { termIds: [] },
        previousState: { kind: "LABELS", revisionId: a.baseRevisionId, labels: previousLabels, summary: a.baseSummary },
        newState: { kind: "LABELS", revisionId: a.baseRevisionId, labels: a.drafts.map((d) => ({ id: d.continuesComponentId, label: d.label, orderIndex: d.orderIndex })), summary: a.newSummary },
        rowCount: 0,
        status: "AVAILABLE",
        expiresAt: new Date(now.getTime() + args.retentionDays * 86_400_000),
      },
    });
    return result;
  }

  // ---- new revision ------------------------------------------------------------------
  const latest = await db.gradingSchemeRevision.aggregate({ where: { schemeId: a.schemeId }, _max: { version: true } });
  const version = (latest._max.version ?? 0) + 1;
  const revisionId = newId();
  result.newRevisionId = revisionId;
  result.newVersion = version;
  await db.gradingSchemeRevision.create({
    data: { id: revisionId, schoolId, schemeId: a.schemeId, version, summary: a.newSummary, createdBy: actorId, reason: proposal.note ?? null, operationId },
  });
  const newIds = a.drafts.map(() => newId());
  await db.gradingComponent.createMany({
    data: a.drafts.map((d, i) => ({
      id: newIds[i]!,
      schoolId,
      schemeId: a.schemeId,
      revisionId,
      key: d.key,
      label: d.label,
      weight: d.weight,
      orderIndex: d.orderIndex,
      sourceComponentId: d.continuesComponentId,
    })),
  });

  // ---- previous state, for recovery -----------------------------------------------------
  const touchedTermIds = [...new Set([...a.applyTermIds, ...a.pinToPrevious.keys(), ...a.bindToNew])];
  const previousPins: Record<string, string | null> = {};
  for (const id of touchedTermIds) previousPins[id] = a.terms.find((t) => t.id === id)!.pin;

  // exam-paper links that will move
  const papers = a.rebindPaperTermIds.length
    ? await db.examPaper.findMany({
        where: { termId: { in: a.rebindPaperTermIds }, componentId: { not: null } },
        select: { id: true, componentId: true },
      })
    : [];
  const lineage = new Map<string, string>();
  a.drafts.forEach((d, i) => {
    if (d.continuesComponentId) lineage.set(d.continuesComponentId, newIds[i]!);
  });
  if (a.strategy === "MIGRATE") {
    for (const m of proposal.existingScores.mappings) {
      if (m.method !== "ARCHIVE_ONLY" && m.toComponentIndex !== undefined) lineage.set(m.fromComponentId, newIds[m.toComponentIndex]!);
    }
  }
  const newIdSet = new Set(newIds);
  const relink = papers
    .filter((p) => !newIdSet.has(p.componentId!))
    .map((p) => ({ id: p.id, from: p.componentId!, to: lineage.get(p.componentId!) ?? null }));

  // ---- archive + rewrite the scores of the chosen terms ---------------------------------------
  if (a.applyTermIds.length > 0) {
    const scoreRows = await db.assessmentScore.findMany({ where: { termId: { in: a.applyTermIds } } });
    const summaryRows = await db.assessment.findMany({ where: { termId: { in: a.applyTermIds } } });
    await db.academicSnapshot.create({
      data: {
        id: snapshotId,
        schoolId,
        operationId,
        description: `${a.strategy === "MIGRATE" ? "Migrated" : "Archived and reset"} scores: ${a.baseSummary} → ${a.newSummary}`,
        createdBy: actorId,
        scope: { termIds: a.applyTermIds },
        previousState: { kind: "SCHEME", defaultRevisionId: a.baseRevisionId, termPins: previousPins, paperLinks: relink.map((r) => ({ paperId: r.id, componentId: r.from })) },
        newState: { kind: "SCHEME", defaultRevisionId: proposal.target.type === "SCHOOL_DEFAULT" ? revisionId : a.baseRevisionId, revisionId, appliedTermIds: a.applyTermIds },
        rowCount: scoreRows.length + summaryRows.length,
        status: "AVAILABLE",
        expiresAt: new Date(now.getTime() + args.retentionDays * 86_400_000),
      },
    });
    await insertSnapshotRows(db, schoolId, snapshotId, "assessment_scores", scoreRows as never);
    await insertSnapshotRows(db, schoolId, snapshotId, "assessments", summaryRows as never);
    result.archivedScores = scoreRows.length;
    result.archivedSummaries = summaryRows.length;

    await db.assessmentScore.deleteMany({ where: { termId: { in: a.applyTermIds } } });

    if (a.strategy === "MIGRATE" && a.migration) {
      const toInsert = a.migration.planned.map((p) => ({
        id: newId(),
        schoolId,
        studentId: p.studentId,
        subjectId: p.subjectId,
        termId: p.termId,
        componentId: newIds[p.targetIndex]!,
        score: p.score,
        enteredBy: actorId,
        enteredAt: now,
      }));
      for (let i = 0; i < toInsert.length; i += CHUNK) {
        await db.assessmentScore.createMany({ data: toInsert.slice(i, i + CHUNK) });
      }
      result.insertedScores = toInsert.length;

      // Recompute the summaries from the new rows; keep the teacher's subject comment.
      const boundaries = await db.gradeBoundary.findMany({ select: { letter: true, minScore: true, maxScore: true, remark: true } });
      const cells = new Map<string, number[]>();
      for (const r of toInsert) {
        const key = `${r.studentId}|${r.subjectId}|${r.termId}`;
        const list = cells.get(key) ?? [];
        list.push(r.score);
        cells.set(key, list);
      }
      for (const s of summaryRows) {
        const scores = cells.get(`${s.studentId}|${s.subjectId}|${s.termId}`);
        if (!scores) {
          await db.assessment.delete({ where: { id: s.id } });
          continue;
        }
        const total = sumComponentScores(scores);
        const letter = resolveLetterGrade(total, boundaries);
        await db.assessment.update({
          where: { id: s.id },
          data: {
            totalScore: total,
            letterGrade: letter,
            remark: letter ? boundaries.find((b) => b.letter === letter)?.remark ?? null : null,
            subjectPosition: null,
            classPosition: null,
            positionsComputedAt: null,
            subjectSignedOffAt: null,
            subjectSignedOffBy: null,
            computedAt: now,
          },
        });
        result.migratedCells += 1;
      }
    } else {
      // ARCHIVE_AND_RESET: the derived summaries go with the scores.
      await db.assessment.deleteMany({ where: { termId: { in: a.applyTermIds } } });
    }

    // Report cards in these terms were built from totals that no longer stand.
    const demoted = await db.reportCard.updateMany({
      where: { termId: { in: a.applyTermIds }, status: { in: ["SUBJECT_REVIEWED", "FORM_REVIEWED"] } },
      data: { status: "DRAFT", formReviewedAt: null, formReviewedBy: null },
    });
    result.reportCardsReturnedToDraft = demoted.count;
  } else {
    await db.academicSnapshot.create({
      data: {
        id: snapshotId,
        schoolId,
        operationId,
        description: `Changed grading scheme: ${a.baseSummary} → ${a.newSummary}`,
        createdBy: actorId,
        scope: { termIds: touchedTermIds },
        previousState: { kind: "SCHEME", defaultRevisionId: a.baseRevisionId, termPins: previousPins, paperLinks: relink.map((r) => ({ paperId: r.id, componentId: r.from })) },
        newState: { kind: "SCHEME", defaultRevisionId: proposal.target.type === "SCHOOL_DEFAULT" ? revisionId : a.baseRevisionId, revisionId, appliedTermIds: [] },
        rowCount: 0,
        status: "AVAILABLE",
        expiresAt: new Date(now.getTime() + args.retentionDays * 86_400_000),
      },
    });
  }

  // ---- bindings ----------------------------------------------------------------------------------
  if (proposal.target.type === "SCHOOL_DEFAULT") {
    for (const [termId, revision] of a.pinToPrevious) {
      await db.term.update({ where: { id: termId }, data: { gradingRevisionId: revision } });
      result.termsPinnedToPrevious += 1;
    }
    await db.gradingScheme.update({ where: { id: a.schemeId }, data: { currentRevisionId: revisionId } });
  } else {
    for (const termId of a.bindToNew) {
      await db.term.update({ where: { id: termId }, data: { gradingRevisionId: revisionId } });
      result.termsBoundToNew += 1;
    }
  }

  // ---- exam-paper links -----------------------------------------------------------------------------
  const byTarget = new Map<string | null, string[]>();
  for (const r of relink) {
    const list = byTarget.get(r.to) ?? [];
    list.push(r.id);
    byTarget.set(r.to, list);
  }
  for (const [to, ids] of byTarget) {
    await db.examPaper.updateMany({ where: { id: { in: ids } }, data: { componentId: to } });
    if (to) result.examPapersRelinked += ids.length;
    else result.examPapersUnlinked += ids.length;
  }

  // ---- positions ----------------------------------------------------------------------------------------
  if (a.applyTermIds.length > 0 && a.strategy === "MIGRATE") {
    const arms = await db.assessment.findMany({
      where: { termId: { in: a.applyTermIds } },
      select: { termId: true, classArmId: true },
      distinct: ["termId", "classArmId"],
    });
    for (const arm of arms) await aggregation.aggregateArmInTx(db, arm.termId, arm.classArmId);
  } else if (a.applyTermIds.length > 0) {
    // nothing left to rank
  }

  // The state the change leaves behind, so a restore can tell whether anything
  // moved afterwards.
  const newPins: Record<string, string | null> = {};
  for (const id of touchedTermIds) {
    const term = await db.term.findUniqueOrThrow({ where: { id }, select: { gradingRevisionId: true } });
    newPins[id] = term.gradingRevisionId;
  }
  const snap = await db.academicSnapshot.findUniqueOrThrow({ where: { id: snapshotId }, select: { newState: true } });
  const extra: Record<string, unknown> = {
    newPins,
    relinked: relink.filter((r) => r.to).map((r) => ({ paperId: r.id, componentId: r.to })),
  };
  if (a.applyTermIds.length > 0) {
    const agg = await db.assessmentScore.aggregate({ where: { termId: { in: a.applyTermIds } }, _count: { _all: true }, _max: { updatedAt: true } });
    extra.scoresFingerprint = hashOf([agg._count._all, agg._max.updatedAt?.toISOString() ?? null]);
  }
  await db.academicSnapshot.update({ where: { id: snapshotId }, data: { newState: { ...(snap.newState as object), ...extra } as Prisma.InputJsonValue } });
  return result;
}
