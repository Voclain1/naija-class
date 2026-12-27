import * as crypto from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import {
  GoneError,
  INVITE_APPOINTMENT_ROLE_KEYS,
  NotFoundError,
} from "@school-kit/types";

import { AuthService } from "../auth/auth.service";
import { UsersService } from "../users/users.service";
import { InvitationsService } from "./invitations.service";
import * as password from "../../common/auth/password";

// Integration spec — real Postgres. Covers the bug classes that matter:
//   - SECURITY DEFINER lookup wiring (resolveOrThrow)
//   - Atomic claim → user → role → audit transaction (race condition test)
//   - 404 vs 410 status discrimination
//   - PII never leaked through the public DTO

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 1_000_000_00).toString().padStart(8, "0");
  return `+23889${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

describe("InvitationsService (Slice 7)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const ctx = { ipAddress: "127.0.0.1", userAgent: "vitest" };

  const authService = new AuthService();
  const usersService = new UsersService();
  const invitationsService = new InvitationsService();

  const schoolIdsToCleanup = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIdsToCleanup) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  // Build a fresh ACTIVE school with an owner that can issue invitations.
  async function createActiveSchool(suffix: string) {
    const signed = await authService.signupOwner(
      {
        schoolName: `Inv Spec Academy ${suffix}`,
        schoolSlug: `inv-${suffix}-${runId}`,
        ownerFirstName: "Ola",
        ownerLastName: "Owner",
        ownerEmail: `inv-owner-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "Correct-Horse-9",
        ndprConsent: true,
      },
      ctx,
    );
    schoolIdsToCleanup.add(signed.school.id);
    await basePrisma.school.update({
      where: { id: signed.school.id },
      data: { status: "ACTIVE", onboardingStep: 5 },
    });
    return {
      schoolId: signed.school.id,
      ownerId: signed.user.id,
      authCtx: {
        sessionId: "sess-placeholder",
        userId: signed.user.id,
        schoolId: signed.school.id,
      },
    };
  }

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
          email: `inv-admin-${suffix}-${runId}@example.test`,
          phone: randomPhone(),
          passwordHash: "argon2id$placeholder",
        },
        select: { id: true },
      });
      await db.userRole.create({ data: { userId: user.id, roleId: adminRole.id } });
      return {
        userId: user.id,
        authCtx: { sessionId: "sess-placeholder", userId: user.id, schoolId },
      };
    });
  }

  // -----------------------------------------------------------------------
  // getByToken
  // -----------------------------------------------------------------------

  describe("getByToken", () => {
    it("happy path — returns PublicInvitationDto with no schoolId/invitationId/tokenHash", async () => {
      const { authCtx } = await createActiveSchool("get-ok");
      const created = await usersService.invite(
        authCtx,
        {
          email: `get-ok-${runId}@example.test`,
          firstName: "Inv",
          lastName: "Itee",
        },
        ctx,
      );

      const dto = await invitationsService.getByToken(created.token);

      expect(dto.schoolName).toBe(`Inv Spec Academy get-ok`);
      expect(dto.roleKey).toBe("admin");
      expect(dto.email).toBe(`get-ok-${runId}@example.test`);
      expect(dto.firstName).toBe("Inv");
      expect(dto.lastName).toBe("Itee");
      expect(dto.invitedByName).toBe("Ola Owner");

      // Public-safe shape: no internal ids on the wire. The DTO has a
      // friendly `invitedByName` field for "Invited by Jane Doe"; what it
      // must NOT have is the structured `invitedBy: { id, ... }` shape
      // used by the authed listing endpoint, nor any raw schoolId / tokenHash.
      const flat = JSON.stringify(dto);
      expect(flat).not.toContain(created.invitation.id);
      expect(flat).not.toContain("tokenHash");
      expect((dto as unknown as Record<string, unknown>).schoolId).toBeUndefined();
      expect((dto as unknown as Record<string, unknown>).invitedBy).toBeUndefined();
    });

    it("bogus token — NotFoundError (404)", async () => {
      const bogus = crypto.randomBytes(32).toString("base64url");
      await expect(invitationsService.getByToken(bogus)).rejects.toBeInstanceOf(NotFoundError);
    });

    it("already-accepted token — GoneError INVITATION_ALREADY_ACCEPTED (410)", async () => {
      const { authCtx, schoolId } = await createActiveSchool("get-accepted");
      const created = await usersService.invite(
        authCtx,
        { email: `accepted-get-${runId}@example.test` },
        ctx,
      );
      await withTenant(schoolId, (db) =>
        db.invitation.update({
          where: { id: created.invitation.id },
          data: { acceptedAt: new Date() },
        }),
      );

      await expect(invitationsService.getByToken(created.token)).rejects.toMatchObject({
        code: "INVITATION_ALREADY_ACCEPTED",
      });
      await expect(invitationsService.getByToken(created.token)).rejects.toBeInstanceOf(GoneError);
    });

    it("expired token — GoneError INVITATION_EXPIRED (410)", async () => {
      const { authCtx, schoolId } = await createActiveSchool("get-expired");
      const created = await usersService.invite(
        authCtx,
        { email: `expired-get-${runId}@example.test` },
        ctx,
      );
      await withTenant(schoolId, (db) =>
        db.invitation.update({
          where: { id: created.invitation.id },
          data: { expiresAt: new Date(Date.now() - 60_000) },
        }),
      );

      await expect(invitationsService.getByToken(created.token)).rejects.toMatchObject({
        code: "INVITATION_EXPIRED",
      });
    });
  });

  // -----------------------------------------------------------------------
  // accept
  // -----------------------------------------------------------------------

  describe("accept", () => {
    const acceptInput = {
      firstName: "Acc",
      lastName: "Epted",
      password: "Strong-Pass-9",
      ndprConsent: true as const,
    };

    it("happy path — creates user, assigns admin role, mints session, writes audit, marks accepted", async () => {
      const { authCtx, schoolId } = await createActiveSchool("acc-ok");
      const created = await usersService.invite(
        authCtx,
        { email: `acc-ok-${runId}@example.test`, firstName: "Acc", lastName: "Epted" },
        ctx,
      );

      const res = await invitationsService.accept(created.token, acceptInput, ctx);

      // Response shape mirrors LoginResponse.
      expect(res.user.email).toBe(`acc-ok-${runId}@example.test`);
      expect(res.user.firstName).toBe("Acc");
      expect(res.user.lastName).toBe("Epted");
      expect(res.school.id).toBe(schoolId);
      expect(res.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);

      // User row was created with the admin role grant.
      const grant = await withTenant(schoolId, (db) =>
        db.userRole.findFirst({
          where: { userId: res.user.id },
          select: { role: { select: { key: true } } },
        }),
      );
      expect(grant?.role.key).toBe("admin");

      // Invitation row is now marked accepted.
      const inv = await withTenant(schoolId, (db) =>
        db.invitation.findUnique({
          where: { id: created.invitation.id },
          select: { acceptedAt: true },
        }),
      );
      expect(inv?.acceptedAt).toBeInstanceOf(Date);

      // Session row exists for the new user.
      const sessions = await withTenant(schoolId, (db) =>
        db.session.count({ where: { userId: res.user.id } }),
      );
      expect(sessions).toBeGreaterThanOrEqual(1);

      // Audit row written, with redacted email + no raw token.
      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.findFirst({
          where: { action: "invitation.accept", userId: res.user.id },
        }),
      );
      expect(audit).toBeTruthy();
      const meta = audit!.metadata as Record<string, unknown>;
      expect(meta.email).not.toBe(`acc-ok-${runId}@example.test`);
      expect(meta.roleKey).toBe("admin");
      expect(JSON.stringify(meta)).not.toContain(res.token);
    });

    it("bursar invitation — accept assigns the bursar role (Phase 3 slice 15)", async () => {
      const { authCtx, schoolId } = await createActiveSchool("acc-bursar");
      const created = await usersService.invite(
        authCtx,
        { email: `acc-bursar-${runId}@example.test`, roleKey: "bursar" },
        ctx,
      );

      const res = await invitationsService.accept(created.token, acceptInput, ctx);

      const grant = await withTenant(schoolId, (db) =>
        db.userRole.findFirst({
          where: { userId: res.user.id },
          select: { role: { select: { key: true, permissions: true } } },
        }),
      );
      expect(grant?.role.key).toBe("bursar");
      // Spot-check the grant is finance-only, not admin's full set.
      expect(grant?.role.permissions).toContain("invoice.read");
      expect(grant?.role.permissions).not.toContain("staff-bvn.reveal");
      expect(grant?.role.permissions).not.toContain("student.create");
    });

    it("teacher + Head Teacher invitation — accept grants BOTH roles (#626)", async () => {
      const { authCtx, schoolId } = await createActiveSchool("acc-head");
      const created = await usersService.invite(
        authCtx,
        { email: `acc-head-${runId}@example.test`, roleKey: "teacher", appointmentRoleKeys: ["head_teacher"] },
        ctx,
      );
      expect(created.invitation.appointmentRoleKeys).toEqual(["head_teacher"]);

      const res = await invitationsService.accept(created.token, acceptInput, ctx);

      const grants = await withTenant(schoolId, (db) =>
        db.userRole.findMany({
          where: { userId: res.user.id },
          select: { role: { select: { key: true } } },
        }),
      );
      expect(grants.map((g) => g.role.key).sort()).toEqual(["head_teacher", "teacher"]);
    });

    it("expired token — GoneError INVITATION_EXPIRED", async () => {
      const { authCtx, schoolId } = await createActiveSchool("acc-expired");
      const created = await usersService.invite(
        authCtx,
        { email: `acc-expired-${runId}@example.test` },
        ctx,
      );
      await withTenant(schoolId, (db) =>
        db.invitation.update({
          where: { id: created.invitation.id },
          data: { expiresAt: new Date(Date.now() - 60_000) },
        }),
      );

      await expect(
        invitationsService.accept(created.token, acceptInput, ctx),
      ).rejects.toMatchObject({ code: "INVITATION_EXPIRED" });
    });

    it("already-accepted token — GoneError INVITATION_ALREADY_ACCEPTED", async () => {
      const { authCtx, schoolId } = await createActiveSchool("acc-twice");
      const created = await usersService.invite(
        authCtx,
        { email: `acc-twice-${runId}@example.test` },
        ctx,
      );
      await invitationsService.accept(created.token, acceptInput, ctx);

      // Second attempt with same token
      await expect(
        invitationsService.accept(created.token, acceptInput, ctx),
      ).rejects.toMatchObject({ code: "INVITATION_ALREADY_ACCEPTED" });

      // And only one user row was created for that email.
      const users = await withTenant(schoolId, (db) =>
        db.user.findMany({ where: { email: `acc-twice-${runId}@example.test` } }),
      );
      expect(users).toHaveLength(1);
    });

    it("bogus token — NotFoundError", async () => {
      const bogus = crypto.randomBytes(32).toString("base64url");
      await expect(
        invitationsService.accept(bogus, acceptInput, ctx),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("race condition — two concurrent accepts: exactly one succeeds, the other gets INVITATION_ALREADY_ACCEPTED", async () => {
      const { authCtx, schoolId } = await createActiveSchool("acc-race");
      const created = await usersService.invite(
        authCtx,
        { email: `acc-race-${runId}@example.test` },
        ctx,
      );

      // Fire both concurrently. The atomic claim (UPDATE ... WHERE
      // acceptedAt IS NULL) inside withTenant's $transaction should serialise
      // them: exactly one updates the row, the other sees count=0 and
      // throws GoneError.
      const [a, b] = await Promise.allSettled([
        invitationsService.accept(created.token, acceptInput, ctx),
        invitationsService.accept(created.token, acceptInput, ctx),
      ]);

      const fulfilled = [a, b].filter((r) => r.status === "fulfilled");
      const rejected = [a, b].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toMatchObject({ code: "INVITATION_ALREADY_ACCEPTED" });

      // Exactly one user with that email exists.
      const users = await withTenant(schoolId, (db) =>
        db.user.findMany({ where: { email: `acc-race-${runId}@example.test` } }),
      );
      expect(users).toHaveLength(1);

      // Exactly one invitation.accept audit row.
      const auditCount = await withTenant(schoolId, (db) =>
        db.auditLog.count({
          where: { action: "invitation.accept", entityId: created.invitation.id },
        }),
      );
      expect(auditCount).toBe(1);
    });
  });

  // -----------------------------------------------------------------------
  // appointment duties: per-role invite -> public DTO -> accept
  // -----------------------------------------------------------------------

  describe("appointment duties", () => {
    const acceptInput = {
      firstName: "Duty",
      lastName: "Holder",
      password: "correct horse battery staple",
      ndprConsent: true as const,
    };

    async function grantedKeys(schoolId: string, userId: string) {
      const grants = await withTenant(schoolId, (db) =>
        db.userRole.findMany({
          where: { userId },
          select: { role: { select: { key: true } } },
        }),
      );
      return grants.map((g) => g.role.key).sort();
    }

    it("teacher + each invite appointment: public DTO shows it, accept grants both, audit lists granted", async () => {
      const { authCtx, schoolId } = await createActiveSchool("appt-each");
      for (const key of INVITE_APPOINTMENT_ROLE_KEYS) {
        const created = await usersService.invite(
          authCtx,
          {
            email: `appt-${key}-${runId}@example.test`,
            roleKey: "teacher",
            appointmentRoleKeys: [key],
          },
          ctx,
        );
        expect(created.invitation.appointmentRoleKeys, key).toEqual([key]);

        const dto = await invitationsService.getByToken(created.token);
        expect(dto.roleKey, key).toBe("teacher");
        expect(dto.appointmentRoleKeys, key).toEqual([key]);

        const res = await invitationsService.accept(created.token, acceptInput, ctx);
        expect(await grantedKeys(schoolId, res.user.id), key).toEqual(["teacher", key].sort());

        const audit = await withTenant(schoolId, (db) =>
          db.auditLog.findFirst({
            where: { action: "invitation.accept", entityId: created.invitation.id },
          }),
        );
        expect((audit!.metadata as Record<string, unknown>).appointmentRoleKeys, key).toEqual([key]);
      }
    });

    it("secretary is invited as a base role and accepts with no appointment", async () => {
      const { authCtx, schoolId } = await createActiveSchool("appt-secretary");
      const created = await usersService.invite(
        authCtx,
        { email: `secretary-${runId}@example.test`, roleKey: "secretary" },
        ctx,
      );
      const dto = await invitationsService.getByToken(created.token);
      expect(dto.roleKey).toBe("secretary");
      expect(dto.appointmentRoleKeys).toEqual([]);
      const res = await invitationsService.accept(created.token, acceptInput, ctx);
      expect(await grantedKeys(schoolId, res.user.id)).toEqual(["secretary"]);
    });

    it("valid combination at the cap, duplicates deduped", async () => {
      const { authCtx, schoolId } = await createActiveSchool("appt-combo");
      const created = await usersService.invite(
        authCtx,
        {
          email: `combo-${runId}@example.test`,
          roleKey: "teacher",
          appointmentRoleKeys: ["vice_principal", "hod_coordinator", "exam_officer", "exam_officer"],
        },
        ctx,
      );
      expect(created.invitation.appointmentRoleKeys).toEqual([
        "vice_principal",
        "hod_coordinator",
        "exam_officer",
      ]);
      const res = await invitationsService.accept(created.token, acceptInput, ctx);
      expect(await grantedKeys(schoolId, res.user.id)).toEqual(
        ["teacher", "vice_principal", "hod_coordinator", "exam_officer"].sort(),
      );
    });

    it("invite refuses unknown duty, two oversight duties and over-cap duties", async () => {
      const { authCtx } = await createActiveSchool("appt-refuse");
      await expect(
        usersService.invite(
          authCtx,
          {
            email: `bad-duty-${runId}@example.test`,
            roleKey: "teacher",
            appointmentRoleKeys: ["secretary" as never],
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "INVALID_APPOINTMENT_ROLE" });
      await expect(
        usersService.invite(
          authCtx,
          {
            email: `two-oversight-${runId}@example.test`,
            roleKey: "teacher",
            appointmentRoleKeys: ["principal", "vice_principal"],
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "MULTIPLE_OVERSIGHT_APPOINTMENTS" });
      await expect(
        usersService.invite(
          authCtx,
          {
            email: `over-cap-${runId}@example.test`,
            roleKey: "teacher",
            appointmentRoleKeys: [
              "hod_coordinator",
              "exam_officer",
              "guidance_counsellor",
              "vice_principal",
            ],
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "TOO_MANY_APPOINTMENT_ROLES" });
    });

    it("admin may invite teacher + Principal, but not an admin, and cannot revoke the owner's admin invite", async () => {
      const { authCtx, schoolId } = await createActiveSchool("appt-admin");
      const { authCtx: adminCtx } = await createAdminUser(schoolId, "appt");

      const created = await usersService.invite(
        adminCtx,
        {
          email: `admin-principal-${runId}@example.test`,
          roleKey: "teacher",
          appointmentRoleKeys: ["principal"],
        },
        ctx,
      );
      expect(created.invitation.appointmentRoleKeys).toEqual(["principal"]);

      const ownerAdminInvite = await usersService.invite(
        authCtx,
        {
          email: `owner-admin-${runId}@example.test`,
          roleKey: "admin",
          appointmentRoleKeys: ["principal"],
        },
        ctx,
      );
      await expect(
        usersService.revokeInvitation(adminCtx, ownerAdminInvite.invitation.id, ctx),
      ).rejects.toMatchObject({ code: "ADMIN_OWNER_ONLY" });

      // Owner revoke succeeds and the audit records the appointment keys.
      await usersService.revokeInvitation(authCtx, ownerAdminInvite.invitation.id, ctx);
      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.findFirst({
          where: { action: "user.invite-revoke", entityId: ownerAdminInvite.invitation.id },
        }),
      );
      expect((audit!.metadata as Record<string, unknown>).appointmentRoleKeys).toEqual(["principal"]);
    });

    it("resend carries valid duties and refuses a corrupt stored invitation", async () => {
      const { authCtx, schoolId } = await createActiveSchool("appt-resend");
      const created = await usersService.invite(
        authCtx,
        {
          email: `resend-duty-${runId}@example.test`,
          roleKey: "teacher",
          appointmentRoleKeys: ["exam_officer"],
        },
        ctx,
      );
      const resent = await usersService.resendInvitation(authCtx, created.invitation.id, ctx);
      expect(resent.invitation.appointmentRoleKeys).toEqual(["exam_officer"]);

      // Corrupt the stored row the way a legacy invitation could be, then
      // resend must refuse rather than re-issue it.
      await withTenant(schoolId, (db) =>
        db.invitation.update({
          where: { id: resent.invitation.id },
          data: { appointmentRoleKeys: ["principal", "vice_principal"] },
        }),
      );
      await expect(
        usersService.resendInvitation(authCtx, resent.invitation.id, ctx),
      ).rejects.toMatchObject({ code: "MULTIPLE_OVERSIGHT_APPOINTMENTS" });
    });

    it("accept refuses an unknown stored duty and leaves the invitation usable", async () => {
      const { authCtx, schoolId } = await createActiveSchool("appt-corrupt");
      const created = await usersService.invite(
        authCtx,
        {
          email: `corrupt-duty-${runId}@example.test`,
          roleKey: "teacher",
          appointmentRoleKeys: ["exam_officer"],
        },
        ctx,
      );
      await withTenant(schoolId, (db) =>
        db.invitation.update({
          where: { id: created.invitation.id },
          data: { appointmentRoleKeys: ["superuser"] },
        }),
      );
      await expect(
        invitationsService.accept(created.token, acceptInput, ctx),
      ).rejects.toThrow(/appointment roles are invalid/);

      // Rolled back: not accepted, no user created.
      const inv = await withTenant(schoolId, (db) =>
        db.invitation.findUnique({
          where: { id: created.invitation.id },
          select: { acceptedAt: true },
        }),
      );
      expect(inv?.acceptedAt).toBeNull();
      const users = await withTenant(schoolId, (db) =>
        db.user.findMany({ where: { email: `corrupt-duty-${runId}@example.test` } }),
      );
      expect(users).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // Existing account attach (2026-12-27 urgent fix) + membership contexts
  // -----------------------------------------------------------------------

  describe("existing account attach", () => {
    const existingPassword = "ExistingPass1!";

    async function createExistingPlatformAdmin(suffix: string) {
      const home = await createActiveSchool(`home-${suffix}`);
      const email = `existing-${suffix}-${runId}@example.test`;
      const hash = await password.hashPassword(existingPassword);
      const user = await withTenant(home.schoolId, (db) =>
        db.user.create({
          data: {
            schoolId: home.schoolId,
            email,
            firstName: "Real",
            lastName: "Person",
            passwordHash: hash,
            isPlatformAdmin: true,
            emailVerified: true,
          },
          select: { id: true },
        }),
      );
      return { home, email, userId: user.id };
    }

    it("platform admin accepting a teacher invite elsewhere: wrong password is a clear error and does not consume the invite; correct password attaches a separate membership", async () => {
      const { home, email, userId: homeUserId } = await createExistingPlatformAdmin("attach");
      const invited = await createActiveSchool("attach-invited");
      const created = await usersService.invite(
        invited.authCtx,
        { email, roleKey: "teacher" },
        ctx,
      );

      const dto = await invitationsService.getByToken(created.token);
      expect(dto.existingAccount).toBe(true);
      expect(dto.context).toBe("STAFF");

      await expect(
        invitationsService.accept(
          created.token,
          { firstName: "Real", lastName: "Corrected", password: "DifferentPass1!", ndprConsent: true },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "EXISTING_ACCOUNT_PASSWORD_MISMATCH" });

      const invAfterWrong = await withTenant(invited.schoolId, (db) =>
        db.invitation.findUnique({ where: { id: created.invitation.id }, select: { acceptedAt: true } }),
      );
      expect(invAfterWrong?.acceptedAt).toBeNull();

      const res = await invitationsService.accept(
        created.token,
        { firstName: "Real", lastName: "Corrected", password: existingPassword, ndprConsent: true },
        ctx,
      );
      expect(res.attachedExistingAccount).toBe(true);
      expect(res.context).toBe("STAFF");
      expect(res.school.id).toBe(invited.schoolId);
      expect(res.user.id).not.toBe(homeUserId);
      expect(res.user.lastName).toBe("Corrected");

      // Separate membership: teacher role only at the invited school,
      // platform-admin flag NOT copied, home membership untouched.
      const membership = await withTenant(invited.schoolId, (db) =>
        db.user.findUnique({
          where: { id: res.user.id },
          select: { isPlatformAdmin: true, roles: { select: { role: { select: { key: true } } } } },
        }),
      );
      expect(membership?.isPlatformAdmin).toBe(false);
      expect(membership?.roles.map((r) => r.role.key)).toEqual(["teacher"]);
      const homeUser = await withTenant(home.schoolId, (db) =>
        db.user.findUnique({
          where: { id: homeUserId },
          select: { isPlatformAdmin: true, lastName: true, roles: { select: { role: { select: { key: true } } } } },
        }),
      );
      expect(homeUser?.isPlatformAdmin).toBe(true);
      expect(homeUser?.lastName).toBe("Person");
      expect(homeUser?.roles.map((r) => r.role.key)).not.toContain("teacher");

      const audit = await withTenant(invited.schoolId, (db) =>
        db.auditLog.findFirst({ where: { action: "invitation.accept", userId: res.user.id } }),
      );
      const meta = audit!.metadata as Record<string, unknown>;
      expect(meta.context).toBe("STAFF");
      expect(meta.attachedExistingAccount).toBe(true);

      // Login with the shared password and no school code must ask for an
      // explicit school choice; with the invited school's code it enters
      // exactly that membership.
      const choice = await authService.login({ email, password: existingPassword }, ctx);
      expect(choice).toMatchObject({ requiresSchoolSelection: true });
      if ("requiresSchoolSelection" in choice && choice.requiresSchoolSelection) {
        expect(choice.memberships.map((m) => m.schoolId).sort()).toEqual(
          [home.schoolId, invited.schoolId].sort(),
        );
        const invitedChoice = choice.memberships.find((m) => m.schoolId === invited.schoolId)!;
        const entered = await authService.login(
          { email, password: existingPassword, schoolCode: invitedChoice.schoolCode },
          ctx,
        );
        expect(entered).toMatchObject({ requiresTwoFactor: false });
        if ("user" in entered) {
          expect(entered.user.id).toBe(res.user.id);
          expect(entered.school.id).toBe(invited.schoolId);
        }
      }
    });

    it("existing membership at the SAME school: role attaches to it, no duplicate user", async () => {
      const school = await createActiveSchool("same-school");
      const email = `same-${runId}@example.test`;
      const hash = await password.hashPassword(existingPassword);
      const user = await withTenant(school.schoolId, (db) =>
        db.user.create({
          data: {
            schoolId: school.schoolId, email, firstName: "Same", lastName: "Old",
            passwordHash: hash, emailVerified: true,
          },
          select: { id: true },
        }),
      );
      // Invite issued directly (the invite API refuses same-school emails;
      // accept must still behave if one exists, e.g. issued before the
      // account was created).
      const rawToken = `same-school-token-${runId}-0123456789abcdef`;
      const cryptoMod = await import("node:crypto");
      const tokenHash = cryptoMod.createHash("sha256").update(rawToken).digest("hex");
      await withTenant(school.schoolId, (db) =>
        db.invitation.create({
          data: {
            schoolId: school.schoolId, email, roleKey: "teacher",
            tokenHash, invitedBy: school.ownerId,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        }),
      );
      const res = await invitationsService.accept(
        rawToken,
        { firstName: "Same", lastName: "Corrected", password: existingPassword, ndprConsent: true },
        ctx,
      );
      expect(res.user.id).toBe(user.id);
      expect(res.attachedExistingAccount).toBe(true);
      expect(res.user.lastName).toBe("Corrected");
      const count = await withTenant(school.schoolId, (db) =>
        db.user.count({ where: { email } }),
      );
      expect(count).toBe(1);
      const grants = await withTenant(school.schoolId, (db) =>
        db.userRole.findMany({ where: { userId: user.id }, select: { role: { select: { key: true } } } }),
      );
      expect(grants.map((g) => g.role.key)).toEqual(["teacher"]);
    });
  });

});
