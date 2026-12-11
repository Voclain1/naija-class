import { Prisma } from "@school-kit/db";
import { resolveLetterGrade, sumComponentScores } from "@school-kit/types";

import { termBoundaries, type TenantDb } from "../grading/grading-resolution";
import type { AggregationService } from "../assessment/aggregation.service";
import { newId, type GradingAnalysis } from "./grading-change.analysis";
import { digestKey, findIncompatiblePapers, findIncompatibleTerms, restampDraftCards, termDigest } from "./config-digest";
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

export async function insertSnapshotRows(
  db: TenantDb,
  schoolId: string,
  snapshotId: string,
  tableName: "assessment_scores" | "assessments" | "report_cards" | "terms",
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
    /** Informational only; nothing purges or refuses on it. 0/undefined = keep indefinitely. */
    retentionDays?: number;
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
        expiresAt: args.retentionDays ? new Date(now.getTime() + args.retentionDays * 86_400_000) : null,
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
      const boundaryByTerm = new Map<string, Awaited<ReturnType<typeof termBoundaries>>>();
      for (const termId of a.applyTermIds) boundaryByTerm.set(termId, await termBoundaries(db, termId));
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
        const boundaries = boundaryByTerm.get(s.termId) ?? [];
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
        expiresAt: args.retentionDays ? new Date(now.getTime() + args.retentionDays * 86_400_000) : null,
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
  await restampDraftCards(db, a.applyTermIds);
  const snap = await db.academicSnapshot.findUniqueOrThrow({ where: { id: snapshotId }, select: { newState: true } });
  const extra: Record<string, unknown> = {
    newPins,
    relinked: relink.filter((r) => r.to).map((r) => ({ paperId: r.id, componentId: r.to })),
  };
  if (a.applyTermIds.length > 0) extra.digest = digestKey(await termDigest(db, a.applyTermIds));
  await db.academicSnapshot.update({ where: { id: snapshotId }, data: { newState: { ...(snap.newState as object), ...extra } as Prisma.InputJsonValue } });
  // The rule every change must leave true, proved before the transaction commits.
  const badTerms = await findIncompatibleTerms(db);
  const badPapers = await findIncompatiblePapers(db);
  if (badTerms.length > 0 || badPapers.length > 0) {
    throw new Error(`change would leave ${badTerms.length} term(s) and ${badPapers.length} exam paper(s) on an incompatible grading scheme`);
  }
  return result;
}
