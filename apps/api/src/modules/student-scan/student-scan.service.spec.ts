import type { ConfigService } from "@nestjs/config";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { AiCallRequest, AiCallResult, AnthropicPort } from "@school-kit/ai";
import { basePrisma, withTenant } from "@school-kit/db";
import { commitScanSchema, scanReviewStatsSchema } from "@school-kit/types";

import { AiGenerationService } from "../../common/ai/ai-generation.service.js";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { SCAN_ROWS_KEEP_HOURS, ScanRowsSweeperService } from "./scan-rows-sweeper.service.js";
import { StudentScanService } from "./student-scan.service.js";

// Integration suite against real Postgres, with the Anthropic side faked.
//
// What this suite is actually for, in priority order:
//   1. THE HUMAN GATE (D4). An extraction must not create a single Student
//      row. That is the feature's central promise and the one a future
//      refactor could most plausibly break while everything still "works".
//   2. THE IMAGE IS NEVER PERSISTED (D3). Asserted structurally, because
//      "we didn't write it anywhere" is otherwise only ever true by
//      inspection.
//   3. Provenance (aiExtracted) and the commit's re-validation of rows the
//      client has been editing.

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

function extraction(rows: unknown[], pageNotes: string | null = null) {
  return JSON.stringify({ rows, pageNotes });
}

function row(over: Record<string, unknown> = {}) {
  return {
    admissionNumber: "SK/2026/001",
    firstName: "Chukwuemeka",
    middleName: null,
    lastName: "Okafor",
    dateOfBirth: "2015-03-04",
    gender: "MALE",
    classArm: null,
    guardianName: null,
    guardianPhone: null,
    unreadableFields: [],
    ...over,
  };
}

class FakePort implements AnthropicPort {
  calls: AiCallRequest[] = [];
  text = extraction([row()]);
  behaviour: "ok" | "throw" | "badJson" = "ok";

  async create(req: AiCallRequest): Promise<AiCallResult> {
    this.calls.push(req);
    if (this.behaviour === "throw") throw new Error("simulated upstream failure");
    return {
      text: this.behaviour === "badJson" ? "Sorry, I can't read that." : this.text,
      inputTokens: 5_600,
      outputTokens: 300,
      stopReason: "end_turn",
    };
  }
}

const configStub = () => ({ get: () => undefined }) as unknown as ConfigService;

const runId = Math.random().toString(36).slice(2, 8);
let schoolId: string;
let userId: string;
let authCtx: AuthContext;
const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };

