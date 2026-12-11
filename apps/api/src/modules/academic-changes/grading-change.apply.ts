import { Prisma } from "@school-kit/db";
import { resolveLetterGrade, sumComponentScores } from "@school-kit/types";

import type { TenantDb } from "../grading/grading-resolution";
import { createBoundaryResolver } from "../grading/boundary-resolution";
import { cellDigest, deleteRows, levelIndex, rowsInCells } from "./cell-scope";
import type { AggregationService } from "../assessment/aggregation.service";
import { newId, type GradingAnalysis } from "./grading-change.analysis";
import { digestKey, findIncompatiblePapers, findIncompatibleTerms, restampDraftCards, termDigest } from "./config-digest";
import type { GradingChangeProposal } from "@school-kit/types";

// The execution half of a grading-scheme change. Runs INSIDE the execute
// transaction, under the school's exclusive academic-configuration lock, after
// the analysis has been re-run and its fingerprint matched. If anything throws,
// the whole transaction rolls back: no partly migrated scores, no half-moved
// default, no orphaned snapshot.

const SNAPSHOT_CHUNK = 1000;
const BULK_CHUNK = 5000;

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
  // One statement per chunk (unnest) rather than one row per bind: the payload is
  // exactly what Prisma's JSON serialisation of the row produced before.
  for (let i = 0; i < rows.length; i += SNAPSHOT_CHUNK) {
    const part = rows.slice(i, i + SNAPSHOT_CHUNK);
    await db.$executeRaw`
      INSERT INTO academic_snapshot_rows (id, school_id, snapshot_id, table_name, row_id, payload)
      SELECT gen_random_uuid()::text, ${schoolId}, ${snapshotId}, ${tableName}, x.rid, x.payload::jsonb
      FROM unnest(${part.map((r) => r.id)}::text[], ${part.map((r) => JSON.stringify(r))}::text[]) AS x(rid, payload)`;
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
  const papers = a.rebindPaperIds.length
    ? await db.examPaper.findMany({
        where: { id: { in: a.rebindPaperIds }, componentId: { not: null } },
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
    // Exactly the cells that move to the new scheme: a cell still won by an override keeps its marks.
    const cellRows = await rowsInCells(db, a.applyCells);
    const scoreRows = cellRows.scores;
    const summaryRows = cellRows.summaries;
    await db.academicSnapshot.create({
      data: {
        id: snapshotId,
        schoolId,
        operationId,
        description: `${a.strategy === "MIGRATE" ? "Migrated" : "Archived and reset"} scores: ${a.baseSummary} → ${a.newSummary}`,
        createdBy: actorId,
        scope: { termIds: a.applyTermIds, cells: a.applyCells } as unknown as Prisma.InputJsonValue,
        previousState: { kind: "SCHEME", defaultRevisionId: a.baseRevisionId, termPins: previousPins, paperLinks: relink.map((r) => ({ paperId: r.id, componentId: r.from })) },
        newState: { kind: "SCHEME", defaultRevisionId: proposal.target.type === "SCHOOL_DEFAULT" ? revisionId : a.baseRevisionId, revisionId, appliedTermIds: a.applyTermIds, cells: a.applyCells } as unknown as Prisma.InputJsonValue,
        rowCount: scoreRows.length + summaryRows.length,
        status: "AVAILABLE",
        expiresAt: args.retentionDays ? new Date(now.getTime() + args.retentionDays * 86_400_000) : null,
      },
    });
    await insertSnapshotRows(db, schoolId, snapshotId, "assessment_scores", scoreRows as never);
    await insertSnapshotRows(db, schoolId, snapshotId, "assessments", summaryRows as never);
    result.archivedScores = scoreRows.length;
    result.archivedSummaries = summaryRows.length;

    await deleteRows(db, { scores: scoreRows, summaries: [] });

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
      for (let i = 0; i < toInsert.length; i += BULK_CHUNK) {
        const part = toInsert.slice(i, i + BULK_CHUNK);
        await db.$executeRaw`
          INSERT INTO assessment_scores (id, school_id, student_id, subject_id, term_id, component_id, score, entered_by, entered_at, updated_at)
          SELECT x.id, ${schoolId}, x.student_id, x.subject_id, x.term_id, x.component_id, x.score, ${actorId}, ${now}, ${now}
          FROM unnest(${part.map((r) => r.id)}::text[], ${part.map((r) => r.studentId)}::text[], ${part.map((r) => r.subjectId)}::text[],
                      ${part.map((r) => r.termId)}::text[], ${part.map((r) => r.componentId)}::text[], ${part.map((r) => r.score)}::int[])
               AS x(id, student_id, subject_id, term_id, component_id, score)`;
      }
      result.insertedScores = toInsert.length;

      // Recompute the summaries from the new rows; keep the teacher's subject comment.
      // Letters come from the boundaries each cell resolves to (overrides included).
      const boundaryResolver = createBoundaryResolver(db);
      const levels = await levelIndex(db, a.applyTermIds);
      const cells = new Map<string, number[]>();
      for (const r of toInsert) {
        const key = `${r.studentId}|${r.subjectId}|${r.termId}`;
        const list = cells.get(key) ?? [];
        list.push(r.score);
        cells.set(key, list);
      }
      const updates: Array<{ id: string; total: number; letter: string | null; remark: string | null }> = [];
      const orphans: string[] = [];
      for (const s of summaryRows) {
        const scores = cells.get(`${s.studentId}|${s.subjectId}|${s.termId}`);
        if (!scores) {
          orphans.push(s.id);
          continue;
        }
        const total = sumComponentScores(scores);
        const boundaries = (await boundaryResolver.forCell({ termId: s.termId, subjectId: s.subjectId, classLevelId: levels.get(`${s.studentId}|${s.termId}`) ?? null })).rows;
        const letter = resolveLetterGrade(total, boundaries);
        updates.push({ id: s.id, total, letter, remark: letter ? boundaries.find((b) => b.letter === letter)?.remark ?? null : null });
      }
      for (let i = 0; i < orphans.length; i += BULK_CHUNK) {
        await db.assessment.deleteMany({ where: { id: { in: orphans.slice(i, i + BULK_CHUNK) } } });
      }
      for (let i = 0; i < updates.length; i += BULK_CHUNK) {
        const part = updates.slice(i, i + BULK_CHUNK);
        // Summaries are recomputed from the new rows; the teacher's subject comment is kept.
        await db.$executeRaw`
          UPDATE assessments a SET total_score = v.total, letter_grade = v.letter, remark = v.remark,
            subject_position = NULL, class_position = NULL, positions_computed_at = NULL,
            subject_signed_off_at = NULL, subject_signed_off_by = NULL, computed_at = ${now}, updated_at = ${now}
          FROM unnest(${part.map((u) => u.id)}::text[], ${part.map((u) => u.total)}::int[], ${part.map((u) => u.letter)}::text[], ${part.map((u) => u.remark)}::text[])
               AS v(id, total, letter, remark)
          WHERE a.id = v.id`;
      }
      result.migratedCells = updates.length;
    } else {
      // ARCHIVE_AND_RESET: the derived summaries go with the scores.
      await deleteRows(db, { scores: [], summaries: summaryRows });
    }

    // Report cards in these terms were built from totals that no longer stand.
    const demoted = await db.reportCard.updateMany({
      where: {
        termId: { in: a.applyTermIds },
        studentId: { in: [...new Set([...scoreRows, ...summaryRows].map((r) => r.studentId))] },
        status: { in: ["SUBJECT_REVIEWED", "FORM_REVIEWED"] },
      },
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
    // Only the arms whose marks moved need their positions recomputed.
    const arms = await db.assessment.findMany({
      where: { termId: { in: a.applyTermIds }, studentId: { in: [...new Set(a.migration?.planned.map((p) => p.studentId) ?? [])] } },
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
  if (a.applyTermIds.length > 0) {
    extra.digest = digestKey(await termDigest(db, a.applyTermIds));
    extra.cellDigest = await cellDigest(db, a.applyCells);
  }
  await db.academicSnapshot.update({ where: { id: snapshotId }, data: { newState: { ...(snap.newState as object), ...extra } as Prisma.InputJsonValue } });
  // The rule every change must leave true, proved before the transaction commits.
  const badTerms = await findIncompatibleTerms(db);
  const badPapers = await findIncompatiblePapers(db);
  if (badTerms.length > 0 || badPapers.length > 0) {
    throw new Error(`change would leave ${badTerms.length} term(s) and ${badPapers.length} exam paper(s) on an incompatible grading scheme`);
  }
  return result;
}
