import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { deleteSchoolRows } from "../platform-admin/school-deletion";
import { makeHarness } from "./academic-changes.support.test";

// Populated-database checks for the immutable boundary sets: legitimate school
// deletion still works, never reaches another school, and the guards stay on.
describe("boundary sets: deletion, isolation and immutability on populated schools", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  async function populate(schoolId: string, ctx: Parameters<typeof h.change>[0]) {
    const t = await h.addTerm(schoolId, { seq: 1 });
    await h.addScores(schoolId, ctx.userId, t.termId);
    const scheme = await withTenant(schoolId, (db) => db.gradingScheme.findFirstOrThrow({ select: { currentBoundarySetId: true } }));
    await h.change(ctx, {
      kind: "GRADE_BOUNDARY_CHANGE", baseBoundarySetId: scheme.currentBoundarySetId,
      boundaries: [{ letter: "P", minScore: 50, maxScore: 100 }, { letter: "F", minScore: 0, maxScore: 49 }],
      target: { type: "SCHOOL_DEFAULT" }, existingResults: { strategy: "PRESERVE", applyToTermIds: [] },
    } as never);
  }
  const counts = (schoolId: string) =>
    withTenant(schoolId, async (db) => ({ sets: await db.gradeBoundarySet.count(), bands: await db.gradeBoundary.count(), snapshots: await db.academicSnapshot.count() }));
  const rawCounts = async (schoolId: string) => {
    const [r] = await basePrisma.$queryRaw<{ bands: bigint; sets: bigint }[]>`
      SELECT (SELECT count(*) FROM grade_boundaries WHERE school_id = ${schoolId}) AS bands,
             (SELECT count(*) FROM grade_boundary_sets WHERE school_id = ${schoolId}) AS sets`;
    return { bands: Number(r!.bands), sets: Number(r!.sets) };
  };

  it("deleting a school removes all its sets and bands, touches no other school, and leaves no orphan", async () => {
    const a = await h.makeSchool();
    const b = await h.makeSchool();
    await populate(a.schoolId, a.ctx);
    await populate(b.schoolId, b.ctx);
    const beforeB = await counts(b.schoolId);
    expect(beforeB.sets).toBe(2);
    await basePrisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_school_id', ${a.schoolId}, true)`;
      await deleteSchoolRows(tx, a.schoolId);
    }, { timeout: 60_000 });
    expect(await rawCounts(a.schoolId)).toEqual({ bands: 0, sets: 0 });
    expect(await counts(b.schoolId)).toEqual(beforeB);
  });

  it("a tenant never sees another school's sets or bands", async () => {
    const a = await h.makeSchool();
    const b = await h.makeSchool();
    await populate(a.schoolId, a.ctx);
    const seen = await withTenant(b.schoolId, (db) => db.gradeBoundarySet.count({ where: { schoolId: a.schoolId } }));
    expect(seen).toBe(0);
    const bandsSeen = await withTenant(b.schoolId, (db) => db.gradeBoundary.count({ where: { schoolId: a.schoolId } }));
    expect(bandsSeen).toBe(0);
  });

  it("the guards stay on for ordinary sessions: no edit, no delete, no re-pointing a band at another set", async () => {
    const a = await h.makeSchool();
    await populate(a.schoolId, a.ctx);
    await expect(withTenant(a.schoolId, (db) => db.gradeBoundary.updateMany({ data: { maxScore: 99 } }))).rejects.toThrow(/saved boundary set/);
    await expect(withTenant(a.schoolId, (db) => db.gradeBoundary.deleteMany({}))).rejects.toThrow(/never deleted/);
    // Setting the deletion marker is a platform operation; an ordinary tenant session cannot reach `schools` rows of another school.
    await expect(withTenant(a.schoolId, async (db) => {
      const sets = await db.gradeBoundarySet.findMany({ select: { id: true } });
      await db.gradeBoundary.updateMany({ where: { setId: sets[0]!.id }, data: { setId: sets[1]!.id } });
    })).rejects.toThrow(/saved boundary set/);
  });
});
