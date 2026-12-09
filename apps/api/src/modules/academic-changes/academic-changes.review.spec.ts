import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";

import { makeHarness } from "./academic-changes.support.test";

// Regression tests for the independent review of PR #597. Each one reproduces a
// finding; they were written (and seen to fail) before the fix.
describe("review findings: snapshot restoration integrity", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  // The compatibility rule everything rests on: every score in a term belongs to a
  // column of the revision that term resolves to.
  async function incompatibleTerms(schoolId: string) {
    return withTenant(schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true } });
      const terms = await db.term.findMany({ select: { id: true, gradingRevisionId: true } });
      const bad: string[] = [];
      for (const t of terms) {
        const rev = t.gradingRevisionId ?? scheme.currentRevisionId;
        const n = await db.assessmentScore.count({ where: { termId: t.id, component: { revisionId: { not: rev } } } });
        if (n > 0) bad.push(t.id);
      }
      return bad;
    });
  }

  it("restoring the default never leaves scores entered later under the new scheme in an incompatible term", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1 });
    await h.addScores(schoolId, ctx.userId, t1.termId);
    const t2 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false }); // empty: will inherit
    const before = await h.grading.getScheme(ctx);
    const { op } = await h.change(ctx, h.proposal(before.revision.id));
    // Teachers now enter scores in the empty term, under the new scheme.
    await h.addScores(schoolId, ctx.userId, t2.termId);
    expect(await incompatibleTerms(schoolId)).toEqual([]);

    const { rp, run } = await h.restore(ctx, op.snapshotId!);
    // Either the preview refuses, or the restore keeps t2 consistent. Never silently inconsistent.
    if (rp.restorable) await run();
    expect(await incompatibleTerms(schoolId)).toEqual([]);
  });

  it("a term created after the change follows the restored default, and a term with newer scores keeps the scheme it was scored under", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1 });
    await h.addScores(schoolId, ctx.userId, t1.termId);
    const before = await h.grading.getScheme(ctx);
    const { op } = await h.change(ctx, h.proposal(before.revision.id));
    const t2 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false });
    await h.addScores(schoolId, ctx.userId, t2.termId);
    const t3 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 3, current: false }); // no scores
    const { rp, run } = await h.restore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(true);
    // The preview says what happens to the term it keeps on the newer scheme.
    expect(rp.willPreserve?.termsKeptOnNewScheme).toBe(1);
    await run();
    const after = await withTenant(schoolId, async (db) => ({
      scheme: await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true } }),
      t2: await db.term.findUniqueOrThrow({ where: { id: t2.termId }, select: { gradingRevisionId: true } }),
      t3: await db.term.findUniqueOrThrow({ where: { id: t3.termId }, select: { gradingRevisionId: true } }),
    }));
    expect(after.scheme.currentRevisionId).toBe(before.revision.id);
    expect(after.t2.gradingRevisionId).not.toBeNull(); // pinned to the scheme its scores use
    expect(after.t3.gradingRevisionId).toBeNull(); // empty: follows the default
    expect(await incompatibleTerms(schoolId)).toEqual([]);
  });

  it("a paper created after the change, in a term that follows the default, is relinked to the restored scheme's equivalent column", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1 });
    await h.addScores(schoolId, ctx.userId, t1.termId);
    const t2 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false });
    const before = await h.grading.getScheme(ctx);
    // Keep the "Exam" column's identity so the new scheme's Exam continues it.
    const exam = before.components.find((c) => c.key === "exam")!;
    const { op } = await h.change(ctx, h.proposal(before.revision.id, { components: [{ label: "Midterm Test", weight: 30 }, { continuesComponentId: exam.id, label: "Examination", weight: 70 }] }));
    const now = await h.grading.getScheme(ctx);
    const newExam = now.components.find((c) => c.label === "Examination")!;
    const paperId = await h.addPaper(schoolId, ctx.userId, t2.termId, newExam.id, "FINAL");
    const { rp, run } = await h.restore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(true);
    expect(rp.willRestore.examPapersRelinked).toBeGreaterThanOrEqual(1);
    await run();
    const paper = await withTenant(schoolId, (db) => db.examPaper.findUniqueOrThrow({ where: { id: paperId }, select: { componentId: true, status: true } }));
    expect(paper.componentId).toBe(exam.id);
    expect(paper.status).toBe("FINAL"); // the content of a finalised paper is untouched
    expect(await incompatibleTerms(schoolId)).toEqual([]);
  });

  async function migrated() {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1 });
    const comps = await h.addScores(schoolId, ctx.userId, t1.termId);
    const by = new Map(comps.map((c) => [c.key, c.id]));
    const before = await h.grading.getScheme(ctx);
    const { op } = await h.change(
      ctx,
      h.proposal(before.revision.id, {
        existingScores: {
          strategy: "MIGRATE", applyToTermIds: [t1.termId], rounding: "HALF_UP", incompleteMerge: "SKIP",
          mappings: [
            { fromComponentId: by.get("ca1")!, toComponentIndex: 0, method: "PROPORTIONAL" },
            { fromComponentId: by.get("ca2")!, toComponentIndex: 0, method: "PROPORTIONAL" },
            { fromComponentId: by.get("exam")!, toComponentIndex: 1, method: "PROPORTIONAL" },
          ],
        },
      }),
    );
    return { schoolId, ctx, t1, op };
  }

  it("fingerprints: removing one score and adding another (same count, older-looking data) is detected", async () => {
    const { schoolId, ctx, t1, op } = await migrated();
    await withTenant(schoolId, async (db) => {
      const rows = await db.assessmentScore.findMany({ where: { termId: t1.termId }, orderBy: { id: "asc" } });
      const victim = rows[0]!;
      await db.assessmentScore.delete({ where: { id: victim.id } });
      // Same count, same component, and the replacement's timestamp is forced to the OLD maximum.
      const maxUpdated = rows.reduce((m, r) => (r.updatedAt > m ? r.updatedAt : m), rows[0]!.updatedAt);
      await db.assessmentScore.create({ data: { schoolId, studentId: victim.studentId, subjectId: victim.subjectId, termId: victim.termId, componentId: victim.componentId, score: victim.score === 0 ? 1 : victim.score - 1, enteredBy: ctx.userId, updatedAt: maxUpdated } });
    });
    const rp = await h.service.previewRestore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(false);
    expect(rp.conflicts.map((c) => c.code)).toContain("SCORES_CHANGED_SINCE");
  });

  it("fingerprints: a changed assessment summary alone (no score touched) is detected", async () => {
    const { schoolId, ctx, op } = await migrated();
    await withTenant(schoolId, async (db) => {
      const a = await db.assessment.findFirstOrThrow();
      await db.assessment.update({ where: { id: a.id }, data: { subjectSignedOffAt: new Date(), subjectSignedOffBy: ctx.userId } });
    });
    const rp = await h.service.previewRestore(ctx, op.snapshotId!);
    expect(rp.conflicts.map((c) => c.code)).toContain("SCORES_CHANGED_SINCE");
  });

  it("fingerprints: a restore preview goes stale if anything it plans changes before execution", async () => {
    const { schoolId, ctx, t1, op } = await migrated();
    const { rp, run } = await h.restore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(true);
    await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false }); // a new term appears
    await expect(run()).rejects.toMatchObject({ code: "PREVIEW_STALE" });
  });

  it("a restore after a later administrative change is refused with the reason, and nothing moves", async () => {
    const { schoolId, ctx, op } = await migrated();
    const cur = await h.grading.getScheme(ctx);
    await h.change(ctx, h.proposal(cur.revision.id, { components: [{ label: "Test", weight: 40 }, { label: "Exam", weight: 60 }] }));
    const rp = await h.service.previewRestore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(false);
    expect(rp.conflicts.map((c) => c.code)).toContain("SCHEME_CHANGED_SINCE");
    expect(await incompatibleTerms(schoolId)).toEqual([]);
  });

  it("the preview counts what a restore will restore, preserve and skip", async () => {
    const { ctx, op } = await migrated();
    const rp = await h.service.previewRestore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(true);
    expect(rp.willRestore.scores).toBe(6);
    expect(rp.willRestore.summaries).toBeGreaterThan(0);
    expect(rp.willPreserve.termsKeptOnNewScheme).toBe(0);
    expect(rp.willSkip.scoresWithNewerEntries).toBe(0);
  });

  it("a name-only change is a new revision: the old revision's names, order and weights are never edited", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1 });
    await h.addScores(schoolId, ctx.userId, t1.termId);
    const before = await h.grading.getScheme(ctx);
    const snapshotOfOld = JSON.stringify(before.components.map((c) => [c.id, c.label, c.weight, c.orderIndex]));
    const { op } = await h.change(ctx, h.proposal(before.revision.id, { components: before.components.map((c) => ({ continuesComponentId: c.id, label: `${c.label} (renamed)`, weight: c.weight })) }));
    expect(op.status).toBe("COMPLETED");
    const old = await withTenant(schoolId, (db) => db.gradingComponent.findMany({ where: { revisionId: before.revision.id }, orderBy: { orderIndex: "asc" } }));
    expect(JSON.stringify(old.map((c) => [c.id, c.label, c.weight, c.orderIndex]))).toBe(snapshotOfOld);
    const oldRevision = await withTenant(schoolId, (db) => db.gradingSchemeRevision.findUniqueOrThrow({ where: { id: before.revision.id } }));
    expect(oldRevision.summary).toBe(before.revision.summary);
    // The term that already held scores keeps the old names until the administrator moves it.
    const term = await withTenant(schoolId, (db) => db.term.findUniqueOrThrow({ where: { id: t1.termId }, select: { gradingRevisionId: true } }));
    expect(term.gradingRevisionId).toBe(before.revision.id);
    expect((await h.grading.getScheme(ctx)).components[0]!.label).toContain("(renamed)");
  });

  it("zero-weight columns are allowed: preview, migrate into and out of them, no division by zero", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1 });
    const comps = await h.addScores(schoolId, ctx.userId, t1.termId);
    const by = new Map(comps.map((c) => [c.key, c.id]));
    const r1 = await h.grading.getScheme(ctx);
    // Into: Attendance carries 0 marks, shown on the sheet but adding nothing.
    await h.change(ctx, h.proposal(r1.revision.id, {
      components: [{ label: "Attendance", weight: 0 }, { label: "CA", weight: 40 }, { label: "Exam", weight: 60 }],
      existingScores: { strategy: "MIGRATE", applyToTermIds: [t1.termId], rounding: "HALF_UP", incompleteMerge: "SKIP", mappings: [
        { fromComponentId: by.get("ca1")!, toComponentIndex: 1, method: "PROPORTIONAL" },
        { fromComponentId: by.get("ca2")!, toComponentIndex: 1, method: "PROPORTIONAL" },
        { fromComponentId: by.get("exam")!, toComponentIndex: 2, method: "PROPORTIONAL" },
      ] },
    }));
    const r2 = await h.grading.getScheme(ctx);
    expect(r2.components.map((c) => c.weight)).toEqual([0, 40, 60]);
    // A score of 0 can be entered in the zero column; anything above is refused by the existing rule.
    await withTenant(schoolId, (db) => db.assessmentScore.create({ data: { schoolId, studentId: "stu-a", subjectId: "subj-1", termId: t1.termId, componentId: r2.components[0]!.id, score: 0, enteredBy: ctx.userId } }));
    // Out of: move the zero column's (zero) scores into a real column, and the rest across.
    const cur = await withTenant(schoolId, (db) => db.gradingComponent.findMany({ where: { revisionId: r2.revision.id }, orderBy: { orderIndex: "asc" } }));
    await h.change(ctx, h.proposal(r2.revision.id, {
      components: [{ label: "Test", weight: 40 }, { label: "Exam", weight: 60 }],
      existingScores: { strategy: "MIGRATE", applyToTermIds: [t1.termId], rounding: "HALF_UP", incompleteMerge: "SKIP", mappings: [
        { fromComponentId: cur[0]!.id, toComponentIndex: 0, method: "PROPORTIONAL" },
        { fromComponentId: cur[1]!.id, toComponentIndex: 0, method: "PROPORTIONAL" },
        { fromComponentId: cur[2]!.id, toComponentIndex: 1, method: "PROPORTIONAL" },
      ] },
    }));
    expect(await incompatibleTerms(schoolId)).toEqual([]);
    const totals = await withTenant(schoolId, (db) => db.assessmentScore.findMany({ where: { studentId: "stu-b" }, select: { score: true } }));
    expect(totals.reduce((a, r) => a + r.score, 0)).toBeGreaterThan(0);
  });

  it("snapshots have no recovery deadline: an old snapshot restores, and nothing purges it", async () => {
    const { schoolId, ctx, op } = await migrated();
    // By default no date is stamped at all.
    const stamped = await withTenant(schoolId, (db) => db.academicSnapshot.findMany({ select: { expiresAt: true } }));
    expect(stamped.length).toBeGreaterThan(0);
    expect(stamped.every((x) => x.expiresAt === null)).toBe(true);
    // And even a date in the past (an old retention setting) does not block a restore.
    await withTenant(schoolId, (db) => db.academicSnapshot.updateMany({ data: { expiresAt: new Date("2020-01-01") } }));
    const rp = await h.service.previewRestore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(true);
    expect(rp.conflicts.map((c) => c.code)).not.toContain("SNAPSHOT_EXPIRED");
    const snaps = await h.service.listSnapshots(ctx);
    expect(snaps.every((x) => x.recoverable)).toBe(true);
  });
});
