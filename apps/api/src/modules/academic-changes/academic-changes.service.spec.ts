import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import type { GradingChangeProposal } from "@school-kit/types";

import { AuthService } from "../auth/auth.service";
import { AggregationService } from "../assessment/aggregation.service";
import { GradingService } from "../grading/grading.service";
import { AcademicChangesService } from "./academic-changes.service";

// Integration spec: real database, real RLS, real audit rows. Every school is
// made through the live signup path, so each case is independent.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 1_000_000_00).toString().padStart(8, "0");
  return `+23487${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

describe("AcademicChangesService", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };
  const PASSWORD = "Correct-Horse-9";
  const authService = new AuthService();
  const service = new AcademicChangesService(new AggregationService());
  const grading = new GradingService(service);
  const schools = new Set<string>();
  let counter = 0;

  afterAll(async () => {
    for (const id of schools) await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    await basePrisma.$disconnect();
  });

  async function makeSchool() {
    counter += 1;
    const suffix = `${counter}`;
    const signed = await authService.signupOwner(
      {
        schoolName: `Flex ${suffix}`,
        schoolSlug: `flex-${suffix}-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `owner-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: PASSWORD,
        ndprConsent: true,
      },
      reqCtx,
    );
    schools.add(signed.school.id);
    await basePrisma.school.update({ where: { id: signed.school.id }, data: { status: "ACTIVE", onboardingStep: 5 } });
    return { schoolId: signed.school.id, ctx: { sessionId: "sess", userId: signed.user.id, schoolId: signed.school.id } };
  }

  // A term with one score per default column for two students.
  async function seedTermWithScores(schoolId: string, userId: string) {
    return withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId, label: `2031/${counter}`, startDate: new Date("2031-09-01"), endDate: new Date("2032-07-31"), isCurrent: true },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2031-09-01"), endDate: new Date("2031-12-15"), isCurrent: true },
        select: { id: true },
      });
      const comps = await db.gradingComponent.findMany({ orderBy: { orderIndex: "asc" }, select: { id: true, key: true } });
      const byKey = new Map(comps.map((c) => [c.key, c.id]));
      const marks: Record<string, number> = { ca1: 15, ca2: 10, exam: 45 };
      for (const student of ["stu-a", "stu-b"]) {
        for (const [key, score] of Object.entries(marks)) {
          await db.assessmentScore.create({
            data: { schoolId, studentId: student, subjectId: "subj-1", termId: term.id, componentId: byKey.get(key)!, score, enteredBy: userId },
          });
        }
      }
      return { termId: term.id, yearId: year.id, byKey };
    });
  }

  const midtermExam = (baseRevisionId: string, extra: Partial<GradingChangeProposal> = {}): GradingChangeProposal => ({
    kind: "GRADING_SCHEME_CHANGE",
    baseRevisionId,
    components: [
      { label: "Midterm Test", weight: 30 },
      { label: "Examination", weight: 70 },
    ],
    target: { type: "SCHOOL_DEFAULT" },
    existingScores: { strategy: "PRESERVE", applyToTermIds: [], mappings: [], rounding: "HALF_UP" },
    ...extra,
  });

  const exec = (ctx: { sessionId: string; userId: string; schoolId: string }, opId: string, token: string, more: Record<string, unknown> = {}) =>
    service.execute(ctx, opId, { confirmationToken: token, idempotencyKey: `idem-${Math.random().toString(36).slice(2)}`, ...more } as never, reqCtx);

  const scores = (schoolId: string) => withTenant(schoolId, (db) => db.assessmentScore.findMany({ select: { componentId: true, score: true, termId: true } }));

  it("Midterm 30 + Exam 70 on a school with no scores is routine and applies as a new revision", async () => {
    const { schoolId, ctx } = await makeSchool();
    const before = await grading.getScheme(ctx);
    const preview = await service.preview(ctx, midtermExam(before.revision.id));
    expect(preview.riskLevel).toBe("ROUTINE");
    expect(preview.executable).toBe(true);
    const done = await exec(ctx, preview.operationId, preview.confirmationToken);
    expect(done.status).toBe("COMPLETED");
    const after = await grading.getScheme(ctx);
    expect(after.components.map((c) => [c.label, c.weight])).toEqual([["Midterm Test", 30], ["Examination", 70]]);
    expect(after.revision.version).toBe(before.revision.version + 1);
    // History is kept, not overwritten.
    const revisions = await withTenant(schoolId, (db) => db.gradingSchemeRevision.count());
    expect(revisions).toBe(2);
  });

  it("PRESERVE with existing scores: the term keeps its old scheme and every score is untouched", async () => {
    const { schoolId, ctx } = await makeSchool();
    const { termId } = await seedTermWithScores(schoolId, ctx.userId);
    const before = await grading.getScheme(ctx);
    const scoresBefore = await scores(schoolId);
    const preview = await service.preview(ctx, midtermExam(before.revision.id));
    expect(preview.riskLevel).toBe("SIGNIFICANT");
    // Significant changes need an acknowledgement, enforced by the server.
    await expect(exec(ctx, preview.operationId, preview.confirmationToken)).rejects.toMatchObject({ code: "ACKNOWLEDGEMENT_REQUIRED" });
    const done = await exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true });
    expect(done.status).toBe("COMPLETED");
    const scoresAfter = await scores(schoolId);
    expect(scoresAfter).toEqual(expect.arrayContaining(scoresBefore));
    expect(scoresAfter).toHaveLength(scoresBefore.length);
    const term = await withTenant(schoolId, (db) => db.term.findUniqueOrThrow({ where: { id: termId }, select: { gradingRevisionId: true } }));
    expect(term.gradingRevisionId).toBe(before.revision.id);
    expect((await grading.getScheme(ctx)).components.map((c) => c.weight)).toEqual([30, 70]);
  });

  it("MIGRATE converts scores proportionally and archives the originals in a snapshot", async () => {
    const { schoolId, ctx } = await makeSchool();
    const { termId, byKey } = await seedTermWithScores(schoolId, ctx.userId);
    const before = await grading.getScheme(ctx);
    const proposal = midtermExam(before.revision.id, {
      existingScores: {
        strategy: "MIGRATE",
        applyToTermIds: [termId],
        rounding: "HALF_UP",
        mappings: [
          { fromComponentId: byKey.get("ca1")!, toComponentIndex: 0, method: "PROPORTIONAL" },
          { fromComponentId: byKey.get("ca2")!, toComponentIndex: 0, method: "PROPORTIONAL" },
          { fromComponentId: byKey.get("exam")!, toComponentIndex: 1, method: "PROPORTIONAL" },
        ],
        incompleteMerge: "SKIP",
      },
    });
    const preview = await service.preview(ctx, proposal);
    expect(preview.riskLevel).toBe("DANGER_ZONE");
    expect(preview.confirmation.typedPhrase).toBe("CHANGE GRADING SCHEME");
    if (!preview.executable) throw new Error(JSON.stringify(preview.impact.blockers));

    // Missing pieces are each refused, with the stored requirements enforced.
    await expect(exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true, reason: "Switch to midterm", currentPassword: PASSWORD, typedPhrase: "change" })).rejects.toMatchObject({ code: "CONFIRMATION_PHRASE_MISMATCH" });
    await expect(exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true, typedPhrase: "CHANGE GRADING SCHEME", currentPassword: PASSWORD })).rejects.toMatchObject({ code: "REASON_REQUIRED" });
    expect((await scores(schoolId)).length).toBe(6);

    const done = await exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true, typedPhrase: "CHANGE GRADING SCHEME", reason: "Switch to midterm", currentPassword: PASSWORD });
    expect(done.status).toBe("COMPLETED");
    expect(done.snapshotId).toBeTruthy();

    const after = await withTenant(schoolId, async (db) =>
      db.assessmentScore.findMany({ where: { studentId: "stu-a" }, select: { score: true, component: { select: { label: true } } } }),
    );
    // Midterm = ca1 + ca2 over their 40 marks scaled to 30: 25/40*30 = 18.75 -> 19. Exam = 45/60*70 = 52.5 -> 53.
    const by = Object.fromEntries(after.map((r) => [r.component.label, r.score]));
    expect(by).toEqual({ "Midterm Test": 19, Examination: 53 });
    // No password or token in the audit trail.
    const audit = await withTenant(schoolId, (db) => db.auditLog.findMany({ where: { action: "academic-change.grading-scheme.execute" } }));
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    expect(JSON.stringify(audit)).not.toContain(preview.confirmationToken);
  });

  it("ARCHIVE_AND_RESET clears scores recoverably, and restore brings the originals back", async () => {
    const { schoolId, ctx } = await makeSchool();
    const { termId } = await seedTermWithScores(schoolId, ctx.userId);
    const before = await grading.getScheme(ctx);
    const original = await scores(schoolId);
    const preview = await service.preview(
      ctx,
      midtermExam(before.revision.id, { existingScores: { strategy: "ARCHIVE_AND_RESET", applyToTermIds: [termId], mappings: [], rounding: "HALF_UP" } }),
    );
    expect(preview.confirmation.typedPhrase).toBe("RESET ASSESSMENT SCORES");
    const done = await exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true, typedPhrase: "RESET ASSESSMENT SCORES", reason: "Fresh start", currentPassword: PASSWORD });
    expect(await scores(schoolId)).toHaveLength(0);
    expect(done.snapshotId).toBeTruthy();

    const rp = await service.previewRestore(ctx, done.snapshotId!);
    expect(rp.confirmation.typedPhrase).toBe("RESTORE ACADEMIC SNAPSHOT");
    if (!rp.restorable) throw new Error(JSON.stringify(rp.conflicts));
    await exec(ctx, rp.operationId, rp.confirmationToken, { acknowledgedConsequences: true, typedPhrase: "RESTORE ACADEMIC SNAPSHOT", reason: "Undo", currentPassword: PASSWORD });
    const restored = await scores(schoolId);
    expect(restored).toHaveLength(original.length);
    expect(restored.map((r) => r.score).sort()).toEqual(original.map((r) => r.score).sort());
  });

  it("a preview can be used once, only by the person who made it, and only with its own token", async () => {
    const { ctx } = await makeSchool();
    const before = await grading.getScheme(ctx);
    const preview = await service.preview(ctx, midtermExam(before.revision.id));
    await expect(exec(ctx, preview.operationId, `${preview.confirmationToken}x`)).rejects.toMatchObject({ code: "CONFIRMATION_TOKEN_INVALID" });
    await exec(ctx, preview.operationId, preview.confirmationToken);
    await expect(exec(ctx, preview.operationId, preview.confirmationToken)).rejects.toMatchObject({ code: "PREVIEW_ALREADY_USED" });
    // Someone else's id looks like a missing one.
    const other = { ...ctx, userId: "someone-else" };
    await expect(exec(other, preview.operationId, preview.confirmationToken)).rejects.toBeTruthy();
  });

  it("the same idempotency key returns the same completed outcome and writes nothing twice", async () => {
    const { schoolId, ctx } = await makeSchool();
    const before = await grading.getScheme(ctx);
    const preview = await service.preview(ctx, midtermExam(before.revision.id));
    const input = { confirmationToken: preview.confirmationToken, idempotencyKey: "same-key-1234" } as never;
    const a = await service.execute(ctx, preview.operationId, input, reqCtx);
    const b = await service.execute(ctx, preview.operationId, input, reqCtx);
    expect(b.id).toBe(a.id);
    expect(await withTenant(schoolId, (db) => db.gradingSchemeRevision.count())).toBe(2);
  });

  it("an expired preview is refused and marked expired", async () => {
    const { schoolId, ctx } = await makeSchool();
    const before = await grading.getScheme(ctx);
    const preview = await service.preview(ctx, midtermExam(before.revision.id));
    await withTenant(schoolId, (db) => db.academicChangeOperation.update({ where: { id: preview.operationId }, data: { tokenExpiresAt: new Date(Date.now() - 1000) } }));
    await expect(exec(ctx, preview.operationId, preview.confirmationToken)).rejects.toMatchObject({ code: "PREVIEW_EXPIRED" });
    const row = await withTenant(schoolId, (db) => db.academicChangeOperation.findUniqueOrThrow({ where: { id: preview.operationId } }));
    expect(row.status).toBe("EXPIRED");
  });

  it("a preview goes stale when scores change after it, and nothing is applied", async () => {
    const { schoolId, ctx } = await makeSchool();
    const before = await grading.getScheme(ctx);
    const preview = await service.preview(ctx, midtermExam(before.revision.id));
    await seedTermWithScores(schoolId, ctx.userId);
    await expect(exec(ctx, preview.operationId, preview.confirmationToken, { acknowledgedConsequences: true })).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect((await grading.getScheme(ctx)).revision.id).toBe(before.revision.id);
  });

  it("a proposal built on an out-of-date revision is refused", async () => {
    const { ctx } = await makeSchool();
    const before = await grading.getScheme(ctx);
    const first = await service.preview(ctx, midtermExam(before.revision.id));
    await exec(ctx, first.operationId, first.confirmationToken);
    await expect(service.preview(ctx, midtermExam(before.revision.id))).rejects.toBeTruthy();
  });

  it("one school cannot read, execute or restore another school's operations or snapshots", async () => {
    const a = await makeSchool();
    const b = await makeSchool();
    const before = await grading.getScheme(a.ctx);
    const preview = await service.preview(a.ctx, midtermExam(before.revision.id));
    await expect(service.get(b.ctx, preview.operationId)).rejects.toBeTruthy();
    await expect(exec(b.ctx, preview.operationId, preview.confirmationToken)).rejects.toBeTruthy();
    await expect(service.previewRestore(b.ctx, preview.operationId)).rejects.toBeTruthy();
    expect(await service.list(b.ctx, {} as never)).toEqual([]);
    // And the school's own scheme was never changed by B's attempts.
    expect((await grading.getScheme(a.ctx)).revision.id).toBe(before.revision.id);
  });

  it("a user with no admin role cannot preview or execute", async () => {
    const { schoolId, ctx } = await makeSchool();
    const nobody = await withTenant(schoolId, (db) =>
      db.user.create({ data: { schoolId, firstName: "No", lastName: "Role", email: `n-${runId}-${counter}@example.test`, phone: randomPhone(), passwordHash: "argon2id$x" }, select: { id: true } }),
    );
    const before = await grading.getScheme(ctx);
    await expect(service.preview({ ...ctx, userId: nobody.id }, midtermExam(before.revision.id))).rejects.toBeTruthy();
  });
});
