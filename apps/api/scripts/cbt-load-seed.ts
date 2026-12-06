// Online exams — seeds a FICTIONAL school for the CBT load qualification
// (docs/runbooks/cbt-go-live.md §Load qualification, issue #590).
//
//   pnpm --filter @school-kit/api cbt:load-seed -- --students 500 [--questions 40] [--versions 4]
//   pnpm --filter @school-kit/api cbt:load-seed -- --cleanup <slug>
//
// It creates ONE new school (slug `cbtload-<random>`), one class arm with N
// invented students ("Candidate 001 Loadtest"), a FINAL paper of invented
// multiple-choice questions, and a PUBLISHED sitting that has just started.
// It prints the slug and both codes as JSON for `pnpm cbt:load-test`.
//
// Safety:
//   * It only ever creates; the one delete is `--cleanup`, which refuses any
//     slug that does not start with `cbtload-`.
//   * Nothing here touches an existing school, and no real name, phone or
//     email is used (fictional-data rule, docs/modules/assistant-ai-governance.md).
//   * Against a database that is not local it refuses to run without
//     `--allow-remote`, so a stray DATABASE_URL cannot seed production by accident.

import { parseArgs } from "node:util";

// A one-off operator tool for a school it creates itself: `schools` has no RLS and the delete is the
// platform-admin path's own pattern. Tenant data goes through withTenant.
// eslint-disable-next-line no-restricted-imports
import { basePrisma, withTenant } from "@school-kit/db";

import { AiGenerationService } from "../src/common/ai/ai-generation.service.js";
import { EmbeddingService } from "../src/common/embeddings/embedding.service.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import { CbtSittingsService } from "../src/modules/cbt/cbt-sittings.service.js";
import { CurriculumRetrievalService } from "../src/modules/curriculum/curriculum-retrieval.service.js";
import { ExamPapersService } from "../src/modules/exam-papers/exam-papers.service.js";
import { QuestionBankService } from "../src/modules/question-bank/question-bank.service.js";

const { values } = parseArgs({
  options: {
    students: { type: "string", default: "500" },
    questions: { type: "string", default: "40" },
    versions: { type: "string", default: "4" },
    minutes: { type: "string", default: "60" },
    cleanup: { type: "string" },
    "allow-remote": { type: "boolean", default: false },
  },
});

const PREFIX = "cbtload-";
const meta = { ipAddress: "127.0.0.1" };
const configStub = { get: () => undefined } as never;

function assertLocalOrAllowed(): void {
  const url = process.env.DATABASE_URL ?? "";
  const local = /@(localhost|127\.0\.0\.1|postgres)(:|\/)/.test(url);
  if (!local && !values["allow-remote"]) {
    throw new Error("DATABASE_URL is not a local database. Repeat with --allow-remote only for the approved isolated test tenant.");
  }
}

async function cleanup(slug: string): Promise<void> {
  if (!slug.startsWith(PREFIX)) throw new Error(`Refusing to delete "${slug}": only ${PREFIX}* schools made by this script.`);
  const school = await basePrisma.school.findUnique({ where: { slug }, select: { id: true } });
  if (!school) throw new Error(`No school with slug ${slug}.`);
  await basePrisma.school.update({ where: { id: school.id }, data: { deletionStartedAt: new Date() } });
  // cbt_attempts → cbt_candidates is RESTRICT; clear attempts before the cascade.
  await withTenant(school.id, (db) => db.cbtAttempt.deleteMany({}));
  await basePrisma.school.delete({ where: { id: school.id } });
  console.info(JSON.stringify({ deleted: slug }));
}

