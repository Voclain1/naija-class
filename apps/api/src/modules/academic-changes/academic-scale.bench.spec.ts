import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";

import { lockAcademicConfigShared } from "../grading/grading-resolution";
import { makeHarness, PASSWORD } from "./academic-changes.support.test";

// Qualification at school scale. NOT part of the ordinary run: set SCALE_BENCH=1
// (SCALE_STUDENTS / SCALE_SUBJECTS to resize). It prints measured figures; the
// assertions only check that the outcome is correct, never a timing, so a slow
// machine cannot make it flaky.
const ON = process.env.SCALE_BENCH === "1";
const STUDENTS = Number(process.env.SCALE_STUDENTS ?? 1500);
const SUBJECTS = Number(process.env.SCALE_SUBJECTS ?? 14);

describe.skipIf(!ON)("grading MIGRATE at school scale", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  it(`migrates ${STUDENTS} students x ${SUBJECTS} subjects`, async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const t = await h.addTerm(schoolId, { seq: 1 });
    const comps = await withTenant(schoolId, (db) => db.gradingComponent.findMany({ orderBy: { orderIndex: "asc" }, select: { id: true, key: true } }));
    const by = new Map(comps.map((c) => [c.key, c.id]));
    const seedStart = Date.now();
    await withTenant(schoolId, async (db) => {
      for (const [key, mark] of [["ca1", 15], ["ca2", 10], ["exam", 45]] as const) {
        await db.$executeRawUnsafe(
          `INSERT INTO assessment_scores (id, school_id, student_id, subject_id, term_id, component_id, score, entered_by, entered_at, updated_at)
           SELECT gen_random_uuid()::text, $1, 'stu-' || s, 'sub-' || j, $2, $3, $4, $5, now(), now()
           FROM generate_series(1, $6) s, generate_series(1, $7) j`,
          schoolId, t.termId, by.get(key)!, mark, ctx.userId, STUDENTS, SUBJECTS,
        );
      }
      await db.$executeRawUnsafe(
        `INSERT INTO assessments (id, school_id, student_id, subject_id, term_id, academic_year_id, class_arm_id, total_score, computed_at, created_at, updated_at)
         SELECT gen_random_uuid()::text, $1, 'stu-' || s, 'sub-' || j, $2, $3, 'arm-1', 70, now(), now(), now()
         FROM generate_series(1, $4) s, generate_series(1, $5) j`,
        schoolId, t.termId, t.yearId, STUDENTS, SUBJECTS,
      );
    });
    const seedMs = Date.now() - seedStart;

    const before = await h.grading.getScheme(ctx);
    const proposal = {
      kind: "GRADING_SCHEME_CHANGE", baseRevisionId: before.revision.id,
      components: [{ label: "Midterm Test", weight: 30 }, { label: "Examination", weight: 70 }],
      target: { type: "SCHOOL_DEFAULT" },
      existingScores: {
        strategy: "MIGRATE", applyToTermIds: [t.termId], rounding: "HALF_UP", incompleteMerge: "SKIP",
        mappings: [
          { fromComponentId: by.get("ca1")!, toComponentIndex: 0, method: "PROPORTIONAL" },
          { fromComponentId: by.get("ca2")!, toComponentIndex: 0, method: "PROPORTIONAL" },
          { fromComponentId: by.get("exam")!, toComponentIndex: 1, method: "PROPORTIONAL" },
        ],
      },
    } as never;

    const pStart = Date.now();
    const preview = await h.service.preview(ctx, proposal);
    const previewMs = Date.now() - pStart;
    if (!preview.executable) throw new Error(JSON.stringify(preview.impact.blockers));

    // A score write that arrives during the commit waits on the shared lock; measure how long.
    let waitedMs = -1;
    const heap0 = process.memoryUsage().heapUsed;
    let peakHeap = heap0;
    const sampler = setInterval(() => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); }, 50);
    const eStart = Date.now();
    const run = h.exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true, typedPhrase: "CHANGE GRADING SCHEME", reason: "scale bench", currentPassword: PASSWORD });
    const probe = (async () => {
      await new Promise((r) => setTimeout(r, 150));
      const s = Date.now();
      await withTenant(schoolId, (db) => lockAcademicConfigShared(db, schoolId), { timeoutMs: 300_000 });
      waitedMs = Date.now() - s;
    })();
    const done = await run;
    await probe;
    clearInterval(sampler);
    const executeMs = Date.now() - eStart;

    expect(done.status).toBe("COMPLETED");
    const counts = await withTenant(schoolId, async (db) => ({
      scores: await db.assessmentScore.count({ where: { termId: t.termId } }),
      cells: await db.assessment.count({ where: { termId: t.termId } }),
    }));
    expect(counts).toEqual({ scores: STUDENTS * SUBJECTS * 2, cells: STUDENTS * SUBJECTS });
    // eslint-disable-next-line no-console
    console.log("SCALE_RESULT " + JSON.stringify({ students: STUDENTS, subjects: SUBJECTS, scoresBefore: STUDENTS * SUBJECTS * 3, cells: STUDENTS * SUBJECTS, seedMs, previewMs, executeMs, concurrentScoreWriteWaitedMs: waitedMs, heapGrowthMB: Math.round((peakHeap - heap0) / 1048576) }));
  }, 600_000);
});