describe("StudentScanService", () => {
  let port: FakePort;
  let service: StudentScanService;

  beforeEach(async () => {
    port = new FakePort();
    service = new StudentScanService(new AiGenerationService(configStub(), port));

    if (schoolId) {
      // Each test starts from an empty roster so admission-number collisions
      // between tests cannot masquerade as the behaviour under test.
      await withTenant(schoolId, async (db) => {
        await db.enrollment.deleteMany({ where: { schoolId } });
        await db.student.deleteMany({ where: { schoolId } });
        await db.importJob.deleteMany({ where: { schoolId } });
        // The ledger and budget counter reset too, so a test can assert on
        // "the generation this test caused" rather than on a running total
        // that depends on which tests ran before it.
        await db.aIGeneration.deleteMany({ where: { schoolId } });
        await db.aIBudgetPeriod.deleteMany({ where: { schoolId } });
        await db.auditLog.deleteMany({ where: { schoolId } });
      });
      return;
    }

    const school = await basePrisma.school.create({
      data: {
        name: `Scan ${runId}`,
        slug: `scan-${runId}`,
        aiMonthlyTokenBudget: 5_000_000,
        // Explicit: School.aiEnabled defaults FALSE, and every extraction
        // here goes through reserve(), which throws DISABLED_SCHOOL when it
        // is off. AI being on is a precondition of what this suite tests.
        aiEnabled: true,
        // Smart Import's own switch (2026-10-11), off by default. On here for
        // the same reason; the off case has its own tests below.
        smartImportEnabled: true,
        // The beta's first-use agreement (2026-10-24); its own tests below.
        smartImportConsentAt: new Date(),
      },
      select: { id: true },
    });
    schoolId = school.id;

    await withTenant(schoolId, async (db) => {
      const user = await db.user.create({
        data: { schoolId, email: `scan-${runId}@t.test`, firstName: "Scan", lastName: "Admin" },
        select: { id: true },
      });
      userId = user.id;

      // A REAL admin grant, not a stubbed authCtx. assertUserActiveAndHasOneOf
      // re-reads the user and their role rows from the database on every call
      // (CLAUDE.md: "never trust the JWT subject alone for mutations"), so a
      // hand-built context with roles: ["admin"] on it proves nothing — the
      // service never looks at that field. Seeding the grant is what makes
      // these tests exercise the same authorisation path production does.
      const role = await db.role.findFirst({
        where: { key: "admin", isSystem: true },
        select: { id: true },
      });
      if (!role) throw new Error("system `admin` role missing — run `pnpm db:seed`");
      await db.userRole.create({ data: { userId, roleId: role.id } });
    });

    authCtx = { schoolId, userId } as unknown as AuthContext;
  });

  afterAll(async () => {
    if (!schoolId) return;
    await withTenant(schoolId, async (db) => {
      await db.enrollment.deleteMany({ where: { schoolId } });
      await db.student.deleteMany({ where: { schoolId } });
      await db.importJob.deleteMany({ where: { schoolId } });
      await db.auditLog.deleteMany({ where: { schoolId } });
      await db.aIGeneration.deleteMany({ where: { schoolId } });
      await db.aIBudgetPeriod.deleteMany({ where: { schoolId } });
    });
    await basePrisma.school.delete({ where: { id: schoolId } }).catch(() => undefined);
  });

  const upload = (buffer = PNG_1x1) => ({
    buffer,
    originalname: "register.png",
    size: buffer.length,
    mimetype: "image/png",
  });

  // -------------------------------------------------------------------------
  // D4 — the human gate.
  // -------------------------------------------------------------------------
  it("creates NO student rows when extracting — only a draft job", async () => {
    port.text = extraction([row(), row({ admissionNumber: "SK/2026/002", firstName: "Adaeze" })]);

    const result = await service.extractFromImage(authCtx, upload(), reqCtx);

    expect(result.rows).toHaveLength(2);

    // The assertion the whole feature rests on. If a future refactor ever
    // "helpfully" commits high-confidence rows automatically, this fails.
    const students = await withTenant(schoolId, (db) => db.student.count({ where: { schoolId } }));
    expect(students).toBe(0);

    const job = await withTenant(schoolId, (db) =>
      db.importJob.findUnique({ where: { id: result.jobId } }),
    );
    expect(job?.type).toBe("STUDENTS_SCAN");
    expect(job?.status).toBe("READY");
    expect(job?.committedRows).toBe(0);
  });

  // -------------------------------------------------------------------------
  // D3 — the image is never persisted.
  // -------------------------------------------------------------------------
  it("stores no reference to the captured image anywhere on the job", async () => {
    const result = await service.extractFromImage(authCtx, upload(), reqCtx);

    const job = await withTenant(schoolId, (db) =>
      db.importJob.findUnique({ where: { id: result.jobId } }),
    );

    // No storage key, no path, no data URI. A CSV import job points at its
    // source object here; a scan has nothing to point at, by design.
    expect(job?.sourceFileUrl).toBe("");
    expect(job?.errorReportUrl).toBeNull();

    // And the base64 payload must not have leaked into the preview snapshot,
    // which IS persisted. Serialising the whole row and searching it catches
    // the payload wherever it might have been tucked.
    const serialised = JSON.stringify(job);
    expect(serialised).not.toContain(PNG_1x1.toString("base64"));
  });

  it("keeps extracted PII out of the audit log", async () => {
    port.text = extraction([row({ firstName: "Chukwuemeka", guardianPhone: "08031234567" })]);
    const result = await service.extractFromImage(authCtx, upload(), reqCtx);

    const audits = await withTenant(schoolId, (db) =>
      db.auditLog.findMany({ where: { schoolId, entityId: result.jobId } }),
    );
    const serialised = JSON.stringify(audits);

    // Audit rows are read by a wider audience than the review screen. Counts
    // answer "who scanned what, when" without copying a page of children's
    // details into a second place.
    expect(serialised).not.toContain("Chukwuemeka");
    expect(serialised).not.toContain("08031234567");
    expect(serialised).not.toContain("SK/2026/001");
    expect(audits.some((a) => a.action === "student.scan")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // The AI call itself.
  // -------------------------------------------------------------------------
  it("sends the image to the model and writes a ledger row", async () => {
    await service.extractFromImage(authCtx, upload(), reqCtx);

    expect(port.calls).toHaveLength(1);
    const call = port.calls[0];
    expect(call.images).toHaveLength(1);
    expect(call.images?.[0].mediaType).toBe("image/png");
    expect(call.images?.[0].base64).toBe(PNG_1x1.toString("base64"));
    // Dimensions must be decoded, not defaulted — they are what the budget
    // reservation prices the image on.
    expect(call.images?.[0].widthPx).toBe(1);
    expect(call.images?.[0].heightPx).toBe(1);

    const ledger = await withTenant(schoolId, (db) =>
      db.aIGeneration.findMany({ where: { schoolId } }),
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0].promptName).toBe("student-list-extraction");
    expect(ledger[0].success).toBe(true);
  });

  // -------------------------------------------------------------------------
  // The school's own switch (2026-10-11).
  // -------------------------------------------------------------------------
  describe("with Smart Import switched off for the school", () => {
    const setSwitch = (on: boolean) =>
      basePrisma.school.update({ where: { id: schoolId }, data: { smartImportEnabled: on } });

    it("refuses to read the register, before the image reaches the model", async () => {
      await setSwitch(false);
      try {
        port.text = extraction([row()]);
        await expect(service.extractFromImage(authCtx, upload(), reqCtx)).rejects.toMatchObject({
          code: "SMART_IMPORT_DISABLED",
          httpStatus: 403,
        });
        expect(port.calls).toHaveLength(0);
        const jobs = await withTenant(schoolId, (db) => db.importJob.count({ where: { schoolId } }));
        expect(jobs).toBe(0);
      } finally {
        await setSwitch(true);
      }
    });

    it("says why the camera is not offered", async () => {
      await expect(service.availability(authCtx)).resolves.toMatchObject({ available: true, reason: null });
      await setSwitch(false);
      try {
        await expect(service.availability(authCtx)).resolves.toMatchObject({ available: false, reason: "NOT_ENABLED" });
        // AI being off is the first thing to say: switching Smart Import on
        // would not help.
        await basePrisma.school.update({ where: { id: schoolId }, data: { aiEnabled: false } });
        await expect(service.availability(authCtx)).resolves.toMatchObject({ available: false, reason: "AI_UNAVAILABLE" });
      } finally {
        await basePrisma.school.update({ where: { id: schoolId }, data: { aiEnabled: true } });
        await setSwitch(true);
      }
    });
  });

  it("rejects a payload whose bytes are not an image, before spending anything", async () => {
    const pdf = Buffer.from("%PDF-1.7 not really a photo");
    await expect(
      service.extractFromImage(authCtx, { ...upload(pdf), mimetype: "image/jpeg" }, reqCtx),
    ).rejects.toThrow(/not a JPEG, PNG or WebP/i);

    // The declared Content-Type said image/jpeg. Trusting it would have sent
    // a PDF to a third party and burned the school's budget on a guaranteed
    // failure.
    expect(port.calls).toHaveLength(0);
  });

  it("surfaces an unreadable extraction as an error rather than an empty draft", async () => {
    port.behaviour = "badJson";
    await expect(service.extractFromImage(authCtx, upload(), reqCtx)).rejects.toThrow();

    const jobs = await withTenant(schoolId, (db) => db.importJob.count({ where: { schoolId } }));
    expect(jobs).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Commit — D4's gate in the other direction.
  // -------------------------------------------------------------------------
  it("commits the ADMIN's corrected rows, not the model's extraction", async () => {
    // The model misread the surname; the admin fixed it in the grid. What
    // reaches the database must be the correction.
    port.text = extraction([row({ lastName: "Okafo" })]);
    const { jobId } = await service.extractFromImage(authCtx, upload(), reqCtx);

    const result = await service.commitScan(
      authCtx,
      jobId,
      {
        checked: true,
        rows: [
          {
            rowNumber: 1,
            admissionNumber: "SK/2026/001",
            firstName: "Chukwuemeka",
            lastName: "Okafor",
            dateOfBirth: "2015-03-04",
            gender: "MALE",
          },
        ],
      },
      reqCtx,
    );

    expect(result.committedRows).toBe(1);
    const student = await withTenant(schoolId, (db) =>
      db.student.findFirst({ where: { schoolId } }),
    );
    expect(student?.lastName).toBe("Okafor");
    // Provenance: cheap now, impossible to retrofit later.
    expect(student?.aiExtracted).toBe(true);
    // And the calendar date must survive the string -> Date conversion
    // without drifting a day in either direction.
    expect(student?.dateOfBirth?.toISOString().slice(0, 10)).toBe("2015-03-04");
  });

  it("auto-enrol: a scanned class with no target term enrols into the current term", async () => {
    // Structure for this school (created once; other tests never name a class).
    const { termId, armId } = await withTenant(schoolId, async (db) => {
      const existing = await db.term.findFirst({ where: { schoolId, isCurrent: true }, select: { id: true } });
      const arm = await db.classArm.findFirst({ where: { schoolId }, select: { id: true } });
      if (existing && arm) return { termId: existing.id, armId: arm.id };
      const year = await db.academicYear.create({
        data: { schoolId, label: `2026/2027-${runId}`, startDate: new Date("2026-09-01"), endDate: new Date("2027-07-31"), isCurrent: true },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15"), isCurrent: true },
        select: { id: true },
      });
      const level = await db.classLevel.create({
        data: { schoolId, name: "JSS 1", code: `jss1-${runId}`, orderIndex: 1, stage: "JSS" },
        select: { id: true },
      });
      const createdArm = await db.classArm.create({
        data: { schoolId, classLevelId: level.id, name: "JSS 1A", code: `jss1a-${runId}` },
        select: { id: true },
      });
      return { termId: term.id, armId: createdArm.id };
    });

    const { jobId } = await service.extractFromImage(authCtx, upload(), reqCtx);
    const result = await service.commitScan(
      authCtx,
      jobId,
      {
        checked: true,
        // No targetTermId — exactly what the scan screen sends.
        rows: [
          { rowNumber: 1, admissionNumber: "SK/2026/AUTO", firstName: "Ada", lastName: "Eze", dateOfBirth: "2015-03-04", gender: "FEMALE", classArm: "JSS 1A" },
          { rowNumber: 2, admissionNumber: "SK/2026/LATER", firstName: "Bola", lastName: "Ade", dateOfBirth: "2015-04-05", gender: "FEMALE" },
        ],
      },
      reqCtx,
    );

    expect(result.committedRows).toBe(2);
    expect(result.notEnrolledRows).toBe(1);
    const enrollments = await withTenant(schoolId, (db) =>
      db.enrollment.findMany({ where: { schoolId }, select: { termId: true, classArmId: true, status: true } }),
    );
    expect(enrollments).toEqual([{ termId, classArmId: armId, status: "ENROLLED" }]);
  });

  it("refuses a batch with duplicate admission numbers and names both rows", async () => {
    const { jobId } = await service.extractFromImage(authCtx, upload(), reqCtx);

    await expect(
      service.commitScan(
        authCtx,
        jobId,
        {
          checked: true,
          rows: [
            { rowNumber: 1, admissionNumber: "SK/2026/009", firstName: "A", lastName: "B", dateOfBirth: "2015-01-01", gender: "MALE" },
            { rowNumber: 5, admissionNumber: "SK/2026/009", firstName: "C", lastName: "D", dateOfBirth: "2015-01-01", gender: "FEMALE" },
          ],
        },
        reqCtx,
      ),
    ).rejects.toThrow(/share an admission number/i);

    // Nothing partially written: the admin fixes the grid and resubmits.
    const students = await withTenant(schoolId, (db) => db.student.count({ where: { schoolId } }));
    expect(students).toBe(0);
  });

  it("commits good rows and reports bad ones rather than losing the page", async () => {
    const { jobId } = await service.extractFromImage(authCtx, upload(), reqCtx);
    await withTenant(schoolId, (db) =>
      db.student.create({
        data: {
          schoolId,
          admissionNumber: "SK/2026/TAKEN",
          firstName: "Existing",
          lastName: "Student",
          dateOfBirth: new Date(Date.UTC(2014, 0, 1)),
          gender: "FEMALE",
        },
      }),
    );

    const result = await service.commitScan(
      authCtx,
      jobId,
      {
        checked: true,
        rows: [
          { rowNumber: 1, admissionNumber: "SK/2026/NEW", firstName: "Ngozi", lastName: "Eze", dateOfBirth: "2015-02-02", gender: "FEMALE" },
          { rowNumber: 2, admissionNumber: "SK/2026/TAKEN", firstName: "Clash", lastName: "Row", dateOfBirth: "2015-03-03", gender: "MALE" },
        ],
      },
      reqCtx,
    );

    // An admin who has just reviewed forty rows should not lose thirty-nine
    // of them to one collision.
    expect(result.committedRows).toBe(1);
    expect(result.failedRows).toHaveLength(1);
    expect(result.failedRows[0].rowNumber).toBe(2);
  });

  // Admission numbers slice 2 (docs/modules/admission-numbers.md): a blank
  // number on a reviewed row is SchoolKit's to give on automatic numbering,
  // and a failed row for a school that types its numbers.
  it("numbers blank rows on automatic numbering, and reports them for a school that types its numbers", async () => {
    const blankRows = [
      { rowNumber: 1, admissionNumber: "", firstName: "Ngozi", lastName: "Eze", dateOfBirth: "2015-02-02", gender: "FEMALE" as const },
      { rowNumber: 2, firstName: "Tunde", lastName: "Bello", dateOfBirth: "2015-03-03", gender: "MALE" as const },
    ];

    const manual = await service.extractFromImage(authCtx, upload(), reqCtx);
    const refused = await service.commitScan(authCtx, manual.jobId, { rows: blankRows, checked: true }, reqCtx);
    expect(refused.committedRows).toBe(0);
    expect(refused.failedRows.map((r) => r.field)).toEqual(["admissionNumber", "admissionNumber"]);

    await basePrisma.school.update({
      where: { id: schoolId },
      data: { admissionNumberMode: "AUTO", admissionNumberFormat: "SCAN/{NNN}", admissionNumberOrder: "SCHOOL" },
    });
    try {
      const auto = await service.extractFromImage(authCtx, upload(), reqCtx);
      const result = await service.commitScan(authCtx, auto.jobId, { rows: blankRows, checked: true }, reqCtx);
      expect(result.committedRows).toBe(2);
      const numbers = await withTenant(schoolId, (db) =>
        db.student.findMany({ orderBy: { admissionNumber: "asc" }, select: { admissionNumber: true } }),
      );
      expect(numbers.map((n) => n.admissionNumber)).toEqual(["SCAN/001", "SCAN/002"]);
    } finally {
      await basePrisma.school.update({
        where: { id: schoolId },
        data: { admissionNumberMode: "MANUAL", admissionNumberFormat: null },
      });
      await withTenant(schoolId, (db) => db.admissionNumberCounter.deleteMany({ where: { schoolId } }));
    }
  });

  it("under PLAN_ENFORCEMENT=enforce, refuses a page that would pass the plan's cap, committing none of it", async () => {
    const { jobId } = await service.extractFromImage(authCtx, upload(), reqCtx);
    const rows = [
      { rowNumber: 1, admissionNumber: "SK/2026/CAP1", firstName: "One", lastName: "Cap", dateOfBirth: "2015-04-04", gender: "MALE" as const },
      { rowNumber: 2, admissionNumber: "SK/2026/CAP2", firstName: "Two", lastName: "Cap", dateOfBirth: "2015-05-05", gender: "FEMALE" as const },
    ];
    await basePrisma.school.update({ where: { id: schoolId }, data: { studentCapOverride: 1 } });
    const saved = process.env.PLAN_ENFORCEMENT;
    process.env.PLAN_ENFORCEMENT = "enforce";
    try {
      await expect(service.commitScan(authCtx, jobId, { rows, checked: true }, reqCtx)).rejects.toMatchObject({
        code: "PLAN_STUDENT_LIMIT",
      });
      expect(await withTenant(schoolId, (db) => db.student.count({ where: { schoolId } }))).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.PLAN_ENFORCEMENT;
      else process.env.PLAN_ENFORCEMENT = saved;
      await basePrisma.school.update({ where: { id: schoolId }, data: { studentCapOverride: null } });
    }
  });

  it("refuses to commit the same scan twice", async () => {
    const { jobId } = await service.extractFromImage(authCtx, upload(), reqCtx);
    const rows = [
      { rowNumber: 1, admissionNumber: "SK/2026/ONCE", firstName: "One", lastName: "Time", dateOfBirth: "2015-04-04", gender: "MALE" as const },
    ];

    await service.commitScan(authCtx, jobId, { rows, checked: true }, reqCtx);
    await expect(service.commitScan(authCtx, jobId, { rows, checked: true }, reqCtx)).rejects.toThrow(
      /already been committed/i,
    );

    const students = await withTenant(schoolId, (db) => db.student.count({ where: { schoolId } }));
    expect(students).toBe(1);
  });

  it("refuses to commit a CSV import job through the scan endpoint", async () => {
    // The mirror of the guard added to ImportsService.triggerCommit. Both
    // directions have to be closed: a scan must not commit through the CSV
    // path (that would commit the model's rows, bypassing the human gate),
    // and a CSV job must not commit through this one (that would accept
    // client-supplied rows for a job that has a validated source file).
    const csvJobId = await withTenant(schoolId, async (db) => {
      const job = await db.importJob.create({
        data: {
          schoolId,
          type: "STUDENTS",
          status: "READY",
          sourceFileUrl: "schools/x/imports/y/source.csv",
          createdBy: userId,
        },
        select: { id: true },
      });
      return job.id;
    });

    await expect(
      service.commitScan(
        authCtx,
        csvJobId,
        {
          checked: true,
          rows: [
            { rowNumber: 1, admissionNumber: "SK/X", firstName: "A", lastName: "B", dateOfBirth: "2015-01-01", gender: "MALE" },
          ],
        },
        reqCtx,
      ),
    ).rejects.toThrow(/not a scan/i);
  });
  // -------------------------------------------------------------------------
  // The beta (2026-10-24): first-use agreement, and counts at save.
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // What is kept (owner, 2026-11-12): the rows the model read are deleted the
  // moment the import is saved, and unsaved scans are cleared after a day.
  // -------------------------------------------------------------------------
  describe("the rows the model read", () => {
    const READ = ["Okafo", "Ngozi", "08031234567", "Mrs Bello"];
    const snapshot = (jobId: string) =>
      withTenant(schoolId, (db) => db.importJob.findUnique({ where: { id: jobId }, select: { previewSnapshot: true, scanReview: true, status: true } }));
    const scanTwo = async () => {
      port.text = extraction([
        row({ lastName: "Okafo", guardianName: "Mrs Bello", guardianPhone: "08031234567" }),
        row({ admissionNumber: "SK/2026/078", firstName: "Ngozi" }),
      ]);
      return (await service.extractFromImage(authCtx, upload(), reqCtx)).jobId;
    };

    it("are held only until the import is saved, then deleted; the counts stay", async () => {
      const jobId = await scanTwo();
      // Held while the admin reviews: the counts at save are worked out from them.
      expect(JSON.stringify((await snapshot(jobId))?.previewSnapshot)).toContain("Okafo");

      await service.commitScan(
        authCtx,
        jobId,
        { checked: true, rows: [{ rowNumber: 1, admissionNumber: "SK/2026/401", firstName: "Chukwuemeka", lastName: "Okafor", dateOfBirth: "2015-03-04", gender: "MALE" }] },
        reqCtx,
      );

      const job = await snapshot(jobId);
      expect(job?.status).toBe("COMPLETED");
      expect(job?.previewSnapshot).toBeNull();
      // Including the removed row and the guardian's phone, which no saved record holds.
      const everything = JSON.stringify(await withTenant(schoolId, (db) => db.importJob.findUnique({ where: { id: jobId } })));
      for (const value of READ) expect(everything).not.toContain(value);
      // The counts were worked out before the rows went.
      expect(scanReviewStatsSchema.parse(job?.scanReview).review).toMatchObject({ rowsKept: 1, rowsRemoved: 1 });
      // The saved record is the admin's, untouched by the clearing.
      const saved = await withTenant(schoolId, (db) => db.student.findMany({ where: { schoolId }, select: { lastName: true } }));
      expect(saved).toEqual([{ lastName: "Okafor" }]);
    });

    it("are cleared from an unsaved scan after a day, not before; other schools' scans and CSV imports are left alone", async () => {
      const sweeper = new ScanRowsSweeperService();
      const fresh = await scanTwo();
      const stale = await scanTwo();
      const now = new Date();
      await withTenant(schoolId, (db) =>
        db.importJob.update({ where: { id: stale }, data: { createdAt: new Date(now.getTime() - (SCAN_ROWS_KEEP_HOURS * 60 + 1) * 60_000) } }),
      );
      // A saved scan whose rows are still there (saved before this change, or a final write that failed).
      const finished = await scanTwo();
      await withTenant(schoolId, (db) => db.importJob.update({ where: { id: finished }, data: { status: "COMPLETED" } }));
      // A CSV import's preview is not a scan and is not touched.
      const csv = await withTenant(schoolId, (db) =>
        db.importJob.create({
          data: { schoolId, type: "STUDENTS", status: "READY", sourceFileUrl: "x.csv", createdBy: userId, createdAt: new Date(now.getTime() - 48 * 3_600_000), previewSnapshot: { good: [{ rowNumber: 1, parsedRow: { firstName: "Csv" } }], bad: [] } },
          select: { id: true },
        }),
      );

      expect(await sweeper.sweep(now)).toBeGreaterThanOrEqual(2);

      expect((await snapshot(stale))?.previewSnapshot).toBeNull();
      expect((await snapshot(finished))?.previewSnapshot).toBeNull();
      // Under a day old and not saved: the admin may still be checking it.
      expect(JSON.stringify((await snapshot(fresh))?.previewSnapshot)).toContain("Okafo");
      expect((await snapshot(stale))?.status).toBe("READY");
      expect(JSON.stringify((await snapshot(csv.id))?.previewSnapshot)).toContain("Csv");
      // Idempotent: nothing left to clear here.
      await sweeper.sweep(now);
      expect(JSON.stringify((await snapshot(fresh))?.previewSnapshot)).toContain("Okafo");
    });
  });

  describe("the beta", () => {
    const clearConsent = () =>
      basePrisma.school.update({ where: { id: schoolId }, data: { smartImportConsentAt: null, smartImportConsentBy: null } });

    it("refuses to read a register until the school has agreed, before the image reaches the model", async () => {
      await clearConsent();
      try {
        port.calls.length = 0;
        await expect(service.extractFromImage(authCtx, upload(), reqCtx)).rejects.toMatchObject({
          code: "SMART_IMPORT_CONSENT_REQUIRED",
          httpStatus: 403,
        });
        expect(port.calls).toHaveLength(0);
        await expect(service.availability(authCtx)).resolves.toMatchObject({ available: true, consent: null });
      } finally {
        await basePrisma.school.update({ where: { id: schoolId }, data: { smartImportConsentAt: new Date() } });
      }
    });

    it("records who agreed and when, once, and audits it", async () => {
      await clearConsent();
      const first = await service.recordConsent(authCtx, reqCtx);
      expect(first.byName).toBe("Scan Admin");
      const again = await service.recordConsent(authCtx, reqCtx);
      expect(again.at).toBe(first.at);
      const audits = await withTenant(schoolId, (db) =>
        db.auditLog.count({ where: { schoolId, action: "student.scan.consent" } }),
      );
      expect(audits).toBe(1);
      await expect(service.availability(authCtx)).resolves.toMatchObject({ consent: { at: first.at, byName: "Scan Admin" } });
    });

    it("refuses a save without the checked tick (the schema), and stores counts, not text, with one", async () => {
      expect(commitScanSchema.safeParse({ rows: [{ rowNumber: 1, firstName: "A", lastName: "B", dateOfBirth: "2015-01-01", gender: "MALE" }] }).success).toBe(false);

      port.text = extraction([row({ lastName: "Okafo" }), row({ admissionNumber: "SK/2026/077", firstName: "Ngozi" })]);
      const { jobId } = await service.extractFromImage(authCtx, upload(), reqCtx);
      await service.commitScan(
        authCtx,
        jobId,
        {
          checked: true,
          rating: "SOME_MISTAKES",
          rows: [{ rowNumber: 1, admissionNumber: "SK/2026/301", firstName: "Chukwuemeka", lastName: "Okafor", dateOfBirth: "2015-03-04", gender: "MALE" }],
        },
        reqCtx,
      );
      const job = await withTenant(schoolId, (db) => db.importJob.findUnique({ where: { id: jobId }, select: { scanReview: true } }));
      const stats = scanReviewStatsSchema.parse(job?.scanReview);
      expect(stats.rowsRead).toBe(2);
      expect(stats.readSeconds).toBeGreaterThanOrEqual(0);
      expect(stats.review).toMatchObject({ rowsKept: 1, rowsRemoved: 1, rating: "SOME_MISTAKES" });
      expect(stats.review?.fields.lastName.changed).toBe(1);
      const text = JSON.stringify(job?.scanReview);
      for (const value of ["Okafor", "Okafo", "Ngozi", "Chukwuemeka", "SK/2026"]) expect(text).not.toContain(value);
    });
  });
});
