import { Prisma } from "@school-kit/db";
import type { AcademicRestorePreview } from "@school-kit/types";

import { loadResolutionContext, resolveCellIn, type OverrideRow, type ResolutionContext, type TenantDb } from "../grading/grading-resolution";
import { cellDigest, cellKey, deleteRows, markedCells, rowsInCells, type Cell } from "./cell-scope";
import { findIncompatiblePapers, findIncompatibleTerms, restampDraftCards } from "./config-digest";
import { hashOf } from "./grading-change.rules";
import { newId } from "./grading-change.analysis";
import { revivePayload, snapshotStudents, type RestoreAnalysis } from "./snapshot-restore";

// Undoing a grading-override change (set, replace or remove, with any strategy).
//
// What the change did, and what the restore undoes:
//   - ended the override that stood at the scope    -> re-created as a new version
//     (ended overrides are history and never reactivated; the trigger enforces it)
//   - created the new override and any preservation overrides -> ended
//   - MIGRATE / ARCHIVE_AND_RESET: replaced the marks of exact cells -> the
//     snapshot's rows are put back in exactly those cells, nothing else
//   - moved exam-paper links -> put back
//
// It refuses, with the reason, when anything it would overwrite moved since: an
// override it created was changed, the scope was taken by another override,
// marks in the cells changed, results were approved or released, a paper was
// relinked, or marks entered since would end up in columns their cell would no
// longer use. All-or-nothing, in one transaction, finishing with the integrity rule.

type Scope = { academicYearId: string | null; termId: string | null; classLevelId: string | null; subjectId: string | null };

interface OverrideState {
  previous: { endedOverrideIds: string[]; paperLinks: Array<{ paperId: string; componentId: string | null }> };
  next: { strategy: string; createdOverrideIds: string[]; cells: Cell[]; digest: string | null; paperLinksAfter: Array<{ paperId: string; componentId: string | null }> };
}

function stateOf(view: RestoreAnalysis["snapshot"]): OverrideState {
  const p = view.previousState as Record<string, unknown>;
  const n = view.newState as Record<string, unknown>;
  return {
    previous: { endedOverrideIds: (p.endedOverrideIds as string[]) ?? [], paperLinks: (p.paperLinks as OverrideState["previous"]["paperLinks"]) ?? [] },
    next: {
      strategy: (n.strategy as string) ?? "NONE",
      createdOverrideIds: (n.createdOverrideIds as string[]) ?? [],
      cells: (n.cells as Cell[]) ?? [],
      digest: (n.digest as string | null) ?? null,
      paperLinksAfter: (n.paperLinksAfter as OverrideState["next"]["paperLinksAfter"]) ?? [],
    },
  };
}

const touchesMarks = (strategy: string) => strategy === "MIGRATE" || strategy === "ARCHIVE_AND_RESET";

