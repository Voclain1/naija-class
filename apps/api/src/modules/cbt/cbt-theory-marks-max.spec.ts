import type { ConfigService } from "@nestjs/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { ValidationError, saveCbtTheoryMarksSchema } from "@school-kit/types";

import { AiGenerationService } from "../../common/ai/ai-generation.service.js";
import { EmbeddingService } from "../../common/embeddings/embedding.service.js";
import { AuthService } from "../auth/auth.service.js";
import { CurriculumRetrievalService } from "../curriculum/curriculum-retrieval.service.js";
import { ExamPapersService } from "../exam-papers/exam-papers.service.js";
import { QuestionBankService } from "../question-bank/question-bank.service.js";
import { CbtResultsService } from "./cbt-results.service.js";
import { CbtSittingsService } from "./cbt-sittings.service.js";

// Online exams (CBT3) results, against real Postgres (docs/modules/cbt.md):
//   * the objective score is marked on the server against the frozen key;
//   * the theory mark is capped at the paper's on-paper total, for students
//     on the register only;
//   * two computers need the teacher's choice before a total exists, and the
//     choice can move (one chosen per student, held by the database);
//   * a total exists only when it can honestly be sent to the gradebook.

const runId = Math.random().toString(36).slice(2, 8);
const meta = { ipAddress: "127.0.0.1" };
const configStub = () => ({ get: () => undefined }) as unknown as ConfigService;
const hour = 3_600_000;
const STUDENTS = 2000; // the schema allows at most 2,000 marks in one request

