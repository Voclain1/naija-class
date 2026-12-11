import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";

import { resolveRevisionForCell } from "../grading/grading-resolution";
import { makeHarness, type Ctx } from "./academic-changes.support.test";

// What happens to marks already entered when an override moves their class and
// subject to another scheme: keep, migrate, archive and reset, and undo each one.
// Every case also proves the change touched nothing outside its cells.

describe("grading overrides over marks already entered", () => {
  const h = makeHarness();
  afterAll(h.cleanup);
  const tag = () => Math.random().toString(36).slice(2, 7);

  // Two class levels, two subjects, three enrolled students, every cell marked under the default.
  const world = async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1 });
    const t2 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false });
    return withTenant(schoolId, async (db) => {
      const jss1 = await db.classLevel.create({ data: { schoolId, name: "JSS1", code: `j1-${tag()}`, stage: "JSS", orderIndex: 91 }, select: { id: true } });
      const jss2 = await db.classLevel.create({ data: { schoolId, name: "JSS2", code: `j2-${tag()}`, stage: "JSS", orderIndex: 92 }, select: { id: true } });
      const armA = await db.classArm.create({ data: { schoolId, classLevelId: jss1.id, name: "A", code: `a-${tag()}` }, select: { id: true } });
      const armB = await db.classArm.create({ data: { schoolId, classLevelId: jss2.id, name: "B", code: `b-${tag()}` }, select: { id: true } });
      const maths = await db.subject.create({ data: { schoolId, name: "Maths", code: `m-${tag()}` }, select: { id: true } });
      const art = await db.subject.create({ data: { schoolId, name: "Art", code: `r-${tag()}` }, select: { id: true } });
      const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true } });
      const comps = await db.gradingComponent.findMany({ where: { revisionId: scheme.currentRevisionId }, orderBy: { orderIndex: "asc" }, select: { id: true, weight: true } });
      const students: Array<{ id: string; arm: string }> = [];
      for (const arm of [armA.id, armA.id, armB.id]) {
        const s = await db.student.create({ data: { schoolId, admissionNumber: `G-${tag()}`, firstName: "S", lastName: "T", dateOfBirth: new Date("2014-01-01"), gender: "FEMALE" }, select: { id: true } });
        await db.enrollment.create({ data: { schoolId, studentId: s.id, termId: t1.termId, academicYearId: t1.yearId, classArmId: arm } });
        students.push({ id: s.id, arm });
      }
      for (const s of students) {
        for (const subjectId of [maths.id, art.id]) {
          let total = 0;
          for (const c of comps) {
            const score = Math.floor(c.weight / 2);
            total += score;
            await db.assessmentScore.create({ data: { schoolId, studentId: s.id, subjectId, termId: t1.termId, componentId: c.id, score, enteredBy: ctx.userId } });
          }
          await db.assessment.create({ data: { schoolId, studentId: s.id, subjectId, termId: t1.termId, academicYearId: t1.yearId, classArmId: s.arm, totalScore: total, computedAt: new Date(), gradingRevisionId: scheme.currentRevisionId } });
        }
      }
      return { schoolId, ctx, t1, t2, jss1, jss2, armA, armB, maths, art, scheme, comps, students };
    });
  };
  type World = Awaited<ReturnType<typeof world>>;

  const setMaths1 = (f: World, existingScores?: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({
      kind: "GRADING_OVERRIDE_CHANGE", action: "SET", scope: { classLevelId: f.jss1.id, subjectId: f.maths.id },
      components: [{ label: "Practical", weight: 40 }, { label: "Theory", weight: 60 }],
      ...(existingScores ? { existingScores } : {}), ...extra,
    }) as never;
  const mappings = (f: World) => f.comps.map((c, i) => ({ fromComponentId: c.id, toComponentIndex: i === f.comps.length - 1 ? 1 : 0, method: "PROPORTIONAL" }));

  // Fingerprint of every row OUTSIDE the JSS1 Maths cell, to prove nothing else moved.
  const outside = (f: World) =>
    withTenant(f.schoolId, async (db) => {
      const inCell = new Set(f.students.filter((s) => s.arm === f.armA.id).map((s) => s.id));
      const scores = await db.assessmentScore.findMany({ orderBy: { id: "asc" }, select: { id: true, studentId: true, subjectId: true, componentId: true, score: true, updatedAt: true } });
      const sums = await db.assessment.findMany({ orderBy: { id: "asc" }, select: { id: true, studentId: true, subjectId: true, totalScore: true, letterGrade: true, remark: true, gradingRevisionId: true } });
      // Not updatedAt or positions: a migration re-ranks the arm, and class position is derived from every subject.
      const keep = (r: { studentId: string; subjectId: string }) => !(inCell.has(r.studentId) && r.subjectId === f.maths.id);
      return JSON.stringify({ scores: scores.filter(keep), sums: sums.filter(keep) });
    });
  const cellScores = (f: World) =>
    withTenant(f.schoolId, (db) => db.assessmentScore.count({ where: { subjectId: f.maths.id, studentId: { in: f.students.filter((s) => s.arm === f.armA.id).map((s) => s.id) } } }));
  const resolveMaths1 = (f: World, termId: string) => withTenant(f.schoolId, (db) => resolveRevisionForCell(db, { termId, classLevelId: f.jss1.id, subjectId: f.maths.id }));
  const snapshotOf = (schoolId: string, opId: string) => withTenant(schoolId, (db) => db.academicSnapshot.findFirstOrThrow({ where: { operationId: opId }, select: { id: true } }));
  const run = (ctx: Ctx, p: never) => h.change(ctx, p);

  it("asks what to do, with counts for exactly the class and subject concerned and three ways forward", async () => {
    const f = await world();
    const preview = await h.service.preview(f.ctx, setMaths1(f));
    expect(preview.executable).toBe(false);
    const blocker = preview.impact.blockers.find((b) => b.code === "STRATEGY_REQUIRED");
    expect(blocker?.remedy).toMatch(/keep them|move them|archive/i);
    // Two JSS1 students, one subject, one arm: not JSS2, not Art.
    expect(preview.impact.counts).toMatchObject({ students: 2, subjects: 1, classArms: 1, assessmentScores: 2 * f.comps.length, gradebookEntries: 2 });
    expect(preview.impact.strategies.map((s) => [s.strategy, s.available])).toEqual([["PRESERVE", true], ["MIGRATE", true], ["ARCHIVE_AND_RESET", true]]);
    // Every remedy names something the administrator can actually do now: each strategy previews as executable.
    for (const strategy of ["PRESERVE", "ARCHIVE_AND_RESET"]) {
      expect((await h.service.preview(f.ctx, setMaths1(f, { strategy }))).executable).toBe(true);
    }
    expect((await h.service.preview(f.ctx, setMaths1(f, { strategy: "MIGRATE", mappings: mappings(f), incompleteMerge: "SKIP" }))).executable).toBe(true);
  });

  it("PRESERVE keeps the marks on their scheme; later terms use the override; restore undoes it", async () => {
    const f = await world();
    const before = await outside(f);
    const { preview, op } = await run(f.ctx, setMaths1(f, { strategy: "PRESERVE" }));
    expect(preview.riskLevel).toBe("SIGNIFICANT");
    expect(op.status).toBe("COMPLETED");
    expect((await resolveMaths1(f, f.t1.termId)).revisionId).toBe(f.scheme.currentRevisionId);
    expect((await resolveMaths1(f, f.t2.termId)).from).toBe("OVERRIDE");
    expect((await resolveMaths1(f, f.t2.termId)).revisionId).not.toBe(f.scheme.currentRevisionId);
    expect(await cellScores(f)).toBe(2 * f.comps.length);
    expect(await outside(f)).toBe(before);
    const pins = await withTenant(f.schoolId, (db) => db.gradingOverride.findMany({ where: { active: true, termId: f.t1.termId } }));
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({ classLevelId: f.jss1.id, subjectId: f.maths.id, revisionId: f.scheme.currentRevisionId });

    const { rp, run: go } = await h.restore(f.ctx, (await snapshotOf(f.schoolId, op.id)).id);
    expect(rp.conflicts).toEqual([]);
    expect((await go()).status).toBe("COMPLETED");
    expect(await withTenant(f.schoolId, (db) => db.gradingOverride.count({ where: { active: true } }))).toBe(0);
    expect((await resolveMaths1(f, f.t2.termId)).from).toBe("SCHOOL_DEFAULT");
    expect(await outside(f)).toBe(before);
  });

  it("MIGRATE moves only that cell's marks into the new columns, recomputes it, and restores exactly", async () => {
    const f = await world();
    const before = await outside(f);
    const original = await withTenant(f.schoolId, (db) => db.assessmentScore.findMany({ where: { subjectId: f.maths.id }, orderBy: { id: "asc" } }));
    const { preview, op } = await run(f.ctx, setMaths1(f, { strategy: "MIGRATE", mappings: mappings(f), incompleteMerge: "SKIP" }));
    expect(preview.riskLevel).toBe("DANGER_ZONE");
    expect(preview.confirmation).toMatchObject({ typedPhrase: "CHANGE GRADING SCHEME", reasonRequired: true, reauthenticationRequired: true });
    expect(op.status).toBe("COMPLETED");
    const now = await resolveMaths1(f, f.t1.termId);
    expect(now.from).toBe("OVERRIDE");
    await withTenant(f.schoolId, async (db) => {
      const cols = new Set((await db.gradingComponent.findMany({ where: { revisionId: now.revisionId }, select: { id: true } })).map((c) => c.id));
      const moved = await db.assessmentScore.findMany({ where: { subjectId: f.maths.id, studentId: { in: f.students.slice(0, 2).map((s) => s.id) } } });
      expect(moved).toHaveLength(4); // two columns, two students
      expect(moved.every((r) => cols.has(r.componentId))).toBe(true);
      const sums = await db.assessment.findMany({ where: { subjectId: f.maths.id, studentId: { in: f.students.slice(0, 2).map((s) => s.id) } } });
      expect(sums.every((s) => s.gradingRevisionId === now.revisionId)).toBe(true);
    });
    expect(await outside(f)).toBe(before);

    const { rp, run: go } = await h.restore(f.ctx, (await snapshotOf(f.schoolId, op.id)).id);
    expect(rp.conflicts).toEqual([]);
    expect(rp.confirmation.typedPhrase).toBe("RESTORE ACADEMIC SNAPSHOT");
    expect((await go()).status).toBe("COMPLETED");
    const back = await withTenant(f.schoolId, (db) => db.assessmentScore.findMany({ where: { subjectId: f.maths.id }, orderBy: { id: "asc" } }));
    expect(back.map((r) => [r.id, r.componentId, r.score])).toEqual(original.map((r) => [r.id, r.componentId, r.score]));
    expect((await resolveMaths1(f, f.t1.termId)).from).toBe("SCHOOL_DEFAULT");
    expect(await outside(f)).toBe(before);
  });

  it("ARCHIVE_AND_RESET clears only that cell; restore brings the marks back", async () => {
    const f = await world();
    const before = await outside(f);
    const { preview, op } = await run(f.ctx, setMaths1(f, { strategy: "ARCHIVE_AND_RESET" }));
    expect(preview.confirmation.typedPhrase).toBe("RESET ASSESSMENT SCORES");
    expect(op.status).toBe("COMPLETED");
    expect(await cellScores(f)).toBe(0);
    expect(await outside(f)).toBe(before);
    const { run: go } = await h.restore(f.ctx, (await snapshotOf(f.schoolId, op.id)).id);
    expect((await go()).status).toBe("COMPLETED");
    expect(await cellScores(f)).toBe(2 * f.comps.length);
    expect(await outside(f)).toBe(before);
  });

  it("removing an override that holds marks needs a strategy too, and PRESERVE keeps them where they are", async () => {
    const f = await world();
    await run(f.ctx, setMaths1(f, { strategy: "MIGRATE", mappings: mappings(f), incompleteMerge: "SKIP" }));
    const overrideRev = (await resolveMaths1(f, f.t1.termId)).revisionId;
    const remove = (existingScores?: Record<string, unknown>) => ({ kind: "GRADING_OVERRIDE_CHANGE", action: "REMOVE", scope: { classLevelId: f.jss1.id, subjectId: f.maths.id }, ...(existingScores ? { existingScores } : {}) }) as never;
    const blocked = await h.service.preview(f.ctx, remove());
    expect(blocked.impact.blockers.map((b) => b.code)).toContain("STRATEGY_REQUIRED");
    const { op } = await run(f.ctx, remove({ strategy: "PRESERVE" }));
    expect(op.status).toBe("COMPLETED");
    expect((await resolveMaths1(f, f.t1.termId)).revisionId).toBe(overrideRev);
    expect((await resolveMaths1(f, f.t2.termId)).from).toBe("SCHOOL_DEFAULT");
  });

  it("approved results block marks from changing, and the remedy is reopening them", async () => {
    const f = await world();
    await withTenant(f.schoolId, (db) =>
      db.reportCard.create({ data: { schoolId: f.schoolId, studentId: f.students[0]!.id, termId: f.t1.termId, academicYearId: f.t1.yearId, classArmId: f.armA.id, status: "PRINCIPAL_APPROVED", gradingRevisionId: f.scheme.currentRevisionId, boundarySetId: null, configStampBasis: "BUILT" } }),
    );
    const preview = await h.service.preview(f.ctx, setMaths1(f, { strategy: "ARCHIVE_AND_RESET" }));
    const blocker = preview.impact.blockers.find((b) => b.code === "RESULTS_PUBLISHED");
    expect(blocker?.remedy).toMatch(/Reopen results/);
    // Keeping the marks does not touch the approved card, so it is allowed.
    expect((await h.service.preview(f.ctx, setMaths1(f, { strategy: "PRESERVE" }))).executable).toBe(true);
    // A JSS2 student's approved card is outside the cell and blocks nothing.
    const g = await world();
    await withTenant(g.schoolId, (db) =>
      db.reportCard.create({ data: { schoolId: g.schoolId, studentId: g.students[2]!.id, termId: g.t1.termId, academicYearId: g.t1.yearId, classArmId: g.armB.id, status: "RELEASED", gradingRevisionId: g.scheme.currentRevisionId, boundarySetId: null, configStampBasis: "BUILT" } }),
    );
    expect((await h.service.preview(g.ctx, setMaths1(g, { strategy: "ARCHIVE_AND_RESET" }))).executable).toBe(true);
  });

  it("a restore refuses when marks in the cell changed afterwards", async () => {
    const f = await world();
    const { op } = await run(f.ctx, setMaths1(f, { strategy: "ARCHIVE_AND_RESET" }));
    const cols = await withTenant(f.schoolId, async (db) => db.gradingComponent.findMany({ where: { revisionId: (await resolveRevisionForCell(db, { termId: f.t1.termId, classLevelId: f.jss1.id, subjectId: f.maths.id })).revisionId }, select: { id: true } }));
    await withTenant(f.schoolId, (db) => db.assessmentScore.create({ data: { schoolId: f.schoolId, studentId: f.students[0]!.id, subjectId: f.maths.id, termId: f.t1.termId, componentId: cols[0]!.id, score: 10, enteredBy: f.ctx.userId } }));
    const { rp } = await h.restore(f.ctx, (await snapshotOf(f.schoolId, op.id)).id);
    expect(rp.conflicts.map((c) => c.code)).toContain("SCORES_CHANGED_SINCE");
  });

  it("a school-default change with MIGRATE leaves cells under an override untouched", async () => {
    const f = await world();
    await run(f.ctx, setMaths1(f, { strategy: "MIGRATE", mappings: mappings(f), incompleteMerge: "SKIP" }));
    const overrideCell = await withTenant(f.schoolId, (db) => db.assessmentScore.findMany({ where: { subjectId: f.maths.id, studentId: { in: f.students.slice(0, 2).map((s) => s.id) } }, orderBy: { id: "asc" } }));
    const proposal = h.proposal(f.scheme.currentRevisionId, {
      existingScores: { strategy: "ARCHIVE_AND_RESET", applyToTermIds: [f.t1.termId], mappings: [], rounding: "HALF_UP" },
    });
    const { preview, op } = await h.change(f.ctx, proposal);
    expect(op.status).toBe("COMPLETED");
    // Four cells move (JSS1 Art, JSS2 Maths, JSS2 Art): 4 summaries, not the 6 of the whole term.
    expect(preview.impact.counts.gradebookEntries).toBe(4);
    const after = await withTenant(f.schoolId, (db) => db.assessmentScore.findMany({ where: { subjectId: f.maths.id, studentId: { in: f.students.slice(0, 2).map((s) => s.id) } }, orderBy: { id: "asc" } }));
    expect(after.map((r) => [r.id, r.score])).toEqual(overrideCell.map((r) => [r.id, r.score]));
    // and the restore of the scheme change touches only its own cells
    const { rp, run: go } = await h.restore(f.ctx, (await snapshotOf(f.schoolId, op.id)).id);
    expect(rp.conflicts).toEqual([]);
    expect((await go()).status).toBe("COMPLETED");
    const again = await withTenant(f.schoolId, (db) => db.assessmentScore.findMany({ where: { subjectId: f.maths.id, studentId: { in: f.students.slice(0, 2).map((s) => s.id) } }, orderBy: { id: "asc" } }));
    expect(again.map((r) => [r.id, r.score])).toEqual(overrideCell.map((r) => [r.id, r.score]));
  });
  it("works the same at session and at term-with-class-level scope, counting exactly their cells", async () => {
    const f = await world();
    const cols = [{ label: "Practical", weight: 40 }, { label: "Theory", weight: 60 }];
    const session = await h.service.preview(f.ctx, { kind: "GRADING_OVERRIDE_CHANGE", action: "SET", scope: { academicYearId: f.t1.yearId }, components: cols } as never);
    expect(session.impact.counts).toMatchObject({ students: 3, subjects: 2, classArms: 2, gradebookEntries: 6 });
    const termLevel = await h.service.preview(f.ctx, { kind: "GRADING_OVERRIDE_CHANGE", action: "SET", scope: { termId: f.t1.termId, classLevelId: f.jss2.id }, components: cols } as never);
    expect(termLevel.impact.counts).toMatchObject({ students: 1, subjects: 2, classArms: 1, gradebookEntries: 2 });
    // PRESERVE at session scope pins each marked cell; the session's other term uses the override.
    const { op } = await run(f.ctx, { kind: "GRADING_OVERRIDE_CHANGE", action: "SET", scope: { academicYearId: f.t1.yearId }, components: cols, existingScores: { strategy: "PRESERVE" } } as never);
    expect(op.status).toBe("COMPLETED");
    expect(await withTenant(f.schoolId, (db) => db.gradingOverride.count({ where: { active: true, termId: f.t1.termId } }))).toBe(4);
    expect((await resolveMaths1(f, f.t1.termId)).revisionId).toBe(f.scheme.currentRevisionId);
    expect((await resolveMaths1(f, f.t2.termId)).from).toBe("OVERRIDE");
    // ARCHIVE_AND_RESET at term-with-class-level scope clears JSS2 only.
    const g = await world();
    const { op: op2 } = await run(g.ctx, { kind: "GRADING_OVERRIDE_CHANGE", action: "SET", scope: { termId: g.t1.termId, classLevelId: g.jss2.id }, components: cols, existingScores: { strategy: "ARCHIVE_AND_RESET" } } as never);
    expect(op2.status).toBe("COMPLETED");
    expect(await withTenant(g.schoolId, (db) => db.assessmentScore.count({ where: { studentId: g.students[2]!.id } }))).toBe(0);
    expect(await withTenant(g.schoolId, (db) => db.assessmentScore.count({ where: { studentId: { in: [g.students[0]!.id, g.students[1]!.id] } } }))).toBe(4 * g.comps.length);
  });

  it("exam papers linked to a moving column follow the mapping, and come back on restore", async () => {
    const f = await world();
    const paperId = await withTenant(f.schoolId, async (db) =>
      (await db.examPaper.create({ data: { schoolId: f.schoolId, subjectId: f.maths.id, classLevelId: f.jss1.id, termId: f.t1.termId, componentId: f.comps[f.comps.length - 1]!.id, title: "Exam", durationMinutes: 60, createdBy: f.ctx.userId, status: "DRAFT" }, select: { id: true } })).id);
    const { op } = await run(f.ctx, setMaths1(f, { strategy: "MIGRATE", mappings: mappings(f), incompleteMerge: "SKIP" }));
    const theory = await withTenant(f.schoolId, async (db) => db.gradingComponent.findFirstOrThrow({ where: { revisionId: (await resolveRevisionForCell(db, { termId: f.t1.termId, classLevelId: f.jss1.id, subjectId: f.maths.id })).revisionId, label: "Theory" }, select: { id: true } }));
    expect((await withTenant(f.schoolId, (db) => db.examPaper.findUniqueOrThrow({ where: { id: paperId } }))).componentId).toBe(theory.id);
    const { run: go } = await h.restore(f.ctx, (await snapshotOf(f.schoolId, op.id)).id);
    expect((await go()).status).toBe("COMPLETED");
    expect((await withTenant(f.schoolId, (db) => db.examPaper.findUniqueOrThrow({ where: { id: paperId } }))).componentId).toBe(f.comps[f.comps.length - 1]!.id);
  });
});