export async function analyseOverrideRestore(db: TenantDb, view: RestoreAnalysis["snapshot"]): Promise<RestoreAnalysis> {
  const { previous, next } = stateOf(view);
  const conflicts: AcademicRestorePreview["conflicts"] = [];
  const willRestore = { scores: 0, summaries: 0, schemeBindings: 0, examPapersRelinked: 0 };
  const willPreserve = { termsKeptOnNewScheme: 0, examPapersLeftAsTheyAre: 0 };
  const willSkip = { scoresWithNewerEntries: 0 };

  if (view.status !== "AVAILABLE") {
    conflicts.push({ code: "SNAPSHOT_NOT_AVAILABLE", message: view.status === "RESTORED" ? "This snapshot has already been restored." : "This snapshot is no longer available." });
  }

  // ---- the overrides: the ones created must still stand, the ended ones' scopes must be free ----
  const created = next.createdOverrideIds.length
    ? await db.gradingOverride.findMany({ where: { id: { in: next.createdOverrideIds } }, select: { id: true, active: true } })
    : [];
  const changed = next.createdOverrideIds.length - created.filter((o) => o.active).length;
  if (changed > 0) {
    conflicts.push({ code: "OVERRIDE_CHANGED_SINCE", message: `${changed} override(s) this change created were replaced or removed afterwards. Restore those later changes first.`, count: changed });
  }
  const ended = previous.endedOverrideIds.length
    ? await db.gradingOverride.findMany({ where: { id: { in: previous.endedOverrideIds } }, select: { id: true, academicYearId: true, termId: true, classLevelId: true, subjectId: true, revisionId: true } })
    : [];
  const createdIds = new Set(next.createdOverrideIds);
  for (const e of ended) {
    const scope: Scope = { academicYearId: e.academicYearId, termId: e.termId, classLevelId: e.classLevelId, subjectId: e.subjectId };
    const holder = await db.gradingOverride.findFirst({ where: { ...scope, active: true }, select: { id: true } });
    if (holder && !createdIds.has(holder.id)) {
      conflicts.push({ code: "OVERRIDE_SCOPE_TAKEN", message: "Another override was set at the same scope after this change. Remove or restore it first." });
    }
  }

  // ---- marks in the exact cells the change rewrote ------------------------------------
  const marks = touchesMarks(next.strategy) && next.cells.length > 0;
  if (next.cells.length > 0 && next.digest && (await cellDigest(db, next.cells)) !== next.digest) {
    const now = await rowsInCells(db, next.cells);
    willSkip.scoresWithNewerEntries = now.scores.length;
    conflicts.push({
      code: "SCORES_CHANGED_SINCE",
      message: "Marks, gradebook entries or report cards in these classes and subjects changed after this change. Restoring would overwrite that work.",
      count: now.scores.length,
    });
  }
  if (marks) {
    const students = await snapshotStudents(db, view.id);
    const termIds = [...new Set(next.cells.map((c) => c.termId))];
    const approved = students.length
      ? await db.reportCard.count({ where: { termId: { in: termIds }, studentId: { in: students }, status: { in: ["PRINCIPAL_APPROVED", "RELEASED"] } } })
      : 0;
    if (approved > 0) conflicts.push({ code: "RESULTS_APPROVED_IN_SCOPE", message: "Report cards of these students were approved or released after this change. Reopen them first.", count: approved });
    willRestore.scores = await db.academicSnapshotRow.count({ where: { snapshotId: view.id, tableName: "assessment_scores" } });
    willRestore.summaries = await db.academicSnapshotRow.count({ where: { snapshotId: view.id, tableName: "assessments" } });
  }

  // ---- exam papers --------------------------------------------------------------------------
  const after = new Map(next.paperLinksAfter.map((x) => [x.paperId, x.componentId]));
  const paperNow = after.size ? await db.examPaper.findMany({ where: { id: { in: [...after.keys()] } }, select: { id: true, componentId: true } }) : [];
  const movedPapers = paperNow.filter((p) => p.componentId !== after.get(p.id)).length;
  if (movedPapers > 0) conflicts.push({ code: "EXAM_PAPERS_CHANGED_SINCE", message: `${movedPapers} exam paper(s) were relinked after this change.`, count: movedPapers });
  willRestore.examPapersRelinked = previous.paperLinks.length;
  willRestore.schemeBindings = ended.length + next.createdOverrideIds.length;

  // ---- simulate: after the restore, every mark sits in a column its cell resolves to -------
  if (conflicts.length === 0) {
    const ctx = await loadResolutionContext(db);
    const restored: ResolutionContext = {
      ...ctx,
      overrides: [
        ...ctx.overrides.filter((o) => !createdIds.has(o.id)),
        ...ended.map((e) => ({ id: `restored-${e.id}`, academicYearId: e.academicYearId, termId: e.termId, classLevelId: e.classLevelId, subjectId: e.subjectId, revisionId: e.revisionId }) as OverrideRow),
      ],
    };
    const restoredKeys = marks ? new Set(next.cells.map(cellKey)) : new Set<string>();
    let stranded = 0;
    for (const c of await markedCells(db)) {
      if (restoredKeys.has(cellKey(c))) continue;
      if (resolveCellIn(restored, c).revisionId !== c.revisionId) stranded += c.scores;
    }
    // The snapshot's own rows must land in columns their cells will use.
    if (marks) {
      const revOf = await db.$queryRaw<Array<{ term_id: string; subject_id: string; student_id: string; revision_id: string }>>`
        SELECT DISTINCT r.payload->>'termId' AS term_id, r.payload->>'subjectId' AS subject_id, r.payload->>'studentId' AS student_id, c.revision_id
        FROM academic_snapshot_rows r JOIN grading_components c ON c.id = r.payload->>'componentId'
        WHERE r.snapshot_id = ${view.id} AND r.table_name = 'assessment_scores'`;
      const levels = new Map((await db.$queryRaw<Array<{ k: string; l: string }>>`
        SELECT e.student_id || '|' || e.term_id AS k, a.class_level_id AS l FROM enrollments e JOIN class_arms a ON a.id = e.class_arm_id
        WHERE e.term_id = ANY(${[...new Set(next.cells.map((c) => c.termId))]})`).map((r) => [r.k, r.l]));
      for (const r of revOf) {
        const cell = { termId: r.term_id, subjectId: r.subject_id, classLevelId: levels.get(`${r.student_id}|${r.term_id}`) ?? null };
        if (resolveCellIn(restored, cell).revisionId !== r.revision_id) stranded += 1;
      }
    }
    if (stranded > 0) {
      conflicts.push({
        code: "MARKS_ENTERED_SINCE_ON_NEW_SCHEME",
        message: `${stranded} mark(s) entered or moved since this change would end up in columns their class and subject would no longer use.`,
      });
    }
  }

  const fingerprint = hashOf({
    snapshotId: view.id,
    status: view.status,
    conflicts: conflicts.map((c) => c.code),
    willRestore,
    overrides: (await db.gradingOverride.findMany({ where: { active: true }, select: { id: true, revisionId: true }, orderBy: { id: "asc" } })).map((o) => [o.id, o.revisionId]),
    digest: next.cells.length ? await cellDigest(db, next.cells) : null,
    papers: paperNow.map((p) => [p.id, p.componentId]).sort(),
  });
  return { snapshot: view, conflicts, willRestore, willPreserve, willSkip, plan: null, dangerous: willRestore.scores + willRestore.summaries > 0, fingerprint };
}

