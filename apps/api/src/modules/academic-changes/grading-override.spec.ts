import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";

import { assertComponentsInTermScheme, overrideSpecificity, resolveCellIn, resolveRevisionForCell, resolveRevisionForTerm, type ResolutionContext } from "../grading/grading-resolution";
import { ReportCardService } from "../report-cards/report-card.service";
import { makeHarness, type Ctx } from "./academic-changes.support.test";

const O = (o: Partial<{ id: string; academicYearId: string; termId: string; classLevelId: string; subjectId: string; revisionId: string }>) =>
  ({ id: o.id ?? "x", academicYearId: o.academicYearId ?? null, termId: o.termId ?? null, classLevelId: o.classLevelId ?? null, subjectId: o.subjectId ?? null, revisionId: o.revisionId ?? "rev" }) as never;

describe("which grading scheme a class and subject use: the most specific wins", () => {
  const ctx = (overrides: unknown[], pin: string | null = null): ResolutionContext => ({
    defaultRevisionId: "DEFAULT", terms: new Map([["t1", { academicYearId: "y1", pin }], ["t2", { academicYearId: "y2", pin: null }]]), overrides: overrides as never,
  });
  const cell = { termId: "t1", classLevelId: "c1", subjectId: "s1" };

  it("every scope shape has its own specificity, so two scopes never tie", () => {
    const shapes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map((m) => overrideSpecificity({ academicYearId: m & 1 ? "y" : null, termId: m & 2 ? "t" : null, classLevelId: m & 4 ? "c" : null, subjectId: m & 8 ? "s" : null }));
    expect(new Set(shapes).size).toBe(16);
  });

  it("subject beats class level beats term pin beats session beats the school default", () => {
    expect(resolveCellIn(ctx([]), cell)).toMatchObject({ revisionId: "DEFAULT", from: "SCHOOL_DEFAULT" });
    expect(resolveCellIn(ctx([O({ id: "a", academicYearId: "y1", revisionId: "YEAR" })]), cell)).toMatchObject({ revisionId: "YEAR", from: "OVERRIDE" });
    expect(resolveCellIn(ctx([O({ id: "a", academicYearId: "y1", revisionId: "YEAR" })], "PIN"), cell).revisionId).toBe("PIN"); // a term pin is more specific than its session
    expect(resolveCellIn(ctx([O({ id: "a", academicYearId: "y1", revisionId: "YEAR" }), O({ id: "b", classLevelId: "c1", revisionId: "CLASS" })], "PIN"), cell).revisionId).toBe("CLASS");
    expect(resolveCellIn(ctx([O({ id: "b", classLevelId: "c1", revisionId: "CLASS" }), O({ id: "c", subjectId: "s1", revisionId: "SUBJ" })]), cell).revisionId).toBe("SUBJ");
    // class AND subject together is more specific than either alone
    expect(resolveCellIn(ctx([O({ id: "c", subjectId: "s1", revisionId: "SUBJ" }), O({ id: "d", classLevelId: "c1", subjectId: "s1", revisionId: "BOTH" })]), cell).revisionId).toBe("BOTH");
  });

  it("an override that names something else does not apply; the order the rows arrive in does not matter", () => {
    const rows = [O({ id: "a", classLevelId: "other", revisionId: "OTHER" }), O({ id: "b", academicYearId: "y1", revisionId: "YEAR" }), O({ id: "c", academicYearId: "y2", revisionId: "Y2" })];
    expect(resolveCellIn(ctx(rows), cell).revisionId).toBe("YEAR");
    expect(resolveCellIn(ctx([...rows].reverse()), cell).revisionId).toBe("YEAR");
    expect(resolveCellIn(ctx(rows), { termId: "t2", classLevelId: "c1", subjectId: "s1" }).revisionId).toBe("Y2");
  });
});

