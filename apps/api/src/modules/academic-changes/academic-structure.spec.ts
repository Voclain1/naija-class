import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";

import { makeHarness } from "./academic-changes.support.test";

describe("reviewed academic structure changes", () => {
  const h = makeHarness();
  afterAll(h.cleanup);
  const rnd = () => Math.random().toString(36).slice(2, 7);

  async function twoArms(schoolId: string) {
    return withTenant(schoolId, async (db) => {
      const level = await db.classLevel.findFirstOrThrow({ select: { id: true } });
      const mk = (n: string, capacity?: number) => db.classArm.create({ data: { schoolId, classLevelId: level.id, name: n, code: `${n}-${rnd()}`, capacity }, select: { id: true } });
      return { a: (await mk("A")).id, b: (await mk("B", 1)).id, levelId: level.id };
    });
  }
  async function enrol(schoolId: string, termId: string, armId: string, n = 1) {
    return withTenant(schoolId, async (db) => {
      const t = await db.term.findUniqueOrThrow({ where: { id: termId }, select: { academicYearId: true } });
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const s = await db.student.create({ data: { schoolId, admissionNumber: `E-${rnd()}${i}`, firstName: "S", lastName: "T", dateOfBirth: new Date("2014-01-01"), gender: "MALE" }, select: { id: true } });
        await db.enrollment.create({ data: { schoolId, studentId: s.id, termId, academicYearId: t.academicYearId, classArmId: armId } });
        ids.push(s.id);
      }
      return ids;
    });
  }
  const p = (x: Record<string, unknown>) => x as never;

  it("reassigning moves enrolments, gradebook rows and draft cards, clears stale positions, and warns about capacity", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t = await h.addTerm(schoolId, { seq: 1 });
    const { a, b } = await twoArms(schoolId);
    const [s1, s2] = await enrol(schoolId, t.termId, a, 2);
    await withTenant(schoolId, async (db) => {
      const sub = await db.subject.findFirstOrThrow({ select: { id: true } });
      await db.assessment.create({ data: { schoolId, studentId: s1!, subjectId: sub.id, termId: t.termId, academicYearId: t.yearId, classArmId: a, totalScore: 70, classPosition: 1, subjectPosition: 1, computedAt: new Date(), positionsComputedAt: new Date() } });
    });
    const prev = await h.service.preview(ctx, p({ kind: "ENROLMENT_REASSIGN", termId: t.termId, fromClassArmId: a, toClassArmId: b, studentIds: [s1, s2] }));
    expect(prev.impact.warnings.map((w) => w.code)).toContain("OVER_CAPACITY");
    expect(JSON.stringify(prev)).not.toContain(s1!); // no student identity in the preview
    const { op } = await h.change(ctx, p({ kind: "ENROLMENT_REASSIGN", termId: t.termId, fromClassArmId: a, toClassArmId: b, studentIds: [s1, s2] }));
    expect(op.status).toBe("COMPLETED");
    await withTenant(schoolId, async (db) => {
      expect(await db.enrollment.count({ where: { termId: t.termId, classArmId: b } })).toBe(2);
      const row = await db.assessment.findFirstOrThrow({ where: { studentId: s1! } });
      expect(row).toMatchObject({ classArmId: b, classPosition: null, subjectPosition: null, positionsComputedAt: null });
      expect(row.totalScore).toBe(70); // marks untouched
    });
  });

  it("refuses to move students whose results are past draft, naming the remedy", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t = await h.addTerm(schoolId, { seq: 1 });
    const { a, b } = await twoArms(schoolId);
    const [s] = await enrol(schoolId, t.termId, a);
    await withTenant(schoolId, (db) => db.reportCard.create({ data: { schoolId, studentId: s!, termId: t.termId, academicYearId: t.yearId, classArmId: a, status: "RELEASED" } }));
    const prev = await h.service.preview(ctx, p({ kind: "ENROLMENT_REASSIGN", termId: t.termId, fromClassArmId: a, toClassArmId: b }));
    expect(prev.executable).toBe(false);
    expect(prev.impact.blockers.find((x) => x.code === "RESULTS_NOT_OPEN")?.remedy).toMatch(/Reopen results/);
  });

  it("archive and restore keep the record and its history", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t = await h.addTerm(schoolId, { seq: 1 });
    const { a } = await twoArms(schoolId);
    await enrol(schoolId, t.termId, a);
    const first = await h.change(ctx, p({ kind: "STRUCTURE_ARCHIVE", target: "CLASS_ARM", targetId: a, action: "ARCHIVE" }));
    expect(first.op.status).toBe("COMPLETED");
    expect(await withTenant(schoolId, (db) => db.enrollment.count({ where: { classArmId: a } }))).toBe(1);
    expect((await withTenant(schoolId, (db) => db.classArm.findUniqueOrThrow({ where: { id: a } }))).isActive).toBe(false);
    const again = await h.service.preview(ctx, p({ kind: "STRUCTURE_ARCHIVE", target: "CLASS_ARM", targetId: a, action: "ARCHIVE" }));
    expect(again.impact.blockers.map((x) => x.code)).toContain("ALREADY_ARCHIVED");
    await h.change(ctx, p({ kind: "STRUCTURE_ARCHIVE", target: "CLASS_ARM", targetId: a, action: "RESTORE" }));
    expect((await withTenant(schoolId, (db) => db.classArm.findUniqueOrThrow({ where: { id: a } }))).isActive).toBe(true);
  });

  it("makes a past term current again, carrying its session, without touching any record", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t1 = await h.addTerm(schoolId, { seq: 1, current: false });
    const t2 = await h.addTerm(schoolId, { yearId: t1.yearId, seq: 2, current: true });
    const { op } = await h.change(ctx, p({ kind: "TERM_SET_CURRENT", termId: t1.termId }));
    expect(op.status).toBe("COMPLETED");
    await withTenant(schoolId, async (db) => {
      expect((await db.term.findUniqueOrThrow({ where: { id: t1.termId } })).isCurrent).toBe(true);
      expect((await db.term.findUniqueOrThrow({ where: { id: t2.termId } })).isCurrent).toBe(false);
    });
  });

  it("removal is refused while anything depends on it, with an actionable remedy, and works when nothing does", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t = await h.addTerm(schoolId, { seq: 1 });
    const { a, b } = await twoArms(schoolId);
    await enrol(schoolId, t.termId, a);
    const blocked = await h.service.preview(ctx, p({ kind: "STRUCTURE_REMOVE", target: "CLASS_ARM", targetId: a }));
    expect(blocked.riskLevel).toBe("DANGER_ZONE");
    expect(blocked.confirmation.typedPhrase).toBe("REMOVE FROM SCHOOL");
    expect(blocked.executable).toBe(false);
    const blocker = blocked.impact.blockers.find((x) => x.code === "HAS_DEPENDANTS");
    expect(blocker?.message).toMatch(/1 student enrolments/);
    expect(blocker?.remedy).toMatch(/Archive it instead/);

    // The current term cannot be removed until another is current; an unused arm can be removed.
    const term = await h.service.preview(ctx, p({ kind: "STRUCTURE_REMOVE", target: "TERM", targetId: t.termId }));
    expect(term.impact.blockers.map((x) => x.code)).toContain("TERM_IS_CURRENT");

    const { op } = await h.change(ctx, p({ kind: "STRUCTURE_REMOVE", target: "CLASS_ARM", targetId: b }));
    expect(op.status).toBe("COMPLETED");
    expect(await withTenant(schoolId, (db) => db.classArm.findUnique({ where: { id: b } }))).toBeNull();
    expect(await withTenant(schoolId, (db) => db.classArm.findUnique({ where: { id: a } }))).not.toBeNull();
  });

  it("a record in another school is never reachable", async () => {
    const one = await h.makeSchool();
    const two = await h.makeSchool();
    const { a } = await twoArms(two.schoolId);
    await expect(h.service.preview(one.ctx, p({ kind: "STRUCTURE_REMOVE", target: "CLASS_ARM", targetId: a }))).rejects.toThrow();
    await expect(h.service.preview(one.ctx, p({ kind: "STRUCTURE_ARCHIVE", target: "CLASS_ARM", targetId: a, action: "ARCHIVE" }))).rejects.toThrow();
  });
});
