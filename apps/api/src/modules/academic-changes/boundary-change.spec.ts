import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";
import type { GradingChangeProposal } from "@school-kit/types";

import { lockAcademicConfigShared } from "../grading/grading-resolution";
import { makeHarness, type Ctx } from "./academic-changes.support.test";

const NEW_BANDS = [
  { letter: "A", minScore: 70, maxScore: 100, remark: "Excellent" },
  { letter: "B", minScore: 40, maxScore: 69, remark: "Good" },
  { letter: "F", minScore: 0, maxScore: 39, remark: "Fail" },
];

describe("grade boundaries are versioned, not edited", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  const state = (schoolId: string) =>
    withTenant(schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentBoundarySetId: true } });
      return { setId: scheme.currentBoundarySetId, sets: await db.gradeBoundarySet.count() };
    });

  const proposal = (baseBoundarySetId: string, strategy: "PRESERVE" | "RECALCULATE" = "PRESERVE", applyToTermIds: string[] = []) =>
    ({
      kind: "GRADE_BOUNDARY_CHANGE",
      baseBoundarySetId,
      boundaries: NEW_BANDS,
      target: { type: "SCHOOL_DEFAULT" },
      existingResults: { strategy, applyToTermIds },
    }) as unknown as GradingChangeProposal;

  async function gradedTerm(schoolId: string, ctx: Ctx) {
    const t = await h.addTerm(schoolId, { seq: 1 });
    await h.addScores(schoolId, ctx.userId, t.termId);
    await withTenant(schoolId, (db) => db.assessment.updateMany({ where: { termId: t.termId }, data: { letterGrade: "C5", remark: "Credit" } }));
    return t;
  }
  const letters = (schoolId: string, termId: string) =>
    withTenant(schoolId, async (db) => (await db.assessment.findMany({ where: { termId }, select: { letterGrade: true } })).map((a) => a.letterGrade));

  it("a saved band cannot be edited or deleted in place", async () => {
    const { schoolId } = await h.makeSchool();
    await expect(withTenant(schoolId, (db) => db.gradeBoundary.updateMany({ data: { remark: "x" } }))).rejects.toThrow(/saved boundary set/);
    await expect(withTenant(schoolId, (db) => db.gradeBoundary.deleteMany({}))).rejects.toThrow();
  });

  it("PRESERVE: graded terms keep their set and letters; the new default applies to everything else", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await gradedTerm(schoolId, ctx);
    const before = await state(schoolId);
    const { preview } = await h.change(ctx, proposal(before.setId));
    expect(preview.riskLevel).toBe("SIGNIFICANT");
    const after = await state(schoolId);
    expect(after.setId).not.toBe(before.setId);
    expect(after.sets).toBe(before.sets + 1);
    const pin = await withTenant(schoolId, (db) => db.term.findUniqueOrThrow({ where: { id: t1.termId }, select: { boundarySetId: true } }));
    expect(pin.boundarySetId).toBe(before.setId);
    expect(await letters(schoolId, t1.termId)).toEqual(["C5", "C5"]);
    const t2 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false });
    const { termBoundaries } = await import("../grading/grading-resolution");
    const bands = await withTenant(schoolId, (db) => termBoundaries(db, t2.termId));
    expect(bands.map((b) => b.letter)).toEqual(["A", "B", "F"]);
    const old = await withTenant(schoolId, (db) => termBoundaries(db, t1.termId));
    expect(old.length).toBe(9);
  });

  it("a base set that is no longer current is refused", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const first = await state(schoolId);
    await h.change(ctx, proposal(first.setId));
    await expect(h.service.preview(ctx, proposal(first.setId))).rejects.toMatchObject({ code: "SCHEME_BASE_STALE" });
  });

  it("RECALCULATE rewrites only the chosen terms' letters, is DANGER_ZONE, and restores exactly", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await gradedTerm(schoolId, ctx);
    const base = await state(schoolId);
    // Recalculating without choosing terms is refused at preview: nothing is rewritten by default.
    await expect(h.service.preview(ctx, proposal(base.setId, "RECALCULATE", []))).rejects.toMatchObject({ code: "STRATEGY_REQUIRED" });

    const { preview, op } = await h.change(ctx, proposal(base.setId, "RECALCULATE", [t1.termId]));
    expect(preview.riskLevel).toBe("DANGER_ZONE");
    expect(preview.confirmation.typedPhrase).toBe("CHANGE GRADE BOUNDARIES");
    expect(await letters(schoolId, t1.termId)).toEqual(["B", "B"]); // total 50 → B under the new bands

    const { rp, run } = await h.restore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(true);
    await run();
    expect(await letters(schoolId, t1.termId)).toEqual(["C5", "C5"]);
    expect((await state(schoolId)).setId).toBe(base.setId);
  });

  it("a restore is refused once the recalculated grades were changed again", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await gradedTerm(schoolId, ctx);
    const base = await state(schoolId);
    const { op } = await h.change(ctx, proposal(base.setId, "RECALCULATE", [t1.termId]));
    await withTenant(schoolId, (db) => db.assessment.updateMany({ where: { termId: t1.termId }, data: { remark: "edited later" } }));
    const { rp } = await h.restore(ctx, op.snapshotId!);
    expect(rp.restorable).toBe(false);
    expect(rp.conflicts.map((c) => c.code)).toContain("SCORES_CHANGED_SINCE");
  });

  it("the legacy boundary endpoint answers 409 when a graded term is at stake, and versions otherwise", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const input = { boundaries: NEW_BANDS.map((b, i) => ({ ...b, orderIndex: i + 1 })) };
    const before = await state(schoolId);
    await h.grading.replaceBoundaries(ctx, input as never, { ipAddress: null, userAgent: null });
    const mid = await state(schoolId);
    expect(mid.setId).not.toBe(before.setId);
    await gradedTerm(schoolId, ctx);
    await expect(h.grading.replaceBoundaries(ctx, { boundaries: input.boundaries.map((b) => ({ ...b, remark: "again" })) } as never, { ipAddress: null, userAgent: null })).rejects.toMatchObject({ code: "ACADEMIC_CHANGE_REQUIRES_REVIEW" });
    expect((await state(schoolId)).setId).toBe(mid.setId);
  });

  describe("restoring a boundary change after the school kept working", () => {
    const pinOf = (schoolId: string, termId: string) =>
      withTenant(schoolId, async (db) => (await db.term.findUniqueOrThrow({ where: { id: termId }, select: { boundarySetId: true } })).boundarySetId);

    it("a term created after the change follows the restored default; a term graded after it keeps the new bands", async () => {
      const { schoolId, ctx } = await h.makeSchool();
      const t1 = await gradedTerm(schoolId, ctx);
      const base = await state(schoolId);
      const { op } = await h.change(ctx, proposal(base.setId));
      const created = await state(schoolId); // the new default
      const tNew = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false }); // no results
      const tGraded = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 3, current: false });
      await h.addScores(schoolId, ctx.userId, tGraded.termId);
      await withTenant(schoolId, (db) => db.assessment.updateMany({ where: { termId: tGraded.termId }, data: { letterGrade: "B", remark: "Good" } }));

      const { rp, run } = await h.restore(ctx, op.snapshotId!);
      expect(rp.restorable).toBe(true);
      expect(rp.willPreserve?.termsKeptOnNewScheme).toBe(1);
      await run();
      expect((await state(schoolId)).setId).toBe(base.setId);
      expect(await pinOf(schoolId, tNew.termId)).toBeNull(); // follows the restored default
      expect(await pinOf(schoolId, tGraded.termId)).toBe(created.setId); // keeps the bands it was graded under
      expect(await pinOf(schoolId, t1.termId)).toBeNull(); // pin the change added is removed
      expect(await letters(schoolId, tGraded.termId)).toEqual(["B", "B"]); // newer results untouched
    });

    it("a term graded after the preview makes the preview stale", async () => {
      const { schoolId, ctx } = await h.makeSchool();
      const t1 = await gradedTerm(schoolId, ctx);
      const base = await state(schoolId);
      const { op } = await h.change(ctx, proposal(base.setId));
      const { rp, run } = await h.restore(ctx, op.snapshotId!);
      expect(rp.restorable).toBe(true);
      const t2 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false });
      await h.addScores(schoolId, ctx.userId, t2.termId);
      await expect(run()).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    });

    it("a result writer in flight makes the restore wait its turn (CHANGE_IN_PROGRESS), and nothing changes", async () => {
      const { schoolId, ctx } = await h.makeSchool();
      const t1 = await gradedTerm(schoolId, ctx);
      const base = await state(schoolId);
      const { op } = await h.change(ctx, proposal(base.setId, "RECALCULATE", [t1.termId]));
      const { rp, run } = await h.restore(ctx, op.snapshotId!);
      expect(rp.restorable).toBe(true);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const held = new Promise<void>((r) => (locked = r));
      const writer = withTenant(schoolId, async (db) => {
        await lockAcademicConfigShared(db, schoolId);
        locked();
        await gate;
      });
      await held;
      const afterChange = (await state(schoolId)).setId;
      await expect(run()).rejects.toMatchObject({ code: "CHANGE_IN_PROGRESS" });
      expect((await state(schoolId)).setId).toBe(afterChange);
      release();
      await writer;
    });

    it("an intervening boundary change blocks the restore with the reason", async () => {
      const { schoolId, ctx } = await h.makeSchool();
      const base = await state(schoolId);
      const { op } = await h.change(ctx, proposal(base.setId));
      const mid = await state(schoolId);
      await h.change(ctx, { ...proposal(mid.setId), boundaries: [{ letter: "P", minScore: 50, maxScore: 100, remark: "Pass" }, { letter: "F", minScore: 0, maxScore: 49, remark: "Fail" }] } as never);
      const { rp } = await h.restore(ctx, op.snapshotId!);
      expect(rp.restorable).toBe(false);
      expect(rp.conflicts.map((c) => c.code)).toContain("BOUNDARIES_CHANGED_SINCE");
    });

    it("results approved or released after a recalculation block the restore", async () => {
      const { schoolId, ctx } = await h.makeSchool();
      const t1 = await gradedTerm(schoolId, ctx);
      const base = await state(schoolId);
      const { op } = await h.change(ctx, proposal(base.setId, "RECALCULATE", [t1.termId]));
      await withTenant(schoolId, async (db) => {
        const level = await db.classLevel.findFirstOrThrow({ select: { id: true } });
        const arm = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: "R", code: `r-${h.runId}-${Math.random().toString(36).slice(2, 6)}` }, select: { id: true } });
        const stu = await db.student.create({ data: { schoolId, admissionNumber: `R-${Math.random().toString(36).slice(2, 8)}`, firstName: "S", lastName: "T", dateOfBirth: new Date("2014-01-01"), gender: "MALE" }, select: { id: true } });
        const term = await db.term.findUniqueOrThrow({ where: { id: t1.termId }, select: { academicYearId: true } });
        await db.reportCard.create({ data: { schoolId, studentId: stu.id, termId: t1.termId, academicYearId: term.academicYearId, classArmId: arm.id, status: "RELEASED" } });
      });
      const { rp } = await h.restore(ctx, op.snapshotId!);
      expect(rp.restorable).toBe(false);
      expect(rp.conflicts.map((c) => c.code)).toContain("RESULTS_APPROVED_IN_SCOPE");
    });
  });
});