describe("CbtResultsService — the largest theory-mark batch (2,000)", () => {
  const bank = new QuestionBankService(
    new AiGenerationService(configStub(), { create: async () => ({ text: "", inputTokens: 0, outputTokens: 0, stopReason: "end_turn" }) }),
    new CurriculumRetrievalService(new EmbeddingService(configStub())),
  );
  const papers = new ExamPapersService(bank);
  const sittings = new CbtSittingsService(bank);
  const results = new CbtResultsService(sittings);
  let S: { schoolId: string; owner: { sessionId: string; schoolId: string; userId: string }; paperId: string; armId: string; outsiderId: string };

  beforeAll(async () => {
    const signed = await new AuthService().signupOwner(
      {
        schoolName: `CBT max batch ${runId}`,
        schoolSlug: `cbtm-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `cbtm-${runId}@example.test`,
        ownerPhone: `+23498${Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0")}`,
        password: "Correct-Horse-9",
        ndprConsent: true,
      },
      { ipAddress: "127.0.0.1", userAgent: "vitest" },
    );
    const schoolId = signed.school.id;
    await basePrisma.school.update({ where: { id: schoolId }, data: { status: "ACTIVE", onboardingStep: 5 } });
    const owner = { sessionId: `sess-${runId}`, schoolId, userId: signed.user.id };

    const base = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId, label: `Y-${runId}`, startDate: new Date("2026-09-01"), endDate: new Date("2027-07-31") },
      });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-11") },
      });
      const level = await db.classLevel.findFirstOrThrow({ where: { schoolId }, orderBy: { orderIndex: "asc" } });
      const arm = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: "Gold", code: `cbtm-${runId}` } });
      const subject = await db.subject.create({ data: { schoolId, name: `Biology ${runId}`, code: `BIO-${runId}` } });
      await db.student.createMany({
        data: Array.from({ length: STUDENTS }, (_, i) => ({
          schoolId, admissionNumber: `CBTM/${runId}/${String(i).padStart(4, "0")}`, firstName: `Cand${i}`, lastName: "Maxbatch",
          dateOfBirth: new Date("2012-01-01"), gender: "FEMALE" as const,
        })),
      });
      const created = await db.student.findMany({ where: { admissionNumber: { startsWith: `CBTM/${runId}/` } }, select: { id: true } });
      await db.enrollment.createMany({
        data: created.map((s) => ({ schoolId, studentId: s.id, termId: term.id, academicYearId: year.id, classArmId: arm.id })),
      });
      const outsider = await db.student.create({
        data: { schoolId, admissionNumber: `CBTR/${runId}/x`, firstName: "Uche", lastName: "Outside", dateOfBirth: new Date("2012-01-01"), gender: "MALE" },
      });
      return { term, level, arm, subject, outsiderId: outsider.id };
    }, { timeoutMs: 120_000 });

    const at = { subjectId: base.subject.id, classLevelId: base.level.id };
    const approved = async (input: Parameters<QuestionBankService["create"]>[1]) =>
      (await bank.approve(owner, (await bank.create(owner, input, meta)).id, meta)).id;
    const mcq = (text: string, marks: number) =>
      approved({ ...at, topic: "Cells", type: "MULTIPLE_CHOICE", difficulty: "EASY", text, marks, answerGuide: null, options: ["Right", "Wrong", "Also wrong"].map((t, i) => ({ text: `${t} (${text})`, isCorrect: i === 0 })) });
    const questionIds = [await mcq("Q1", 2), await mcq("Q2", 3)];
    const theory = await approved({ ...at, topic: "Cells", type: "THEORY", difficulty: "HARD", text: "Draw a cell.", marks: 10, answerGuide: "Label it.", options: [] });
    const paper = await papers.create(owner, { ...at, termId: base.term.id, title: "Biology CBT", durationMinutes: 40, versionCount: 2 }, meta);
    await papers.save(owner, paper.id, {
      title: "Biology CBT", durationMinutes: 40, instructions: null, componentId: null, versionCount: 2,
      sections: [{ title: "A", questionIds }, { title: "B", questionIds: [theory] }],
    }, meta);
    await papers.finalise(owner, paper.id, meta);
    S = { schoolId, owner, paperId: paper.id, armId: base.arm.id, outsiderId: base.outsiderId };
  }, 180_000);

  afterAll(async () => {
    if (!S) return;
    await basePrisma.school.update({ where: { id: S.schoolId }, data: { deletionStartedAt: new Date() } }).catch(() => undefined);
    await withTenant(S.schoolId, (db) => db.cbtAttempt.deleteMany({})).catch(() => undefined);
    await basePrisma.school.delete({ where: { id: S.schoolId } }).catch(() => undefined);
  });

  async function published() {
    const start = Date.now() + 24 * hour;
    const draft = await sittings.create(
      S.owner,
      { paperId: S.paperId, title: "Max batch", classArmIds: [S.armId], startsAt: new Date(start).toISOString(), windowEndsAt: new Date(start + hour).toISOString(), durationMinutes: 40 },
      { ipAddress: "127.0.0.1" },
    );
    await sittings.publish(S.owner, draft.id, meta);
    return draft.id;
  }
  const marksOf = (id: string) =>
    withTenant(S.schoolId, async (db) => new Map((await db.cbtCandidate.findMany({ where: { sittingId: id }, select: { studentId: true, theoryMark: true } })).map((c) => [c.studentId, c.theoryMark])));
  const audits = (id: string) => withTenant(S.schoolId, (db) => db.auditLog.count({ where: { entityId: id, action: "cbt-result.theory-marks" } }));

  it("saves 2,000 marks in one call, inside the transaction budget, with one audit row, and keeps every validation", async () => {
    const id = await published();
    const ids = [...(await marksOf(id)).keys()];
    expect(ids).toHaveLength(STUDENTS);

    const batch = ids.map((studentId, i) => ({ studentId, theoryMark: i % 11 })); // 0..10; the paper's on-paper total is 10
    expect(saveCbtTheoryMarksSchema.safeParse({ marks: batch }).success).toBe(true);
    expect(saveCbtTheoryMarksSchema.safeParse({ marks: [...batch, { studentId: ids[0], theoryMark: 1 }] }).success).toBe(false); // 2,001

    const t0 = Date.now();
    const res = await results.saveTheoryMarks(S.owner, id, { marks: batch }, meta);
    expect(Date.now() - t0).toBeLessThan(5_000); // Prisma's interactive-transaction default
    const after = await marksOf(id);
    for (const [i, studentId] of ids.entries()) expect(after.get(studentId)).toBe(i % 11);
    expect(res.rows).toHaveLength(STUDENTS);
    expect(await audits(id)).toBe(1);

    // One bad row refuses the whole batch: nothing changes, nothing is audited.
    const bad = batch.map((m, i) => (i === 1_999 ? { ...m, theoryMark: 11 } : { ...m, theoryMark: 0 }));
    await expect(results.saveTheoryMarks(S.owner, id, { marks: bad }, meta)).rejects.toBeInstanceOf(ValidationError);
    await expect(results.saveTheoryMarks(S.owner, id, { marks: [...batch.slice(0, 1_999), { studentId: S.outsiderId, theoryMark: 1 }] }, meta)).rejects.toBeInstanceOf(ValidationError);
    expect(await marksOf(id)).toEqual(after);
    expect(await audits(id)).toBe(1);

    // A later full batch of nulls clears every mark, again in one audited call.
    await results.saveTheoryMarks(S.owner, id, { marks: ids.map((studentId) => ({ studentId, theoryMark: null })) }, meta);
    expect([...(await marksOf(id)).values()].every((m) => m === null)).toBe(true);
    expect(await audits(id)).toBe(2);
  }, 120_000);
});
