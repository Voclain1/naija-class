import { basePrisma, withTenant } from "@school-kit/db";
import type { GradingChangeProposal } from "@school-kit/types";

import { AggregationService } from "../assessment/aggregation.service";
import { AuthService } from "../auth/auth.service";
import { GradingService } from "../grading/grading.service";
import { AcademicChangesService } from "./academic-changes.service";

// Shared fixtures for the academic-change integration specs. Not a spec itself.

import { deleteSchoolRows } from "../platform-admin/school-deletion";

export const PASSWORD = "Correct-Horse-9";
export const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };
export type Ctx = { sessionId: string; userId: string; schoolId: string };

let phoneCounter = 0;
export function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 1_000_000_00).toString().padStart(8, "0");
  return `+23486${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

export function makeHarness() {
  const runId = Math.random().toString(36).slice(2, 8);
  const authService = new AuthService();
  const aggregation = new AggregationService();
  const service = new AcademicChangesService(aggregation);
  const grading = new GradingService(service);
  const schools = new Set<string>();
  let counter = 0;

  async function cleanup() {
    // The platform's own school-deletion routine: it removes every row the school
    // owns (immutable boundary sets included, which only it may), so a test run
    // leaves no orphans behind.
    for (const id of schools) {
      await basePrisma
        .$transaction(
          async (tx) => {
            await tx.$executeRaw`SELECT set_config('app.current_school_id', ${id}, true)`;
            await deleteSchoolRows(tx, id);
          },
          { timeout: 60_000 },
        )
        .catch(() => undefined);
    }
    await basePrisma.$disconnect();
  }

  async function makeSchool(): Promise<{ schoolId: string; ctx: Ctx }> {
    counter += 1;
    const suffix = `${counter}`;
    const signed = await authService.signupOwner(
      {
        schoolName: `Flex ${suffix}`,
        schoolSlug: `flexr-${suffix}-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `owner-r-${suffix}-${runId}@example.test`,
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

  async function addTerm(schoolId: string, opts: { yearId?: string; seq?: number; name?: string; current?: boolean } = {}) {
    return withTenant(schoolId, async (db) => {
      const yearId =
        opts.yearId ??
        (
          await db.academicYear.create({
            data: { schoolId, label: `2031/${Math.random().toString(36).slice(2, 6)}`, startDate: new Date("2031-09-01"), endDate: new Date("2032-07-31"), isCurrent: true },
            select: { id: true },
          })
        ).id;
      const seq = opts.seq ?? 1;
      const term = await db.term.create({
        data: { schoolId, academicYearId: yearId, sequence: seq, name: opts.name ?? `Term ${seq}`, startDate: new Date(`2031-0${seq * 3}-01`), endDate: new Date(`2031-0${seq * 3}-28`), isCurrent: opts.current ?? seq === 1 },
        select: { id: true },
      });
      return { termId: term.id, yearId };
    });
  }

  // One score per column of the term's CURRENT columns, for the given students.
  async function addScores(schoolId: string, userId: string, termId: string, students = ["stu-a", "stu-b"], marks?: number[]) {
    return withTenant(schoolId, async (db) => {
      const term = await db.term.findUniqueOrThrow({ where: { id: termId }, select: { gradingRevisionId: true } });
      const scheme = await db.gradingScheme.findFirstOrThrow({ select: { currentRevisionId: true } });
      const comps = await db.gradingComponent.findMany({ where: { revisionId: term.gradingRevisionId ?? scheme.currentRevisionId }, orderBy: { orderIndex: "asc" }, select: { id: true, key: true, weight: true } });
      const termRow = await db.term.findUniqueOrThrow({ where: { id: termId }, select: { academicYearId: true } });
      for (const student of students) {
        let i = 0;
        let total = 0;
        for (const c of comps) {
          await db.assessmentScore.create({
            data: { schoolId, studentId: student, subjectId: "subj-1", termId, componentId: c.id, score: marks?.[i] ?? Math.floor(c.weight / 2), enteredBy: userId },
          });
          total += marks?.[i] ?? Math.floor(c.weight / 2);
          i += 1;
        }
        await db.assessment.upsert({
          where: { schoolId_studentId_subjectId_termId: { schoolId, studentId: student, subjectId: "subj-1", termId } },
          create: { schoolId, studentId: student, subjectId: "subj-1", termId, academicYearId: termRow.academicYearId, classArmId: "arm-1", totalScore: total, computedAt: new Date() },
          update: { totalScore: total },
        });
      }
      return comps;
    });
  }

  // A paper for the term's subject/level, linked to a column (default: the first of the term's columns).
  async function addPaper(schoolId: string, userId: string, termId: string, componentId: string | null, status: "DRAFT" | "FINAL" = "DRAFT") {
    return withTenant(schoolId, async (db) => {
      const tag = Math.random().toString(36).slice(2, 7);
      const subject = await db.subject.create({ data: { schoolId, name: `Maths ${tag}`, code: `m-${tag}` }, select: { id: true } });
      const level = await db.classLevel.create({ data: { schoolId, name: `L ${tag}`, code: `l-${tag}`, stage: "JSS", orderIndex: 99 }, select: { id: true } });
      const paper = await db.examPaper.create({
        data: { schoolId, subjectId: subject.id, classLevelId: level.id, termId, componentId, title: "Paper", durationMinutes: 60, createdBy: userId, status: "DRAFT" },
        select: { id: true },
      });
      if (status === "FINAL") {
        await db.examPaper.update({ where: { id: paper.id }, data: { status: "FINAL", finalisedBy: userId, finalisedAt: new Date() } });
      }
      return paper.id;
    });
  }

  const proposal = (baseRevisionId: string, extra: Partial<GradingChangeProposal> = {}): GradingChangeProposal => ({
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

  const exec = (ctx: Ctx, opId: string, token: string, more: Record<string, unknown> = {}) =>
    service.execute(ctx, opId, { confirmationToken: token, idempotencyKey: `idem-${Math.random().toString(36).slice(2)}`, ...more } as never, reqCtx);

  // Preview and execute with whatever the server demands for the preview.
  async function change(ctx: Ctx, p: GradingChangeProposal) {
    const preview = await service.preview(ctx, p);
    if (!preview.executable) throw new Error(`blocked: ${JSON.stringify(preview.impact.blockers)}`);
    const c = preview.confirmation;
    const op = await exec(ctx, preview.operationId, preview.confirmationToken, {
      acknowledgedConsequences: c.acknowledgementRequired ? true : undefined,
      typedPhrase: c.typedPhrase ?? undefined,
      reason: c.reasonRequired ? "test change" : undefined,
      currentPassword: c.reauthenticationRequired ? PASSWORD : undefined,
    });
    return { preview, op };
  }

  async function restore(ctx: Ctx, snapshotId: string) {
    const rp = await service.previewRestore(ctx, snapshotId);
    const c = rp.confirmation;
    return {
      rp,
      run: () =>
        exec(ctx, rp.operationId, rp.confirmationToken, {
          acknowledgedConsequences: true,
          typedPhrase: c.typedPhrase ?? undefined,
          reason: c.reasonRequired ? "test restore" : undefined,
          currentPassword: c.reauthenticationRequired ? PASSWORD : undefined,
        }),
    };
  }

  return { runId, service, grading, aggregation, makeSchool, addTerm, addScores, addPaper, proposal, exec, change, restore, cleanup };
}
