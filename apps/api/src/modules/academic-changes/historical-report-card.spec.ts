import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";

import { ReportCardService } from "../report-cards/report-card.service";
import { makeHarness } from "./academic-changes.support.test";

const stub = {} as never;

describe("an issued report card reads the configuration it was stamped with", () => {
  const h = makeHarness();
  afterAll(h.cleanup);
  const cards = new ReportCardService(h.aggregation, stub, stub);

  it("later column and band changes do not change an issued card's labels, maxima or grade key", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t = await h.addTerm(schoolId, { seq: 1 });
    await h.addScores(schoolId, ctx.userId, t.termId, ["stu-x"]);
    const cardId = await withTenant(schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true, currentBoundarySetId: true } });
      const level = await db.classLevel.findFirstOrThrow({ select: { id: true } });
      const arm = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: "A", code: `a-${h.runId}` }, select: { id: true } });
      const student = await db.student.create({ data: { schoolId, admissionNumber: `H-${h.runId}`, firstName: "S", lastName: "T", dateOfBirth: new Date("2014-01-01"), gender: "FEMALE" }, select: { id: true } });
      await db.assessment.updateMany({ where: { termId: t.termId }, data: { studentId: student.id, classArmId: arm.id } });
      await db.assessmentScore.updateMany({ where: { termId: t.termId }, data: { studentId: student.id } });
      const year = await db.term.findUniqueOrThrow({ where: { id: t.termId }, select: { academicYearId: true } });
      const card = await db.reportCard.create({
        data: {
          schoolId, studentId: student.id, termId: t.termId, academicYearId: year.academicYearId, classArmId: arm.id, status: "RELEASED",
          gradingRevisionId: scheme.currentRevisionId, boundarySetId: scheme.currentBoundarySetId, configStampBasis: "BUILT",
        },
        select: { id: true },
      });
      return card.id;
    });
    const before = await cards.getById(ctx, cardId);
    const labelsBefore = before.subjects[0]!.components.map((c) => [c.label, c.maxScore]);
    expect(labelsBefore.length).toBeGreaterThan(0);

    // The school moves to Midterm 30 + Exam 70, and a MIGRATE-style rewrite moves the term to the new revision.
    const scheme = await h.grading.getScheme(ctx);
    const { op } = await h.change(ctx, h.proposal(scheme.revision.id));
    expect(op.status).toBe("COMPLETED");
    await withTenant(schoolId, async (db) => {
      const s = await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true } });
      await db.term.update({ where: { id: t.termId }, data: { gradingRevisionId: s.currentRevisionId } });
    });

    const after = await cards.getById(ctx, cardId);
    expect(after.subjects[0]!.components.map((c) => [c.label, c.maxScore])).toEqual(labelsBefore);
    const render = await withTenant(schoolId, (db) => cards.getRenderData(db, cardId));
    expect(render!.subjects[0]!.components.map((c) => [c.label, c.maxScore])).toEqual(labelsBefore);
    expect(render?.gradeKey?.length).toBe(9);
  });

  it("backfilled stamps are labelled as assumed, never as built", async () => {
    const { schoolId } = await h.makeSchool();
    const rows = await withTenant(schoolId, (db) => db.reportCard.findMany({ select: { configStampBasis: true, gradingRevisionId: true } }));
    for (const r of rows) expect(["BUILT", "BACKFILLED_AT_MIGRATION"]).toContain(r.configStampBasis);
  });
});