const CHUNK = 2000;

export async function applyOverrideRestore(db: TenantDb, schoolId: string, analysis: RestoreAnalysis, actorId: string, operationId: string | null) {
  const { snapshot } = analysis;
  const { previous, next } = stateOf(snapshot);
  const now = new Date();
  let scoresRestored = 0;
  let summariesRestored = 0;

  if (touchesMarks(next.strategy) && next.cells.length > 0) {
    await deleteRows(db, await rowsInCells(db, next.cells));
    const rows = await db.academicSnapshotRow.findMany({ where: { snapshotId: snapshot.id }, select: { tableName: true, payload: true } });
    const scores = rows.filter((r) => r.tableName === "assessment_scores").map((r) => revivePayload(r.payload as Record<string, unknown>));
    const summaries = rows.filter((r) => r.tableName === "assessments").map((r) => revivePayload(r.payload as Record<string, unknown>));
    for (let i = 0; i < scores.length; i += CHUNK) await db.assessmentScore.createMany({ data: scores.slice(i, i + CHUNK) as Prisma.AssessmentScoreCreateManyInput[] });
    for (let i = 0; i < summaries.length; i += CHUNK) await db.assessment.createMany({ data: summaries.slice(i, i + CHUNK) as Prisma.AssessmentCreateManyInput[] });
    scoresRestored = scores.length;
    summariesRestored = summaries.length;
  }

  // End what the change created, then bring back what it ended, as new versions.
  if (next.createdOverrideIds.length) {
    await db.gradingOverride.updateMany({
      where: { id: { in: next.createdOverrideIds }, active: true },
      data: { active: false, endedAt: now, endedBy: actorId, endedOperationId: operationId },
    });
  }
  const ended = previous.endedOverrideIds.length
    ? await db.gradingOverride.findMany({ where: { id: { in: previous.endedOverrideIds } } })
    : [];
  for (const e of ended) {
    const scope = { academicYearId: e.academicYearId, termId: e.termId, classLevelId: e.classLevelId, subjectId: e.subjectId };
    const latest = await db.gradingOverride.aggregate({ where: scope, _max: { version: true } });
    await db.gradingOverride.create({
      data: { id: newId(), schoolId, ...scope, revisionId: e.revisionId, version: (latest._max.version ?? 0) + 1, active: true, reason: `Restored (version ${e.version})`, operationId, createdBy: actorId },
    });
  }

  let papersRelinked = 0;
  const after = new Map(next.paperLinksAfter.map((x) => [x.paperId, x.componentId]));
  for (const p of previous.paperLinks) {
    const res = await db.examPaper.updateMany({ where: { id: p.paperId, componentId: after.get(p.paperId) ?? null }, data: { componentId: p.componentId } });
    papersRelinked += res.count;
  }

  const termIds = [...new Set(next.cells.map((c) => c.termId))];
  await restampDraftCards(db, termIds);
  const badTerms = await findIncompatibleTerms(db);
  const badPapers = await findIncompatiblePapers(db);
  if (badTerms.length > 0 || badPapers.length > 0) {
    throw new Error(`restore would leave ${badTerms.length} term(s) and ${badPapers.length} exam paper(s) on an incompatible grading scheme`);
  }

  const result = { scoresRestored, summariesRestored, papersRelinked, termsKeptOnNewScheme: 0, overridesEnded: next.createdOverrideIds.length, overridesReinstated: ended.length };
  await db.academicSnapshot.update({ where: { id: snapshot.id }, data: { status: "RESTORED", restoredAt: now, restoredBy: actorId, restoreResult: result } });
  await db.academicChangeOperation.updateMany({ where: { id: snapshot.operationId, schoolId }, data: { status: "RESTORED" } });
  return result;
}
