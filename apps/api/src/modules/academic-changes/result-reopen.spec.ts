import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";

import { ReportCardService } from "../report-cards/report-card.service";
import { ReportCardWorkflowService } from "../report-cards/workflow/report-card-workflow.service";
import { makeHarness, reqCtx, type Ctx } from "./academic-changes.support.test";

const stub = {} as never;

describe("reopening results keeps the version families saw", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  const proposal = (termId: string, classArmId: string, target: "DRAFT" | "PRINCIPAL_APPROVED" = "DRAFT") =>
    ({ kind: "RESULT_REOPEN", termId, classArmId, target, note: "marks corrected" }) as never;

  async function releasedArm(schoolId: string, ctx: Ctx, status: "RELEASED" | "PRINCIPAL_APPROVED" | "DRAFT" = "RELEASED") {
    const t = await h.addTerm(schoolId, { seq: 1 });
    await h.addScores(schoolId, ctx.userId, t.termId, ["stu-r"]);
    return withTenant(schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true, currentBoundarySetId: true } });
      const level = await db.classLevel.findFirstOrThrow({ select: { id: true } });
      const arm = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: "R", code: `r-${h.runId}-${Math.random().toString(36).slice(2, 6)}` }, select: { id: true } });
      const student = await db.student.create({ data: { schoolId, admissionNumber: `RR-${Math.random().toString(36).slice(2, 8)}`, firstName: "S", lastName: "T", dateOfBirth: new Date("2014-01-01"), gender: "FEMALE" }, select: { id: true } });
      await db.assessment.updateMany({ where: { termId: t.termId }, data: { studentId: student.id, classArmId: arm.id } });
      const year = await db.term.findUniqueOrThrow({ where: { id: t.termId }, select: { academicYearId: true } });
      const card = await db.reportCard.create({
        data: {
          schoolId, studentId: student.id, termId: t.termId, academicYearId: year.academicYearId, classArmId: arm.id, status,
          overallTotal: 410, overallAverage: 8200, overallPosition: 3, formTeacherComment: "Good term",
          gradingRevisionId: scheme.currentRevisionId, boundarySetId: scheme.currentBoundarySetId, configStampBasis: "BUILT",
          releasedAt: status === "RELEASED" ? new Date() : null, accessMode: status === "RELEASED" ? "FREE" : null,
          pdfStatus: "GENERATED", artifactUrl: "k", generatedAt: new Date(),
        },
        select: { id: true },
      });
      return { termId: t.termId, armId: arm.id, cardId: card.id };
    });
  }
  const cardOf = (schoolId: string, id: string) => withTenant(schoolId, (db) => db.reportCard.findUniqueOrThrow({ where: { id } }));
  const revisions = (schoolId: string, cardId: string) => withTenant(schoolId, (db) => db.reportCardRevision.findMany({ where: { reportCardId: cardId }, orderBy: { revisionNumber: "asc" } }));

  it("reopening a released class needs the danger-zone confirmation and archives the issued version", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const a = await releasedArm(schoolId, ctx);
    const preview = await h.service.preview(ctx, proposal(a.termId, a.armId));
    expect(preview.riskLevel).toBe("DANGER_ZONE");
    expect(preview.confirmation).toMatchObject({ typedPhrase: "REOPEN RESULTS", reasonRequired: true, reauthenticationRequired: true });
    expect(JSON.stringify(preview)).not.toMatch(/firstName|stu-r|RR-/); // counts only

    // A confirmation without the phrase is refused.
    await expect(h.exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true, reason: "x yz", currentPassword: "Correct-Horse-9" })).rejects.toThrow();
    expect((await cardOf(schoolId, a.cardId)).status).toBe("RELEASED");

    const { op } = await h.change(ctx, proposal(a.termId, a.armId));
    expect(op.status).toBe("COMPLETED");
    const card = await cardOf(schoolId, a.cardId);
    expect(card).toMatchObject({ status: "DRAFT", revisionNumber: 2, releasedAt: null, accessMode: null });
    expect(card.artifactUrl).toBe("k"); // the generated PDF stays until the next release
    const [rev] = await revisions(schoolId, a.cardId);
    expect(rev).toMatchObject({ revisionNumber: 1, status: "RELEASED", wasIssued: true });
    expect(rev!.snapshot).toMatchObject({ overallTotal: 410, overallPosition: 3, formTeacherComment: "Good term", configStampBasis: "BUILT" });
    expect((rev!.snapshot as { subjects: unknown[] }).subjects.length).toBeGreaterThan(0);
  });

  it("unpublishing withdraws the release but keeps the approval, and archives the issued version", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const a = await releasedArm(schoolId, ctx);
    const { op } = await h.change(ctx, proposal(a.termId, a.armId, "PRINCIPAL_APPROVED"));
    expect(op.status).toBe("COMPLETED");
    expect(await cardOf(schoolId, a.cardId)).toMatchObject({ status: "PRINCIPAL_APPROVED", releasedAt: null, accessMode: null, revisionNumber: 2 });
    expect((await revisions(schoolId, a.cardId)).map((r) => [r.revisionNumber, r.wasIssued])).toEqual([[1, true]]);
  });

  it("gives actionable blockers instead of refusing silently", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const draft = await releasedArm(schoolId, ctx, "DRAFT");
    const p1 = await h.service.preview(ctx, proposal(draft.termId, draft.armId));
    expect(p1.executable).toBe(false);
    expect(p1.impact.blockers.map((b) => b.code)).toContain("ALREADY_OPEN");
    const p2 = await h.service.preview(ctx, proposal(draft.termId, draft.armId, "PRINCIPAL_APPROVED"));
    expect(p2.impact.blockers.map((b) => b.code)).toContain("NOT_RELEASED");

    const other = await h.makeSchool();
    const rendering = await releasedArm(other.schoolId, other.ctx);
    await withTenant(other.schoolId, (db) => db.reportCard.update({ where: { id: rendering.cardId }, data: { pdfStatus: "GENERATING" } }));
    const p3 = await h.service.preview(other.ctx, proposal(rendering.termId, rendering.armId));
    const blocker = p3.impact.blockers.find((b) => b.code === "ARM_RENDER_IN_FLIGHT");
    expect(blocker?.remedy).toMatch(/wait/i);
    expect(p3.executable).toBe(false);
  });

  it("a preview goes stale if the cards move before it is confirmed", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const a = await releasedArm(schoolId, ctx, "PRINCIPAL_APPROVED");
    const preview = await h.service.preview(ctx, proposal(a.termId, a.armId));
    await withTenant(schoolId, (db) => db.reportCard.update({ where: { id: a.cardId }, data: { status: "RELEASED" } }));
    await expect(h.exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true })).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect((await cardOf(schoolId, a.cardId)).revisionNumber).toBe(1);
    expect(await revisions(schoolId, a.cardId)).toHaveLength(0);
  });

  it("saved versions can never be edited or deleted, and another school cannot see them", async () => {
    const one = await h.makeSchool();
    const a = await releasedArm(one.schoolId, one.ctx);
    await h.change(one.ctx, proposal(a.termId, a.armId));
    await expect(withTenant(one.schoolId, (db) => db.reportCardRevision.updateMany({ data: { reason: "edited" } }))).rejects.toThrow(/saved version/);
    await expect(withTenant(one.schoolId, (db) => db.reportCardRevision.deleteMany({}))).rejects.toThrow(/never deleted/);

    const two = await h.makeSchool();
    expect(await withTenant(two.schoolId, (db) => db.reportCardRevision.count())).toBe(0);
    await expect(h.service.preview(two.ctx, proposal(a.termId, a.armId))).rejects.toThrow(/not found/i);
  });

  it("each reopen adds one more version: 1 and 2 are kept when a card is released and reopened again", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const a = await releasedArm(schoolId, ctx);
    await h.change(ctx, proposal(a.termId, a.armId));
    await withTenant(schoolId, (db) => db.reportCard.update({ where: { id: a.cardId }, data: { status: "RELEASED", releasedAt: new Date(), accessMode: "FREE", overallTotal: 430 } }));
    await h.change(ctx, proposal(a.termId, a.armId));
    const revs = await revisions(schoolId, a.cardId);
    expect(revs.map((r) => r.revisionNumber)).toEqual([1, 2]);
    expect((revs[0]!.snapshot as { overallTotal: number }).overallTotal).toBe(410);
    expect((revs[1]!.snapshot as { overallTotal: number }).overallTotal).toBe(430);
    expect((await cardOf(schoolId, a.cardId)).revisionNumber).toBe(3);
  });

  it("the owner's own Reopen button keeps the held version too", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const a = await releasedArm(schoolId, ctx);
    const workflow = new ReportCardWorkflowService(new ReportCardService(h.aggregation, stub, stub));
    await workflow.reopen(ctx as never, { termId: a.termId, classArmId: a.armId, reason: "recheck" } as never, reqCtx as never);
    expect(await cardOf(schoolId, a.cardId)).toMatchObject({ status: "DRAFT", revisionNumber: 2 });
    expect((await revisions(schoolId, a.cardId))[0]).toMatchObject({ revisionNumber: 1, wasIssued: true, reason: "recheck" });
  });

  it("lists a card's versions: saved ones as superseded, the live one as current", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const a = await releasedArm(schoolId, ctx);
    await h.change(ctx, proposal(a.termId, a.armId));
    const history = await h.service.cardVersions(ctx, a.cardId);
    expect(history.currentRevision).toBe(2);
    expect(history.versions.map((v) => [v.revisionNumber, v.state, v.issued])).toEqual([[1, "SUPERSEDED", true], [2, "CURRENT", false]]);
  });
});
