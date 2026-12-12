import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { makeHarness } from "../modules/academic-changes/academic-changes.support.test";

// The FINAL exam-paper freeze has ONE deliberate exemption: an UPDATE that changes
// only component_id (and updated_at), to this school's own column or to none. This
// spec attacks it from every side to show nothing else gets through
// (docs/modules/academic-flexibility.md §8).
describe("FINAL exam paper: the column relink exemption is exactly that narrow", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  async function finalPaper() {
    const { schoolId, ctx } = await h.makeSchool();
    const t = await h.addTerm(schoolId);
    const comps = await h.addScores(schoolId, ctx.userId, t.termId);
    const paperId = await h.addPaper(schoolId, ctx.userId, t.termId, comps[0]!.id, "FINAL");
    return { schoolId, ctx, comps, paperId, termId: t.termId };
  }

  it("allows re-pointing the column and nothing else changes", async () => {
    const { schoolId, comps, paperId } = await finalPaper();
    await withTenant(schoolId, (db) => db.examPaper.update({ where: { id: paperId }, data: { componentId: comps[1]!.id } }));
    const p = await withTenant(schoolId, (db) => db.examPaper.findUniqueOrThrow({ where: { id: paperId } }));
    expect(p.componentId).toBe(comps[1]!.id);
    expect(p.status).toBe("FINAL");
    await withTenant(schoolId, (db) => db.examPaper.update({ where: { id: paperId }, data: { componentId: null } }));
  });

  it.each([
    ["title", { title: "Changed" }],
    ["duration", { durationMinutes: 5 }],
    ["instructions", { instructions: "new" }],
    ["version count", { versionCount: 9 }],
    ["status back to draft", { status: "DRAFT" as const }],
    ["finalised-by", { finalisedBy: "someone-else" }],
    ["finalised-at", { finalisedAt: new Date("2001-01-01") }],
  ])("refuses a change to the paper's %s", async (_name, data) => {
    const { schoolId, paperId } = await finalPaper();
    await expect(withTenant(schoolId, (db) => db.examPaper.update({ where: { id: paperId }, data }))).rejects.toThrow(/FINAL|check/i);
  });

  it("refuses the column change when it is smuggled in together with any other change", async () => {
    const { schoolId, comps, paperId } = await finalPaper();
    await expect(
      withTenant(schoolId, (db) => db.examPaper.update({ where: { id: paperId }, data: { componentId: comps[1]!.id, title: "Sneaky" } })),
    ).rejects.toThrow(/FINAL|check/i);
    const p = await withTenant(schoolId, (db) => db.examPaper.findUniqueOrThrow({ where: { id: paperId } }));
    expect(p.title).toBe("Paper");
    expect(p.componentId).toBe(comps[0]!.id);
  });

  it("refuses to delete a FINAL paper, and to touch its sections or questions", async () => {
    const { schoolId, ctx, paperId } = await finalPaper();
    await expect(withTenant(schoolId, (db) => db.examPaper.delete({ where: { id: paperId } }))).rejects.toThrow(/FINAL|check/i);
    await expect(
      withTenant(schoolId, (db) => db.examPaperSection.create({ data: { schoolId, paperId, orderIndex: 0, title: "S" } })),
    ).rejects.toThrow(/FINAL|check/i);
    void ctx;
  });

  it("refuses to link a FINAL paper to another school's column", async () => {
    const mine = await finalPaper();
    const other = await h.makeSchool();
    const ot = await h.addTerm(other.schoolId);
    const otherComps = await h.addScores(other.schoolId, other.ctx.userId, ot.termId);
    await expect(
      withTenant(mine.schoolId, (db) => db.examPaper.update({ where: { id: mine.paperId }, data: { componentId: otherComps[0]!.id } })),
    ).rejects.toThrow();
    const p = await withTenant(mine.schoolId, (db) => db.examPaper.findUniqueOrThrow({ where: { id: mine.paperId } }));
    expect(p.componentId).toBe(mine.comps[0]!.id);
  });

  it("another tenant cannot reach the paper at all (row-level security)", async () => {
    const mine = await finalPaper();
    const other = await h.makeSchool();
    const res = await withTenant(other.schoolId, (db) => db.examPaper.updateMany({ where: { id: mine.paperId }, data: { componentId: null } }));
    expect(res.count).toBe(0);
  });

  afterAll(() => basePrisma.$disconnect());
});