async function seed(): Promise<void> {
  const studentCount = Number(values.students);
  const questionCount = Number(values.questions);
  const versionCount = Number(values.versions);
  if (!Number.isInteger(studentCount) || studentCount < 1 || studentCount > 2000) throw new Error("--students must be 1..2000");
  if (!Number.isInteger(questionCount) || questionCount < 1 || questionCount > 200) throw new Error("--questions must be 1..200");

  const runId = Math.random().toString(36).slice(2, 8);
  const slug = `${PREFIX}${runId}`;
  const bank = new QuestionBankService(
    new AiGenerationService(configStub, { create: async () => ({ text: "", inputTokens: 0, outputTokens: 0, stopReason: "end_turn" }) } as never),
    new CurriculumRetrievalService(new EmbeddingService(configStub)),
  );
  const papers = new ExamPapersService(bank);
  const sittings = new CbtSittingsService(bank);

  const signed = await new AuthService().signupOwner(
    {
      schoolName: `Fictional CBT load school ${runId}`,
      schoolSlug: slug,
      ownerFirstName: "Load",
      ownerLastName: "Tester",
      ownerEmail: `${slug}@example.test`,
      ownerPhone: `+23497${Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0")}`,
      password: `Lt-${Math.random().toString(36).slice(2)}-9Xz`,
      ndprConsent: true,
    },
    { ipAddress: "127.0.0.1", userAgent: "cbt-load-seed" },
  );
  const schoolId = signed.school.id;
  await basePrisma.school.update({ where: { id: schoolId }, data: { status: "ACTIVE", onboardingStep: 5 } });
  const owner = { sessionId: `seed-${runId}`, schoolId, userId: signed.user.id };

  const base = await withTenant(
    schoolId,
    async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId, label: `Y-${runId}`, startDate: new Date("2026-09-01"), endDate: new Date("2027-07-31") },
      });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2026-09-01"), endDate: new Date("2027-12-11") },
      });
      const level = await db.classLevel.findFirstOrThrow({ where: { schoolId }, orderBy: { orderIndex: "asc" } });
      const arm = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: "Load", code: `load-${runId}` } });
      const subject = await db.subject.create({ data: { schoolId, name: `Loadtest ${runId}`, code: `LT-${runId}` } });
      await db.student.createMany({
        data: Array.from({ length: studentCount }, (_, i) => ({
          schoolId,
          admissionNumber: `LOAD/${runId}/${String(i + 1).padStart(4, "0")}`,
          firstName: `Candidate${String(i + 1).padStart(4, "0")}`,
          lastName: "Loadtest",
          dateOfBirth: new Date("2012-01-01"),
          gender: i % 2 === 0 ? ("FEMALE" as const) : ("MALE" as const),
        })),
      });
      const students = await db.student.findMany({ where: { schoolId, admissionNumber: { startsWith: `LOAD/${runId}/` } }, select: { id: true } });
      await db.enrollment.createMany({
        data: students.map((s) => ({ schoolId, studentId: s.id, termId: term.id, academicYearId: year.id, classArmId: arm.id })),
      });
      return { term, level, arm, subject };
    },
    { timeoutMs: 120_000 },
  );

  const at = { subjectId: base.subject.id, classLevelId: base.level.id };
  const questionIds: string[] = [];
  for (let q = 1; q <= questionCount; q += 1) {
    const created = await bank.create(
      owner,
      {
        ...at,
        topic: "Invented load-test topic",
        type: "MULTIPLE_CHOICE",
        difficulty: "EASY",
        text: `Invented question ${q}: which option is correct?`,
        marks: 1,
        answerGuide: null,
        options: ["Alpha", "Bravo", "Charlie", "Delta"].map((t, i) => ({ text: `${t} (${q})`, isCorrect: i === q % 4 })),
      },
      meta,
    );
    questionIds.push((await bank.approve(owner, created.id, meta)).id);
  }
  const paper = await papers.create(owner, { ...at, termId: base.term.id, title: "Load paper", durationMinutes: Number(values.minutes), versionCount }, meta);
  await papers.save(
    owner,
    paper.id,
    { title: "Load paper", durationMinutes: Number(values.minutes), instructions: null, componentId: null, versionCount, sections: [{ title: "A", questionIds }] },
    meta,
  );
  await papers.finalise(owner, paper.id, meta);

  // Started a minute ago, open for a day: a load run begins immediately.
  const start = Date.now() - 60_000;
  const draft = await sittings.create(
    owner,
    {
      paperId: paper.id,
      title: "Load sitting",
      classArmIds: [base.arm.id],
      startsAt: new Date(start).toISOString(),
      windowEndsAt: new Date(start + 24 * 3_600_000).toISOString(),
      durationMinutes: Number(values.minutes),
    },
    meta,
  );
  await sittings.publish(owner, draft.id, meta);
  const sheet = await sittings.invigilatorSheet(owner, draft.id, meta);
  console.info(
    JSON.stringify({ slug, schoolId, sittingId: draft.id, accessCode: sheet.accessCode, unlockCode: sheet.unlockCode, students: studentCount, questions: questionCount }),
  );
}

async function main(): Promise<void> {
  assertLocalOrAllowed();
  if (values.cleanup) await cleanup(values.cleanup);
  else await seed();
}

void main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(() => basePrisma.$disconnect());
