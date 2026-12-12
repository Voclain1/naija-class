import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";

import { ReportCardService } from "../report-cards/report-card.service";
import { makeHarness, type Ctx } from "./academic-changes.support.test";

// signUrl is replaced by a recorder, so the spec sees exactly which key each
// download would be signed for.
const signed: string[] = [];
const storage = { signUrl: async (_s: string, key: { kind: string; revision?: number }) => (signed.push(`${key.kind}:${key.revision ?? "-"}`), `https://signed.test/${key.kind}/${key.revision ?? 0}`) } as never;

describe("issued report card PDFs are kept per revision", () => {
  const h = makeHarness();
  afterAll(h.cleanup);
  const cards = new ReportCardService(h.aggregation, storage, {} as never);

  async function card(schoolId: string, ctx: Ctx, over: Record<string, unknown> = {}) {
    const t = await h.addTerm(schoolId, { seq: 1 });
    return withTenant(schoolId, async (db) => {
      const level = await db.classLevel.findFirstOrThrow({ select: { id: true } });
      const arm = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: "P", code: `p-${Math.random().toString(36).slice(2, 7)}` }, select: { id: true } });
      const st = await db.student.create({ data: { schoolId, admissionNumber: `P-${Math.random().toString(36).slice(2, 8)}`, firstName: "S", lastName: "T", dateOfBirth: new Date("2014-01-01"), gender: "MALE" }, select: { id: true } });
      const year = await db.term.findUniqueOrThrow({ where: { id: t.termId }, select: { academicYearId: true } });
      return db.reportCard.create({ data: { schoolId, studentId: st.id, termId: t.termId, academicYearId: year.academicYearId, classArmId: arm.id, status: "RELEASED", pdfStatus: "GENERATED", pdfRevision: 1, ...over }, select: { id: true } });
    });
  }
  const saveVersion = (schoolId: string, reportCardId: string, revisionNumber: number, snapshot: object) =>
    withTenant(schoolId, async (db) => {
      const c = await db.reportCard.findUniqueOrThrow({ where: { id: reportCardId } });
      await db.reportCardRevision.create({ data: { schoolId, reportCardId, studentId: c.studentId, termId: c.termId, classArmId: c.classArmId, revisionNumber, status: "RELEASED", wasIssued: true, snapshot, archivedBy: "u" } });
    });

  it("each revision downloads from its own file; the current one from the newest", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const c = await card(schoolId, ctx, { revisionNumber: 3, pdfRevision: 3 });
    await saveVersion(schoolId, c.id, 1, { pdfStatus: "GENERATED", pdfRevision: 1 });
    await saveVersion(schoolId, c.id, 2, { pdfStatus: "GENERATED", pdfRevision: 2 });
    signed.length = 0;
    for (const r of [1, 2, 3]) await cards.getRevisionPdfUrl(ctx as never, c.id, r);
    expect(signed).toEqual(["report-card-revision:1", "report-card-revision:2", "report-card-revision:3"]);
  });

  it("an older card's revision-less file is read from where it is; no revision-keyed file is invented for it", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const c = await card(schoolId, ctx, { revisionNumber: 2, pdfRevision: null, pdfStatus: "PENDING" });
    await saveVersion(schoolId, c.id, 1, { pdfStatus: "GENERATED", pdfRevision: null });
    signed.length = 0;
    await cards.getRevisionPdfUrl(ctx as never, c.id, 1);
    expect(signed).toEqual(["report-card:-"]);
    // The current revision has not been rendered yet: 404, never the older file under a newer label.
    await expect(cards.getRevisionPdfUrl(ctx as never, c.id, 2)).rejects.toThrow(/no PDF/i);
  });

  it("a version that never had a PDF, or does not exist, is a 404", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const c = await card(schoolId, ctx, { revisionNumber: 3, pdfRevision: 3 });
    await saveVersion(schoolId, c.id, 1, { pdfStatus: "FAILED", pdfRevision: null });
    await expect(cards.getRevisionPdfUrl(ctx as never, c.id, 1)).rejects.toThrow(/no PDF/i);
    await expect(cards.getRevisionPdfUrl(ctx as never, c.id, 2)).rejects.toThrow(/does not exist/i);
  });

  it("a card whose render failed is not served for its revision, and recovers when it renders", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const c = await card(schoolId, ctx, { revisionNumber: 2, pdfRevision: 1, pdfStatus: "FAILED" });
    await expect(cards.getRevisionPdfUrl(ctx as never, c.id, 2)).rejects.toThrow(/no PDF/i);
    await withTenant(schoolId, (db) => db.reportCard.update({ where: { id: c.id }, data: { pdfStatus: "GENERATED", pdfRevision: 2 } }));
    signed.length = 0;
    await cards.getRevisionPdfUrl(ctx as never, c.id, 2);
    expect(signed).toEqual(["report-card-revision:2"]);
  });

  it("only owners and admins can read history, and another school cannot", async () => {
    const one = await h.makeSchool();
    const c = await card(one.schoolId, one.ctx);
    const two = await h.makeSchool();
    await expect(cards.getRevisionPdfUrl(two.ctx as never, c.id, 1)).rejects.toThrow(/not found/i);
    const teacherLike = { ...one.ctx, userId: "00000000-0000-4000-8000-000000000001" };
    await expect(cards.getRevisionPdfUrl(teacherLike as never, c.id, 1)).rejects.toThrow();
  });
});
