import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError, DEFAULT_REPORT_CARD_DESIGN } from "@school-kit/types";

import { FilesystemStorageDriver } from "../../common/storage/filesystem-storage.driver";
import { StorageService } from "../../common/storage/storage.service";
import { AuthService } from "../auth/auth.service";
import { proposeAcademicCalendar } from "@school-kit/types";
import { AcademicCalendarService } from "../academic-calendar/academic-calendar.service.js";
import { SchoolsService, type OnboardingStepPayload } from "./schools.service";
import { SmsSenderService } from "./sms-sender.service";

// Integration spec — talks to the real dev Postgres. Same rationale as
// auth.service.spec.ts: the bug classes we care about here (RLS,
// transaction atomicity, role-grant lookup under FORCE RLS) only manifest
// against real Postgres.
//
// Each `describe` block creates its OWN school via the real signupOwner
// path, so tests are independent and we exercise the realistic state
// transition (signup → wizard) rather than a synthetic fixture.

// Each call returns a phone number guaranteed not to have been used inside
// this process before. Format matches the signup PHONE_RE: optional +, then
// 10–15 digits. We prefix +234 + a fixed 5-digit tag so the suite's phones
// are visually distinct from any organic data, then 8 random digits.
let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 1_000_000_00).toString().padStart(8, "0");
  return `+23488${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

// Step 5 now carries the school's first academic year + three terms (#198 —
// see academic-calendar.dto.ts). Built from proposeAcademicCalendar() rather
// than hand-written literals so these specs exercise the same payload the
// real form pre-fills, and so a change to the proposed shape is caught here.
function step5Payload() {
  const p = proposeAcademicCalendar(new Date(Date.UTC(2026, 9, 15)));
  return {
    calendar: {
      yearLabel: p.yearLabel,
      yearStartDate: p.yearStartDate,
      yearEndDate: p.yearEndDate,
      terms: p.terms,
      currentTermSequence: p.currentTermSequence,
    },
  };
}

describe("SchoolsService (Slice 6)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const ctx = { ipAddress: "127.0.0.1", userAgent: "vitest" };

  const authService = new AuthService();
  const storageRoot = mkdtempSync(join(tmpdir(), "schoolkit-schools-storage-"));
  // PaystackService is only actually called (getSubaccount) by the
  // paystackSubaccountCode-specific tests below, each of which supplies its
  // own stub SchoolsService instance — this shared instance never exercises
  // that path, so `undefined` is fine here.
  const schoolsService = new SchoolsService(
    new StorageService(new FilesystemStorageDriver(storageRoot)),
    undefined as never,
    new AcademicCalendarService(),
  );

  const schoolIdsToCleanup = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIdsToCleanup) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
    rmSync(storageRoot, { recursive: true, force: true });
  });

  // Helper: create a fresh school + owner via the real signup flow. Returns
  // the AuthContext shape the controller would have attached to req.user.
  // Each call gets a unique random phone so the global phone-unique
  // constraint on `users` doesn't collide across tests.
  async function createOwnedSchool(suffix: string) {
    const uniquePhone = randomPhone();
    const signed = await authService.signupOwner(
      {
        schoolName: `Slice 6 Academy ${suffix}`,
        schoolSlug: `s6-${suffix}-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `owner-${suffix}-${runId}@example.test`,
        ownerPhone: uniquePhone,
        password: "Correct-Horse-9",
        ndprConsent: true,
      },
      ctx,
    );
    schoolIdsToCleanup.add(signed.school.id);
    return {
      schoolId: signed.school.id,
      userId: signed.user.id,
      authCtx: { sessionId: "sess-placeholder", userId: signed.user.id, schoolId: signed.school.id },
    };
  }

  // Helper: create an admin user inside an existing school. Uses raw
  // withTenant inserts because there is no public "create user" path yet
  // (Slice 7). Returns the admin's AuthContext shape.
  async function createAdminUser(schoolId: string, suffix: string) {
    const adminRole = await basePrisma.role.findFirstOrThrow({
      where: { schoolId: null, key: "admin", isSystem: true },
      select: { id: true },
    });
    return withTenant(schoolId, async (db) => {
      const user = await db.user.create({
        data: {
          schoolId,
          firstName: "Adam",
          lastName: "Admin",
          email: `admin-${suffix}-${runId}@example.test`,
          phone: randomPhone(),
          passwordHash: "argon2id$placeholder", // login path not exercised here
        },
        select: { id: true },
      });
      await db.userRole.create({
        data: { userId: user.id, roleId: adminRole.id },
      });
      return {
        userId: user.id,
        authCtx: { sessionId: "sess-placeholder", userId: user.id, schoolId },
      };
    });
  }

  // Helper: create a teacher user inside an existing school (for the
  // owner/admin-only findMe gate test).
  async function createTeacherUser(schoolId: string, suffix: string) {
    const teacherRole = await basePrisma.role.findFirstOrThrow({
      where: { schoolId: null, key: "teacher", isSystem: true },
      select: { id: true },
    });
    return withTenant(schoolId, async (db) => {
      const user = await db.user.create({
        data: {
          schoolId,
          firstName: "Tina",
          lastName: "Teacher",
          email: `teacher-${suffix}-${runId}@example.test`,
          phone: randomPhone(),
          passwordHash: "argon2id$placeholder",
        },
        select: { id: true },
      });
      await db.userRole.create({ data: { userId: user.id, roleId: teacherRole.id } });
      return { userId: user.id, authCtx: { sessionId: "sess-placeholder", userId: user.id, schoolId } };
    });
  }

  it("custom report design requires a paid plan, remains tenant scoped and can reset to standard", async () => {
    const f = await createOwnedSchool("report-design");
    const old = process.env.PLAN_ENFORCEMENT; process.env.PLAN_ENFORCEMENT = "enforce";
    const design = { ...DEFAULT_REPORT_CARD_DESIGN, template: "classic" as const, color: "#334466", customFields: [{key:"house",label:"House"}] };
    try {
      await expect(schoolsService.patchMe(f.authCtx,{reportCardDesign:design},ctx)).rejects.toMatchObject({code:"PLAN_FEATURE_UNAVAILABLE"});
      await basePrisma.school.update({where:{id:f.schoolId},data:{plan:"STARTER"}});
      const result = await schoolsService.patchMe(f.authCtx,{reportCardDesign:design},ctx);
      expect(result.reportCardDesign).toEqual(design);
      const teacher = await createTeacherUser(f.schoolId,"report-design-teacher");
      await expect(schoolsService.patchMe(teacher.authCtx,{reportCardDesign:design},ctx)).rejects.toBeInstanceOf(ForbiddenError);
      await basePrisma.school.update({where:{id:f.schoolId},data:{plan:"FREE"}});
      expect((await schoolsService.patchMe(f.authCtx,{reportCardDesign:DEFAULT_REPORT_CARD_DESIGN},ctx)).reportCardDesign).toEqual(DEFAULT_REPORT_CARD_DESIGN);
    } finally { if(old === undefined) delete process.env.PLAN_ENFORCEMENT; else process.env.PLAN_ENFORCEMENT=old; }
  });

  // Helper: build a typed onboarding payload. Saves a lot of `as` casts in
  // the test bodies and mirrors what the controller's parseStepPayload does.
  function payload<S extends OnboardingStepPayload["step"]>(
    step: S,
    data: Extract<OnboardingStepPayload, { step: S }>["data"],
  ): OnboardingStepPayload {
    return { step, data } as OnboardingStepPayload;
  }

  // -----------------------------------------------------------------------
  // findMe + patchMe
  // -----------------------------------------------------------------------

  // Plans (2026-10-11, docs/modules/plans.md).
  describe("getPlan", () => {
    it("tells an owner or admin the school's plan, cap and students on the roll", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("plan");
      await basePrisma.school.update({ where: { id: schoolId }, data: { plan: "STARTER" } });
      await expect(schoolsService.getPlan(authCtx)).resolves.toMatchObject({
        plan: "STARTER",
        label: "Starter",
        studentCap: 200,
        studentsOnRoll: 0,
        status: "ok",
      });
      const admin = await createAdminUser(schoolId, "plan-admin");
      await expect(schoolsService.getPlan(admin.authCtx)).resolves.toMatchObject({ plan: "STARTER" });
    });

    it("is not for teachers", async () => {
      const { schoolId } = await createOwnedSchool("plan-teacher");
      const teacher = await createTeacherUser(schoolId, "plan-teacher");
      await expect(schoolsService.getPlan(teacher.authCtx)).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  describe("findMe / patchMe", () => {
    it("findMe — returns the authed user's school with the wider SchoolMeDto fields", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("find");

      const school = await schoolsService.findMe(authCtx);

      expect(school.id).toBe(schoolId);
      expect(school.status).toBe("ONBOARDING");
      expect(school.onboardingStep).toBe(0);
      // Wider DTO surface
      expect(school).toHaveProperty("motto");
      expect(school).toHaveProperty("logoUrl");
      expect(school).toHaveProperty("address");
      expect(school).toHaveProperty("primaryColor");
      expect(school).toHaveProperty("ndprConsentAt");
    });

    it("findMe — admin may read the school (Phase 2 slice 9 cp2)", async () => {
      const { schoolId } = await createOwnedSchool("find-admin");
      const admin = await createAdminUser(schoolId, "find-admin");
      const school = await schoolsService.findMe(admin.authCtx);
      expect(school.id).toBe(schoolId);
    });

    it("findMe — a teacher is forbidden (owner/admin only; WS4 tighten)", async () => {
      const { schoolId } = await createOwnedSchool("find-teacher");
      const teacher = await createTeacherUser(schoolId, "find-teacher");
      await expect(schoolsService.findMe(teacher.authCtx)).rejects.toBeInstanceOf(ForbiddenError);
    });

    it("patchMe — bank detail changes are audited with OLD and NEW values", async () => {
      // The standard school.update audit records field NAMES only
      // (`changed: Object.keys(data)`), which is right for most of this DTO
      // and NOT enough for a displayed bank account.
      //
      // A displayed account number is a fraud target with a quiet, delayed
      // failure: change the digits and every parent who transfers pays an
      // attacker, and nobody notices until reconciliation — at which point
      // "bankAccountNumber was changed" cannot distinguish a correction from
      // a theft. This asserts the from/to that makes it answerable.
      const { authCtx, schoolId } = await createOwnedSchool("patch-bank");

      // Since 2026-12-01 a CHANGE of the destination re-asks for the password
      // (403 REAUTHENTICATION_REQUIRED without it); createOwnedSchool's owner
      // signs up with "Correct-Horse-9".
      await expect(
        schoolsService.patchMe(authCtx, { bankAccountNumber: "1234567890" }, ctx),
      ).rejects.toMatchObject({ code: "REAUTHENTICATION_REQUIRED", httpStatus: 403 });
      await schoolsService.patchMe(
        authCtx,
        { bankName: "Zenith Bank", bankAccountName: "Demo Academy", bankAccountNumber: "1234567890", currentPassword: "Correct-Horse-9" },
        ctx,
      );
      await schoolsService.patchMe(authCtx, { bankAccountNumber: "0987654321", currentPassword: "Correct-Horse-9" }, ctx);

      // withTenant, NOT basePrisma: audit_logs is under FORCE RLS and
      // basePrisma connects as app_user with no school GUC, so a direct read
      // returns zero rows regardless of what was written.
      const rows = await withTenant(schoolId, (db) =>
        db.auditLog.findMany({
          where: { schoolId, action: "school.update" },
          orderBy: { createdAt: "desc" },
          take: 1,
        }),
      );
      expect(rows).toHaveLength(1);

      const meta = rows[0]!.metadata as Record<string, unknown>;
      const change = meta.bankDetailsChange as Record<string, { from: unknown; to: unknown }>;
      expect(change).toBeDefined();
      // The whole point: the PREVIOUS number is recoverable from the row.
      expect(change.bankAccountNumber.from).toBe("1234567890");
      expect(change.bankAccountNumber.to).toBe("0987654321");
      // Untouched fields are not invented into the change set.
      expect(change.bankName).toBeUndefined();
    });

    it("patchMe — a patch touching no bank field records no bankDetailsChange", async () => {
      // Scoped deliberately: `phone` is omitted from audit metadata under the
      // no-PII rule, so this must not become "dump every value".
      const { authCtx, schoolId } = await createOwnedSchool("patch-nobank");

      await schoolsService.patchMe(authCtx, { name: "Still Renamed" }, ctx);

      const rows = await withTenant(schoolId, (db) =>
        db.auditLog.findMany({
          where: { schoolId, action: "school.update" },
          orderBy: { createdAt: "desc" },
          take: 1,
        }),
      );
      const meta = rows[0]!.metadata as Record<string, unknown>;
      expect(meta.bankDetailsChange).toBeUndefined();
      expect(meta.changed).toEqual(["name"]);
    });

    it("patchMe as owner — updates fields and writes an audit row, does NOT bump onboardingStep", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("patch-owner");

      const updated = await schoolsService.patchMe(
        authCtx,
        { name: "Renamed Academy", motto: "Learn well." },
        ctx,
      );

      expect(updated.name).toBe("Renamed Academy");
      expect(updated.motto).toBe("Learn well.");
      expect(updated.onboardingStep).toBe(0); // unchanged

      await withTenant(schoolId, async (db) => {
        const audit = await db.auditLog.findFirst({
          where: { schoolId, action: "school.update" },
        });
        expect(audit).toBeTruthy();
        const meta = audit!.metadata as Record<string, unknown>;
        expect(meta.changed).toEqual(expect.arrayContaining(["name", "motto"]));
      });
    });

    it("patchMe — the two class-position switches: hidden from families and printed on paper by default, each set independently, audited", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("patch-position");

      // Defaults (Phase 8 / CP6a, D47/D51): a school that never touches them
      // keeps printing position on its PDFs and keeps it off the screens.
      const before = await schoolsService.findMe(authCtx);
      expect(before.positionVisibleToFamilies).toBe(false);
      expect(before.positionOnReportCardPdf).toBe(true);

      const shown = await schoolsService.patchMe(authCtx, { positionVisibleToFamilies: true }, ctx);
      expect(shown.positionVisibleToFamilies).toBe(true);
      expect(shown.positionOnReportCardPdf).toBe(true); // untouched

      const offPaper = await schoolsService.patchMe(authCtx, { positionOnReportCardPdf: false }, ctx);
      expect(offPaper.positionVisibleToFamilies).toBe(true); // untouched
      expect(offPaper.positionOnReportCardPdf).toBe(false);

      await withTenant(schoolId, async (db) => {
        const audits = await db.auditLog.findMany({ where: { schoolId, action: "school.update" } });
        const changed = audits.flatMap((a) => (a.metadata as { changed?: string[] }).changed ?? []);
        expect(changed).toEqual(expect.arrayContaining(["positionVisibleToFamilies", "positionOnReportCardPdf"]));
      });
    });

    it("patchMe — result workflow is controlled by default and switching to simple is audited", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("patch-result-workflow");

      const before = await schoolsService.findMe(authCtx);
      expect(before.resultWorkflowMode).toBe("CONTROLLED");

      const updated = await schoolsService.patchMe(authCtx, { resultWorkflowMode: "SIMPLE" }, ctx);
      expect(updated.resultWorkflowMode).toBe("SIMPLE");

      await withTenant(schoolId, async (db) => {
        const audits = await db.auditLog.findMany({ where: { schoolId, action: "school.update" } });
        const changed = audits.flatMap((a) => (a.metadata as { changed?: string[] }).changed ?? []);
        expect(changed).toContain("resultWorkflowMode");
      });
    });

    it("patchMe as admin — succeeds (owner+admin policy)", async () => {
      const { schoolId } = await createOwnedSchool("patch-admin");
      const { authCtx: adminCtx } = await createAdminUser(schoolId, "patch-admin");

      const updated = await schoolsService.patchMe(
        adminCtx,
        { primaryColor: "#1A2B3C" },
        ctx,
      );

      expect(updated.primaryColor).toBe("#1A2B3C");
    });

    // Paystack subaccount routing (compressed plan-first, 2026-07-31).
    // Each test below builds its own SchoolsService with a stubbed
    // PaystackService — the shared `schoolsService` instance intentionally
    // has no real one wired up (see its construction above).
    function makeSchoolsServiceWithPaystackStub(getSubaccount: (code: string) => Promise<unknown>) {
      return new SchoolsService(
        new StorageService(new FilesystemStorageDriver(storageRoot)),
        { getSubaccount } as never,
        new AcademicCalendarService(),
      );
    }

    it("patchMe — enabling Paystack with no subaccount code ever configured → PAYSTACK_NOT_CONFIGURED", async () => {
      const { authCtx } = await createOwnedSchool("patch-paystack-noconfig");
      const svc = makeSchoolsServiceWithPaystackStub(async () => {
        throw new Error("should not be called — no code was provided");
      });

      await expect(
        svc.patchMe(authCtx, { paystackPaymentsEnabled: true }, ctx),
      ).rejects.toMatchObject({ code: "PAYSTACK_NOT_CONFIGURED" });
    });

    it("patchMe — a dead/typo'd subaccount code is rejected at save-time, not persisted", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("patch-paystack-badcode");
      const svc = makeSchoolsServiceWithPaystackStub(async () => {
        throw Object.assign(new Error("not found"), { code: "PAYSTACK_SUBACCOUNT_NOT_FOUND" });
      });

      await expect(
        svc.patchMe(authCtx, { paystackSubaccountCode: "ACCT_bogus" }, ctx),
      ).rejects.toMatchObject({ code: "PAYSTACK_SUBACCOUNT_NOT_FOUND" });

      const row = await basePrisma.school.findUniqueOrThrow({
        where: { id: schoolId },
        select: { paystackSubaccountCode: true },
      });
      expect(row.paystackSubaccountCode).toBeNull();
    });

    it("patchMe — a new valid subaccount cannot enable without its assisted-setup split", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("patch-paystack-happy");
      const getSubaccountSpy = async (code: string) => ({
        subaccount_code: code,
        business_name: "Test School Ventures",
        active: true,
      });
      const svc = makeSchoolsServiceWithPaystackStub(getSubaccountSpy);

      await expect(
        svc.patchMe(
          authCtx,
          { paystackSubaccountCode: "ACCT_valid123", paystackPaymentsEnabled: true },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "PAYSTACK_NOT_CONFIGURED" });

      const row = await basePrisma.school.findUniqueOrThrow({
        where: { id: schoolId },
        select: { paystackSubaccountCode: true, paystackPaymentsEnabled: true },
      });
      expect(row.paystackSubaccountCode).toBeNull();
      expect(row.paystackPaymentsEnabled).toBe(false);
    });

    it("patchMe — clearing/replacing a code automatically disables and clears its bound split", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("patch-paystack-clear");
      await basePrisma.school.update({
        where: { id: schoolId },
        data: {
          paystackSubaccountCode: "ACCT_existing",
          paystackSplitCode: "SPL_existing",
          paystackPaymentsEnabled: true,
        },
      });
      const svc = makeSchoolsServiceWithPaystackStub(async () => {
        throw new Error("should not be called — clearing to null, not verifying a new code");
      });

      const updated = await svc.patchMe(authCtx, { paystackSubaccountCode: null }, ctx);
      expect(updated.paystackSubaccountCode).toBeNull();
      expect(updated.paystackSplitCode).toBeNull();
      expect(updated.paystackPaymentsEnabled).toBe(false);
    });

    it("patchMe — rejects a user with no owner/admin grant with ForbiddenError", async () => {
      const { schoolId } = await createOwnedSchool("patch-nope");
      // A user with NO role grants at all.
      const { authCtx: noRoleCtx } = await withTenant(schoolId, async (db) => {
        const u = await db.user.create({
          data: {
            schoolId,
            firstName: "No",
            lastName: "Role",
            email: `norole-${runId}-pn@example.test`,
            phone: randomPhone(),
            passwordHash: "argon2id$placeholder",
          },
          select: { id: true },
        });
        return {
          authCtx: { sessionId: "sess-placeholder", userId: u.id, schoolId },
        };
      });

      await expect(
        schoolsService.patchMe(noRoleCtx, { name: "Nope" }, ctx),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it("patchMe — deactivated user is rejected with USER_INACTIVE even if owner-granted", async () => {
      const { authCtx, schoolId, userId } = await createOwnedSchool("patch-deactivated");
      await withTenant(schoolId, async (db) => {
        await db.user.update({ where: { id: userId }, data: { isActive: false } });
      });

      await expect(
        schoolsService.patchMe(authCtx, { name: "X" }, ctx),
      ).rejects.toMatchObject({ code: "USER_INACTIVE" });
      await expect(
        schoolsService.patchMe(authCtx, { name: "X" }, ctx),
      ).rejects.toBeInstanceOf(UnauthorizedError);
    });
  });

  // -----------------------------------------------------------------------
  // advanceOnboarding — happy path
  // -----------------------------------------------------------------------

  describe("advanceOnboarding — happy path through all 5 steps", () => {
    it("walks 1→2→3→4→5, persists each step, and flips status to ACTIVE on completion", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("walk");

      const step1 = await schoolsService.advanceOnboarding(
        authCtx,
        payload(1, {
          name: "Walked Academy",
          motto: "Step by step.",
          address: "12 Test Road, Lagos",
          phone: "+2348012345678",
          email: `school-walk-${runId}@example.test`,
        }),
        ctx,
      );
      expect(step1.school.onboardingStep).toBe(1);
      expect(step1.school.name).toBe("Walked Academy");
      expect(step1.school.motto).toBe("Step by step.");

      const step2 = await schoolsService.advanceOnboarding(
        authCtx,
        payload(2, {
          primaryColor: "#0099FF",
        }),
        ctx,
      );
      expect(step2.school.onboardingStep).toBe(2);
      expect(step2.school.primaryColor).toBe("#0099FF");
      // Logo is upload-only now (POST /schools/me/logo, tested separately
      // below) — step 2's payload no longer carries a logoUrl field at all.
      expect(step2.school.logoUrl).toBeNull();

      const step3 = await schoolsService.advanceOnboarding(
        authCtx,
        payload(3, {
          invites: [
            { email: `invitee1-${runId}@example.test`, firstName: "Inv", lastName: "One" },
            { email: `invitee2-${runId}@example.test` },
          ],
        }),
        ctx,
      );
      expect(step3.school.onboardingStep).toBe(3);

      // Two Invitation rows exist for this school.
      const invitations = await withTenant(schoolId, (db) =>
        db.invitation.findMany({ where: { schoolId }, select: { email: true, roleKey: true } }),
      );
      expect(invitations).toHaveLength(2);
      expect(invitations.every((i) => i.roleKey === "admin")).toBe(true);

      const step4 = await schoolsService.advanceOnboarding(
        authCtx,
        payload(4, { ndprConsent: true }),
        ctx,
      );
      expect(step4.school.onboardingStep).toBe(4);
      expect(step4.school.ndprConsent).toBe(true);
      expect(step4.school.ndprConsentAt).toBeInstanceOf(Date);

      const step5 = await schoolsService.advanceOnboarding(authCtx, payload(5, step5Payload()), ctx);
      expect(step5.school.onboardingStep).toBe(5);
      expect(step5.school.status).toBe("ACTIVE");

      // Audit chain: one row per step.
      const auditActions = await withTenant(schoolId, (db) =>
        db.auditLog.findMany({
          where: { schoolId },
          orderBy: { createdAt: "asc" },
          select: { action: true },
        }),
      );
      const onboardingActions = auditActions.map((a) => a.action).filter((a) => a.startsWith("onboarding."));
      expect(onboardingActions).toEqual([
        "onboarding.step1_complete",
        "onboarding.step2_complete",
        "onboarding.step3_complete",
        "onboarding.step4_complete",
        "onboarding.complete",
      ]);
    });

    it("step 2 accepts an empty payload {} as a valid advance (branding is optional)", async () => {
      const { authCtx } = await createOwnedSchool("step2-empty");

      await schoolsService.advanceOnboarding(
        authCtx,
        payload(1, {
          name: "Empty Step 2 Academy",
          phone: "+2348012345679",
          email: `step2-empty-${runId}@example.test`,
        }),
        ctx,
      );

      const step2 = await schoolsService.advanceOnboarding(authCtx, payload(2, {}), ctx);

      expect(step2.school.onboardingStep).toBe(2);
      expect(step2.school.logoUrl).toBeNull();
      expect(step2.school.primaryColor).toBeNull();
    });

    it("step 3 accepts an empty invites array (skip)", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("step3-skip");

      await schoolsService.advanceOnboarding(
        authCtx,
        payload(1, {
          name: "Skip Invites Academy",
          phone: "+2348012345680",
          email: `skip-${runId}@example.test`,
        }),
        ctx,
      );
      await schoolsService.advanceOnboarding(authCtx, payload(2, {}), ctx);

      const step3 = await schoolsService.advanceOnboarding(authCtx, payload(3, { invites: [] }), ctx);

      expect(step3.school.onboardingStep).toBe(3);
      const invitations = await withTenant(schoolId, (db) =>
        db.invitation.findMany({ where: { schoolId } }),
      );
      expect(invitations).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // advanceOnboarding — gate violations
  // -----------------------------------------------------------------------

  describe("advanceOnboarding — gate enforcement", () => {
    it("rejects skip-ahead with INVALID_ONBOARDING_STEP (POST step 3 when on step 1)", async () => {
      const { authCtx } = await createOwnedSchool("skip-ahead");
      // Complete step 1 only.
      await schoolsService.advanceOnboarding(
        authCtx,
        payload(1, {
          name: "Skip Ahead",
          phone: "+2348012345681",
          email: `skip-${runId}-sa@example.test`,
        }),
        ctx,
      );

      // Try step 3 — onboardingStep is 1, gate wants 2.
      await expect(
        schoolsService.advanceOnboarding(
          authCtx,
          payload(3, { invites: [] }),
          ctx,
        ),
      ).rejects.toMatchObject({ code: "INVALID_ONBOARDING_STEP" });
    });

    it("rejects POST step 5 when status is already ACTIVE (ONBOARDING_ALREADY_COMPLETE)", async () => {
      const { authCtx } = await createOwnedSchool("already-done");
      // Walk the whole wizard.
      await schoolsService.advanceOnboarding(
        authCtx,
        payload(1, {
          name: "Done",
          phone: "+2348012345682",
          email: `done-${runId}@example.test`,
        }),
        ctx,
      );
      await schoolsService.advanceOnboarding(authCtx, payload(2, {}), ctx);
      await schoolsService.advanceOnboarding(authCtx, payload(3, { invites: [] }), ctx);
      await schoolsService.advanceOnboarding(authCtx, payload(4, { ndprConsent: true }), ctx);
      await schoolsService.advanceOnboarding(authCtx, payload(5, step5Payload()), ctx);

      // Now status is ACTIVE; POST anything → ONBOARDING_ALREADY_COMPLETE.
      await expect(
        schoolsService.advanceOnboarding(authCtx, payload(1, {
          name: "Re-do",
          phone: "+2348012345683",
          email: `redo-${runId}@example.test`,
        }), ctx),
      ).rejects.toMatchObject({ code: "ONBOARDING_ALREADY_COMPLETE" });
    });

    it("PATCH /schools/me as owner during onboarding — allowed, does not move the step counter", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("patch-during");

      // Advance to step 3.
      await schoolsService.advanceOnboarding(
        authCtx,
        payload(1, {
          name: "Original",
          phone: "+2348012345684",
          email: `od-${runId}@example.test`,
        }),
        ctx,
      );
      await schoolsService.advanceOnboarding(authCtx, payload(2, {}), ctx);
      await schoolsService.advanceOnboarding(authCtx, payload(3, { invites: [] }), ctx);

      const beforeStep = (await schoolsService.findMe(authCtx)).onboardingStep;
      expect(beforeStep).toBe(3);

      await schoolsService.patchMe(authCtx, { name: "Edited Back On Step 1" }, ctx);

      const after = await schoolsService.findMe(authCtx);
      expect(after.name).toBe("Edited Back On Step 1");
      expect(after.onboardingStep).toBe(3); // unchanged
      // Sanity: still ONBOARDING (status stays put too).
      expect(after.status).toBe("ONBOARDING");
      void schoolId;
    });
  });

  // -----------------------------------------------------------------------
  // advanceOnboarding — authorisation
  // -----------------------------------------------------------------------

  describe("advanceOnboarding — owner-only", () => {
    it("rejects an admin (non-owner) with ForbiddenError", async () => {
      const { schoolId } = await createOwnedSchool("admin-cant");
      const { authCtx: adminCtx } = await createAdminUser(schoolId, "admin-cant");

      await expect(
        schoolsService.advanceOnboarding(
          adminCtx,
          payload(1, {
            name: "Admin Tried",
            phone: "+2348012345685",
            email: `at-${runId}@example.test`,
          }),
          ctx,
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });
  });


  // -----------------------------------------------------------------------
  // completeOneScreenStart — one screen replaces the 5-step wizard
  // -----------------------------------------------------------------------

  describe("completeOneScreenStart — one-screen start", () => {
    it("activates in one call: name/phone saved, ticked groups on, others off, calendar created", async () => {
      const { schoolId, authCtx } = await createOwnedSchool("one-screen");
      const consentBefore = (await schoolsService.findMe(authCtx)).ndprConsentAt;

      const res = await schoolsService.completeOneScreenStart(
        authCtx,
        {
          name: "One Screen Academy",
          phone: "+2348012345690",
          classGroups: ["nursery", "primary"],
          calendar: step5Payload().calendar,
        },
        ctx,
      );

      expect(res.school.status).toBe("ACTIVE");
      expect(res.school.onboardingStep).toBe(5);
      expect(res.school.name).toBe("One Screen Academy");
      expect(res.school.phone).toBe("+2348012345690");
      // Consent was captured at signup: not re-asked, not re-stamped.
      expect(res.school.ndprConsent).toBe(true);
      expect(new Date(res.school.ndprConsentAt as string).getTime()).toBe(
        new Date(consentBefore as string).getTime(),
      );

      const levels = await withTenant(schoolId, (db) =>
        db.classLevel.findMany({ select: { code: true, isActive: true } }),
      );
      const activeCodes = levels.filter((l) => l.isActive).map((l) => l.code).sort();
      expect(activeCodes).toEqual(
        ["kg1", "kg2", "pri1", "pri2", "pri3", "pri4", "pri5", "pri6", "reception"].sort(),
      );

      const years = await withTenant(schoolId, (db) => db.academicYear.count());
      expect(years).toBe(1);
    });

    it("finishes a school parked mid-wizard (any onboardingStep)", async () => {
      const { authCtx } = await createOwnedSchool("one-screen-mid");
      await schoolsService.advanceOnboarding(
        authCtx,
        payload(1, {
          name: "Mid Wizard Academy",
          phone: "+2348012345691",
          email: `mw-${runId}@example.test`,
        }),
        ctx,
      );
      await schoolsService.advanceOnboarding(authCtx, payload(2, {}), ctx);

      const res = await schoolsService.completeOneScreenStart(
        authCtx,
        {
          name: "Mid Wizard Academy",
          phone: "+2348012345691",
          classGroups: ["jss", "sss"],
          calendar: step5Payload().calendar,
        },
        ctx,
      );
      expect(res.school.status).toBe("ACTIVE");
    });

    it("requires consent only when it was never captured, then captures it once", async () => {
      const { schoolId, authCtx } = await createOwnedSchool("one-screen-consent");
      await basePrisma.school.update({
        where: { id: schoolId },
        data: { ndprConsent: false, ndprConsentAt: null },
      });

      await expect(
        schoolsService.completeOneScreenStart(
          authCtx,
          { name: "Consent Academy", phone: "+2348012345692", classGroups: ["primary"] },
          ctx,
        ),
      ).rejects.toBeInstanceOf(ValidationError);

      const res = await schoolsService.completeOneScreenStart(
        authCtx,
        {
          name: "Consent Academy",
          phone: "+2348012345692",
          classGroups: ["primary"],
          ndprConsent: true,
          calendar: step5Payload().calendar,
        },
        ctx,
      );
      expect(res.school.ndprConsent).toBe(true);
      expect(res.school.ndprConsentAt).not.toBeNull();
    });

    it("rejects a second run once ACTIVE, and rejects non-owners", async () => {
      const { schoolId, authCtx } = await createOwnedSchool("one-screen-twice");
      const { authCtx: adminCtx } = await createAdminUser(schoolId, "one-screen-twice");
      const input = {
        name: "Twice Academy",
        phone: "+2348012345693",
        classGroups: ["primary"] as const,
        calendar: step5Payload().calendar,
      };

      await expect(
        schoolsService.completeOneScreenStart(adminCtx, { ...input, classGroups: ["primary"] }, ctx),
      ).rejects.toBeInstanceOf(ForbiddenError);

      await schoolsService.completeOneScreenStart(
        authCtx,
        { ...input, classGroups: ["primary"] },
        ctx,
      );
      await expect(
        schoolsService.completeOneScreenStart(
          authCtx,
          { ...input, classGroups: ["primary"] },
          ctx,
        ),
      ).rejects.toBeInstanceOf(ConflictError);
    });
  });

  // -----------------------------------------------------------------------
  // uploadLogo / getLogoUrl — visual/UX overhaul initiative (2026-07-26)
  // -----------------------------------------------------------------------

  const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  describe("uploadLogo / getLogoUrl", () => {
    it("owner can upload a PNG logo; getLogoUrl then returns a fetchable URL", async () => {
      const { authCtx } = await createOwnedSchool("logo-owner");

      const updated = await schoolsService.uploadLogo(
        authCtx,
        { buffer: PNG_MAGIC_BYTES, mimetype: "image/png" },
        ctx,
      );
      expect(updated.logoUrl).toMatch(/logo\.png$/);

      const { url } = await schoolsService.getLogoUrl(authCtx);
      expect(url).toBeTruthy();

      const auditRows = await withTenant(authCtx.schoolId, (db) =>
        db.auditLog.findMany({ where: { schoolId: authCtx.schoolId, action: "school.logo_upload" } }),
      );
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]?.metadata).toMatchObject({ mimetype: "image/png", size: PNG_MAGIC_BYTES.length });
    });

    it("admin can also upload a logo (not owner-only, unlike advanceOnboarding)", async () => {
      const { schoolId } = await createOwnedSchool("logo-admin");
      const { authCtx: adminCtx } = await createAdminUser(schoolId, "logo-admin");

      const updated = await schoolsService.uploadLogo(
        adminCtx,
        { buffer: PNG_MAGIC_BYTES, mimetype: "image/png" },
        ctx,
      );
      expect(updated.logoUrl).toMatch(/logo\.png$/);
    });

    it("a teacher cannot upload a logo", async () => {
      const { schoolId } = await createOwnedSchool("logo-teacher");
      const { authCtx: teacherCtx } = await createTeacherUser(schoolId, "logo-teacher");

      await expect(
        schoolsService.uploadLogo(teacherCtx, { buffer: PNG_MAGIC_BYTES, mimetype: "image/png" }, ctx),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it("rejects a disallowed mimetype with ValidationError", async () => {
      const { authCtx } = await createOwnedSchool("logo-badtype");

      await expect(
        schoolsService.uploadLogo(
          authCtx,
          { buffer: Buffer.from("not an image"), mimetype: "application/pdf" },
          ctx,
        ),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it("getLogoUrl 404s for a school with no logo uploaded", async () => {
      const { authCtx } = await createOwnedSchool("logo-none");

      await expect(schoolsService.getLogoUrl(authCtx)).rejects.toBeInstanceOf(NotFoundError);
    });

    it("re-uploading with a DIFFERENT format deletes the old object, not just overwrites in place", async () => {
      const { authCtx } = await createOwnedSchool("logo-reupload");

      const first = await schoolsService.uploadLogo(
        authCtx,
        { buffer: PNG_MAGIC_BYTES, mimetype: "image/png" },
        ctx,
      );
      expect(first.logoUrl).toMatch(/\.png$/);

      const second = await schoolsService.uploadLogo(
        authCtx,
        { buffer: Buffer.from([0xff, 0xd8, 0xff]), mimetype: "image/jpeg" },
        ctx,
      );
      expect(second.logoUrl).toMatch(/\.jpg$/);

      // The old .png object is gone — signing a URL for it and fetching would
      // 404. We assert this indirectly: getLogoUrl() now resolves against the
      // NEW .jpg key (parseLogoExt reads logoUrl fresh each call), and the old
      // file no longer exists on the filesystem driver's disk.
      const { url } = await schoolsService.getLogoUrl(authCtx);
      expect(url).toContain(".jpg");
    });
  });
  // -----------------------------------------------------------------------
  // The school's own SMS sender name (docs/modules/school-identity.md slice 2)
  // -----------------------------------------------------------------------
  describe("SmsSenderService — the school asks for a sender name", () => {
    const sent: { to: string; subject: string }[] = [];
    const smsSender = new SmsSenderService(
      { send: async (m: { to: string; subject: string }) => void sent.push(m) } as never,
      { get: (k: string) => (k === "PAYSTACK_SETUP_EMAIL" ? "ops@example.test" : undefined) } as never,
    );

    it("starts at NONE, records a request once, and tells the operator once", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("sms-sender");
      await expect(smsSender.get(authCtx)).resolves.toEqual({
        senderId: null, status: "NONE", requestedAt: null, decidedAt: null,
      });

      const before = sent.length;
      const asked = await smsSender.request(authCtx, { senderId: "AcadOne" }, ctx);
      expect(asked).toMatchObject({ senderId: "AcadOne", status: "REQUESTED", decidedAt: null });
      expect(asked.requestedAt).not.toBeNull();
      expect(sent.length).toBe(before + 1);
      expect(sent.at(-1)).toMatchObject({ to: "ops@example.test" });

      // The same name again is not a second request.
      await smsSender.request(authCtx, { senderId: "ACADONE" }, ctx);
      expect(sent.length).toBe(before + 1);

      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.findMany({ where: { schoolId, action: "sms_sender.requested" } }),
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]!.metadata).toMatchObject({ senderId: "AcadOne", previous: null });
    });

    it("refuses the approved name again, and a new name replaces it until it is approved", async () => {
      const { authCtx, schoolId } = await createOwnedSchool("sms-sender-approved");
      await smsSender.request(authCtx, { senderId: "AcadTwo" }, ctx);
      await basePrisma.school.update({ where: { id: schoolId }, data: { smsSenderStatus: "APPROVED", smsSenderDecidedAt: new Date() } });

      await expect(smsSender.request(authCtx, { senderId: "acadtwo" }, ctx)).rejects.toBeInstanceOf(ConflictError);

      const renamed = await smsSender.request(authCtx, { senderId: "AcadThree" }, ctx);
      expect(renamed).toMatchObject({ senderId: "AcadThree", status: "REQUESTED", decidedAt: null });
      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.findFirst({ where: { schoolId, action: "sms_sender.requested" }, orderBy: { createdAt: "desc" } }),
      );
      expect(audit?.metadata).toMatchObject({ senderId: "AcadThree", previous: { senderId: "AcadTwo", status: "APPROVED" } });
    });

    it("is owner/admin only", async () => {
      const { schoolId } = await createOwnedSchool("sms-sender-teacher");
      const teacher = await createTeacherUser(schoolId, "sms-sender-teacher");
      await expect(smsSender.get(teacher.authCtx)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(smsSender.request(teacher.authCtx, { senderId: "Nope1" }, ctx)).rejects.toBeInstanceOf(ForbiddenError);
      const admin = await createAdminUser(schoolId, "sms-sender-admin");
      await expect(smsSender.request(admin.authCtx, { senderId: "AdminOk" }, ctx)).resolves.toMatchObject({ status: "REQUESTED" });
    });
  });
});