describe("grading overrides as a reviewed change", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  const make = async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1 });
    const t2 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: false });
    const refs = await withTenant(schoolId, async (db) => ({
      level: await db.classLevel.create({ data: { schoolId, name: "JSS1", code: `j-${Math.random().toString(36).slice(2, 6)}`, stage: "JSS", orderIndex: 90 }, select: { id: true } }),
      maths: await db.subject.create({ data: { schoolId, name: "Maths", code: `m-${Math.random().toString(36).slice(2, 6)}` }, select: { id: true } }),
      art: await db.subject.create({ data: { schoolId, name: "Art", code: `a-${Math.random().toString(36).slice(2, 6)}` }, select: { id: true } }),
      scheme: await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true } }),
    }));
    return { schoolId, ctx, t1, t2, ...refs };
  };
  const propose = (scope: Record<string, string>, extra: Record<string, unknown> = {}) =>
    ({ kind: "GRADING_OVERRIDE_CHANGE", action: "SET", scope, components: [{ label: "Practical", weight: 40 }, { label: "Theory", weight: 60 }], ...extra }) as never;
  const run = (ctx: Ctx, p: never) => h.change(ctx, p);
  const columnsOf = (schoolId: string, revisionId: string) => withTenant(schoolId, (db) => db.gradingComponent.findMany({ where: { revisionId }, select: { id: true, label: true } }));

  it("a subject override changes only that subject; the other subject keeps the school default", async () => {
    const f = await make();
    const { preview, op } = await run(f.ctx, propose({ subjectId: f.maths.id }));
    expect(preview.riskLevel).toBe("SIGNIFICANT");
    expect(preview.confirmation.acknowledgementRequired).toBe(true);
    expect(op.status).toBe("COMPLETED");
    await withTenant(f.schoolId, async (db) => {
      const maths = await resolveRevisionForCell(db, { termId: f.t1.termId, classLevelId: f.level.id, subjectId: f.maths.id });
      const art = await resolveRevisionForCell(db, { termId: f.t1.termId, classLevelId: f.level.id, subjectId: f.art.id });
      expect(maths.from).toBe("OVERRIDE");
      expect(art).toMatchObject({ revisionId: f.scheme.currentRevisionId, from: "SCHOOL_DEFAULT" });
      // The score-entry guard: Maths accepts the override's columns and refuses the default's; Art the reverse.
      const mathsCols = (await columnsOf(f.schoolId, maths.revisionId)).map((c) => c.id);
      const defaultCols = (await columnsOf(f.schoolId, f.scheme.currentRevisionId)).map((c) => c.id);
      await expect(assertComponentsInTermScheme(db, f.t1.termId, mathsCols, { subjectId: f.maths.id, classLevelId: f.level.id })).resolves.toBeUndefined();
      await expect(assertComponentsInTermScheme(db, f.t1.termId, defaultCols, { subjectId: f.maths.id, classLevelId: f.level.id })).rejects.toMatchObject({ code: "COMPONENT_NOT_IN_TERM_SCHEME" });
      await expect(assertComponentsInTermScheme(db, f.t1.termId, defaultCols, { subjectId: f.art.id, classLevelId: f.level.id })).resolves.toBeUndefined();
      await expect(assertComponentsInTermScheme(db, f.t1.termId, mathsCols, { subjectId: f.art.id, classLevelId: f.level.id })).rejects.toBeTruthy();
    });
    const audit = await withTenant(f.schoolId, (db) => db.auditLog.count({ where: { action: "academic-change.grading-override.execute", entityId: op.id } }));
    expect(audit).toBe(1);
  });

  it("a session override applies to every term of the session, including one created afterwards", async () => {
    const f = await make();
    const { op } = await run(f.ctx, propose({ academicYearId: f.t1.yearId }));
    expect(op.status).toBe("COMPLETED");
    const later = await h.addTerm(f.schoolId, { yearId: f.t1.yearId, seq: 3, current: false });
    await withTenant(f.schoolId, async (db) => {
      for (const termId of [f.t1.termId, f.t2.termId, later.termId]) expect((await resolveRevisionForTerm(db, termId)).from).toBe("OVERRIDE");
    });
    // A term in a different session is untouched.
    const otherYear = await withTenant(f.schoolId, (db) => db.academicYear.create({ data: { schoolId: f.schoolId, label: `2040/${Math.random().toString(36).slice(2, 6)}`, startDate: new Date("2040-09-01"), endDate: new Date("2041-07-31"), isCurrent: false }, select: { id: true } }));
    const elsewhere = await h.addTerm(f.schoolId, { yearId: otherYear.id, seq: 1, current: false });
    expect((await withTenant(f.schoolId, (db) => resolveRevisionForTerm(db, elsewhere.termId))).from).toBe("SCHOOL_DEFAULT");
  });

  it("is blocked, with a way forward, where marks already exist under the scheme in use", async () => {
    const f = await make();
    await withTenant(f.schoolId, async (db) => {
      const comps = await db.gradingComponent.findMany({ where: { revisionId: f.scheme.currentRevisionId }, select: { id: true } });
      for (const c of comps) await db.assessmentScore.create({ data: { schoolId: f.schoolId, studentId: "stu-1", subjectId: f.maths.id, termId: f.t1.termId, componentId: c.id, score: 5, enteredBy: f.ctx.userId } });
    });
    const preview = await h.service.preview(f.ctx, propose({ subjectId: f.maths.id }));
    expect(preview.executable).toBe(false);
    // The way forward is a choice made here, not a detour elsewhere (grading-override-strategies.spec.ts).
    const blocker = preview.impact.blockers.find((b) => b.code === "STRATEGY_REQUIRED");
    expect(blocker?.remedy).toMatch(/keep them|move them|archive/i);
    expect(preview.impact.counts.assessmentScores).toBeGreaterThan(0);
    // A scope with no marks is allowed: the same subject in the second term only.
    const ok = await h.service.preview(f.ctx, propose({ termId: f.t2.termId, subjectId: f.maths.id }));
    expect(ok.executable).toBe(true);
  });

  it("replacing and removing keep the history; ended overrides are never edited or deleted", async () => {
    const f = await make();
    await run(f.ctx, propose({ classLevelId: f.level.id }));
    await run(f.ctx, propose({ classLevelId: f.level.id }, { components: [{ label: "Test", weight: 30 }, { label: "Exam", weight: 70 }] }));
    let history = await h.service.listGradingOverrides(f.ctx as never, { includeEnded: true });
    expect(history.map((o) => [o.version, o.active])).toEqual(expect.arrayContaining([[1, false], [2, true]]));
    expect((await h.service.listGradingOverrides(f.ctx as never)).length).toBe(1);

    await run(f.ctx, { kind: "GRADING_OVERRIDE_CHANGE", action: "REMOVE", scope: { classLevelId: f.level.id } } as never);
    expect((await h.service.listGradingOverrides(f.ctx as never)).length).toBe(0);
    history = await h.service.listGradingOverrides(f.ctx as never, { includeEnded: true });
    expect(history).toHaveLength(2);
    expect((await withTenant(f.schoolId, (db) => resolveRevisionForCell(db, { termId: f.t1.termId, classLevelId: f.level.id, subjectId: f.maths.id }))).from).toBe("SCHOOL_DEFAULT");

    await expect(withTenant(f.schoolId, (db) => db.gradingOverride.updateMany({ data: { revisionId: f.scheme.currentRevisionId } }))).rejects.toThrow(/history/);
    await expect(withTenant(f.schoolId, (db) => db.gradingOverride.deleteMany({}))).rejects.toThrow(/never deleted/);
    await expect(h.service.preview(f.ctx, { kind: "GRADING_OVERRIDE_CHANGE", action: "REMOVE", scope: { classLevelId: f.level.id } } as never)).rejects.toMatchObject({ code: "OVERRIDE_NOT_FOUND" });
  });

  it("refuses shapes that are not overrides, and ids from another school", async () => {
    const f = await make();
    for (const scope of [{}, { termId: f.t1.termId }, { academicYearId: f.t1.yearId, termId: f.t1.termId }]) {
      await expect(h.service.preview(f.ctx, propose(scope as never))).rejects.toThrow();
    }
    const other = await h.makeSchool();
    await expect(h.service.preview(other.ctx, propose({ subjectId: f.maths.id }))).rejects.toMatchObject({ code: "SCOPE_INVALID" });
    expect(await withTenant(other.schoolId, (db) => db.gradingOverride.count())).toBe(0);
  });

  it("only owners and administrators can preview or list overrides", async () => {
    const f = await make();
    const stranger = { ...f.ctx, userId: "00000000-0000-4000-8000-0000000000aa" };
    await expect(h.service.preview(stranger, propose({ subjectId: f.maths.id }))).rejects.toThrow();
    await expect(h.service.listGradingOverrides(stranger as never)).rejects.toThrow();
  });

  it("a report card shows each subject under the columns its own total was computed with", async () => {
    const f = await make();
    const { op } = await run(f.ctx, propose({ subjectId: f.maths.id }));
    expect(op.status).toBe("COMPLETED");
    const cards = new ReportCardService(h.aggregation, {} as never, {} as never);
    const cardId = await withTenant(f.schoolId, async (db) => {
      const overrideRev = (await resolveRevisionForCell(db, { termId: f.t1.termId, classLevelId: f.level.id, subjectId: f.maths.id })).revisionId;
      const arm = await db.classArm.create({ data: { schoolId: f.schoolId, classLevelId: f.level.id, name: "A", code: `a-${Math.random().toString(36).slice(2, 6)}` }, select: { id: true } });
      const st = await db.student.create({ data: { schoolId: f.schoolId, admissionNumber: `O-${Math.random().toString(36).slice(2, 8)}`, firstName: "S", lastName: "T", dateOfBirth: new Date("2014-01-01"), gender: "MALE" }, select: { id: true } });
      for (const [subjectId, rev] of [[f.maths.id, overrideRev], [f.art.id, f.scheme.currentRevisionId]] as const) {
        const comps = await db.gradingComponent.findMany({ where: { revisionId: rev }, select: { id: true } });
        for (const c of comps) await db.assessmentScore.create({ data: { schoolId: f.schoolId, studentId: st.id, subjectId, termId: f.t1.termId, componentId: c.id, score: 3, enteredBy: f.ctx.userId } });
        await db.assessment.create({ data: { schoolId: f.schoolId, studentId: st.id, subjectId, termId: f.t1.termId, academicYearId: f.t1.yearId, classArmId: arm.id, totalScore: 3 * comps.length, computedAt: new Date(), gradingRevisionId: rev } });
      }
      const card = await db.reportCard.create({ data: { schoolId: f.schoolId, studentId: st.id, termId: f.t1.termId, academicYearId: f.t1.yearId, classArmId: arm.id, status: "DRAFT", gradingRevisionId: f.scheme.currentRevisionId, boundarySetId: null, configStampBasis: "BUILT" }, select: { id: true } });
      return card.id;
    });
    const detail = await cards.getById(f.ctx as never, cardId);
    const bySubject = new Map(detail.subjects.map((s) => [s.subjectName, s]));
    expect(bySubject.get("Maths")!.components.map((c) => c.label)).toEqual(["Practical", "Theory"]);
    expect(bySubject.get("Art")!.components.length).toBeGreaterThan(0);
    expect(bySubject.get("Art")!.components.map((c) => c.label)).not.toContain("Practical");
    expect(bySubject.get("Maths")!.gradingRevisionId).not.toBe(bySubject.get("Art")!.gradingRevisionId);
  });
});
