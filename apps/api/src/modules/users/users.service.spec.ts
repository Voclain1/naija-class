import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { ForbiddenError } from "@school-kit/types";

import { AuthService } from "../auth/auth.service";
import { InvitationsService } from "../invitations/invitations.service";
import { UsersService } from "./users.service";

// Integration spec — talks to real Postgres. Same rationale as
// schools.service.spec.ts and auth.service.spec.ts: the bug classes we
// care about (RLS, audit redaction, ACTIVE-vs-ONBOARDING gating, pending-
// invitation dedupe) only manifest against real rows.
//
// Each test creates its OWN school via the real signupOwner path so tests
// are independent and we exercise the realistic post-signup state.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 1_000_000_00).toString().padStart(8, "0");
  return `+23488${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

describe("UsersService (Slice 7)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const ctx = { ipAddress: "127.0.0.1", userAgent: "vitest" };

  const authService = new AuthService();
  const usersService = new UsersService();

  const schoolIdsToCleanup = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIdsToCleanup) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  // Creates a fresh school + owner via the real signup flow, then immediately
  // walks through onboarding to ACTIVE so the invite gate (status===ACTIVE)
  // is satisfied. Returns the owner's AuthContext.
  async function createActiveSchool(suffix: string) {
    const signed = await authService.signupOwner(
      {
        schoolName: `Users Spec Academy ${suffix}`,
        schoolSlug: `us-${suffix}-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `owner-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "Correct-Horse-9",
        ndprConsent: true,
      },
      ctx,
    );
    schoolIdsToCleanup.add(signed.school.id);

    // Flip status to ACTIVE directly so we don't have to walk the whole
    // wizard for tests that aren't about onboarding.
    await basePrisma.school.update({
      where: { id: signed.school.id },
      data: { status: "ACTIVE", onboardingStep: 5 },
    });

    return {
      schoolId: signed.school.id,
      userId: signed.user.id,
      authCtx: {
        sessionId: "sess-placeholder",
        userId: signed.user.id,
        schoolId: signed.school.id,
      },
    };
  }

  // Creates an admin user inside an existing school. Same helper as
  // schools.service.spec.ts — direct withTenant insert because there's no
  // public "create-user-without-invitation" path.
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
          passwordHash: "argon2id$placeholder",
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

  // -----------------------------------------------------------------------
  // invite — happy path + audit
  // -----------------------------------------------------------------------

  describe("invite", () => {
    it("owner invites — creates invitation row with hashed token, writes user.invite audit row", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-owner");

      const result = await usersService.invite(
        authCtx,
        { email: `invitee-1-${runId}@example.test`, firstName: "Iva", lastName: "Invitee" },
        ctx,
      );

      // Returned shape
      expect(result.invitation.email).toBe(`invitee-1-${runId}@example.test`);
      expect(result.invitation.firstName).toBe("Iva");
      expect(result.invitation.lastName).toBe("Invitee");
      expect(result.invitation.roleKey).toBe("admin");
      expect(result.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
      expect(result.acceptUrl).toContain(`/invitations/${result.token}`);

      // Invitation row was persisted with the HASH not the raw token.
      const rows = await withTenant(schoolId, (db) =>
        db.invitation.findMany({
          where: { email: `invitee-1-${runId}@example.test` },
          select: { tokenHash: true, firstName: true, lastName: true },
        }),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].tokenHash).not.toBe(result.token);
      expect(rows[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(rows[0].firstName).toBe("Iva");
      expect(rows[0].lastName).toBe("Invitee");

      // Audit row written with redacted email, no raw token in metadata.
      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.findFirst({ where: { schoolId, action: "user.invite" } }),
      );
      expect(audit).toBeTruthy();
      const meta = audit!.metadata as Record<string, unknown>;
      expect(meta.roleKey).toBe("admin");
      // Redacted: not the literal email
      expect(meta.email).not.toBe(`invitee-1-${runId}@example.test`);
      // And no token anywhere in the audit metadata
      expect(JSON.stringify(meta)).not.toContain(result.token);
    });

    it("admin invites a teacher — succeeds; an admin invitation is owner-only", async () => {
      const { schoolId } = await createActiveSchool("inv-admin");
      const { authCtx: adminCtx } = await createAdminUser(schoolId, "inv-admin");

      const result = await usersService.invite(
        adminCtx,
        { email: `invitee-2-${runId}@example.test`, roleKey: "teacher" },
        ctx,
      );
      expect(result.invitation.id).toBeDefined();

      // Default roleKey is admin, and explicit admin alike: an admin must
      // not mint another admin through invitations.
      await expect(
        usersService.invite(adminCtx, { email: `invitee-2b-${runId}@example.test` }, ctx),
      ).rejects.toMatchObject({ code: "ADMIN_OWNER_ONLY" });
      await expect(
        usersService.invite(adminCtx, { email: `invitee-2c-${runId}@example.test`, roleKey: "admin" }, ctx),
      ).rejects.toMatchObject({ code: "ADMIN_OWNER_ONLY" });
    });

    it("user without owner/admin grant — ForbiddenError", async () => {
      const { schoolId } = await createActiveSchool("inv-nope");
      const { authCtx: noRoleCtx } = await withTenant(schoolId, async (db) => {
        const u = await db.user.create({
          data: {
            schoolId,
            firstName: "No",
            lastName: "Role",
            email: `norole-inv-${runId}@example.test`,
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
        usersService.invite(
          noRoleCtx,
          { email: `nope-${runId}@example.test` },
          ctx,
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it("school still ONBOARDING — ConflictError SCHOOL_NOT_ACTIVE", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-onb");
      // Reverse to ONBOARDING so the gate kicks in.
      await basePrisma.school.update({
        where: { id: schoolId },
        data: { status: "ONBOARDING", onboardingStep: 2 },
      });

      await expect(
        usersService.invite(
          authCtx,
          { email: `onboard-${runId}@example.test` },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "SCHOOL_NOT_ACTIVE" });
    });

    it("invite for email already a user in this school — ConflictError EMAIL_TAKEN", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-dup-user");

      // Plant a user with the target email.
      const targetEmail = `existing-${runId}@example.test`;
      await withTenant(schoolId, async (db) => {
        await db.user.create({
          data: {
            schoolId,
            firstName: "Existing",
            lastName: "Body",
            email: targetEmail,
            phone: randomPhone(),
            passwordHash: "argon2id$placeholder",
          },
        });
      });

      await expect(
        usersService.invite(authCtx, { email: targetEmail }, ctx),
      ).rejects.toMatchObject({ code: "EMAIL_TAKEN" });
    });

    it("invite for email with pending unexpired invitation — ConflictError INVITATION_ALREADY_PENDING", async () => {
      const { authCtx } = await createActiveSchool("inv-dup-inv");
      const targetEmail = `dup-pending-${runId}@example.test`;

      // First invite OK
      await usersService.invite(authCtx, { email: targetEmail }, ctx);
      // Second invite for same email should be rejected
      await expect(
        usersService.invite(authCtx, { email: targetEmail }, ctx),
      ).rejects.toMatchObject({ code: "INVITATION_ALREADY_PENDING" });
    });

    it("roleKey: 'bursar' — creates a bursar invitation (slice 15)", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-bursar");

      const result = await usersService.invite(
        authCtx,
        { email: `bursar-invitee-${runId}@example.test`, roleKey: "bursar" },
        ctx,
      );

      expect(result.invitation.roleKey).toBe("bursar");

      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.findFirst({ where: { schoolId, action: "user.invite", entityId: result.invitation.id } }),
      );
      const meta = audit!.metadata as Record<string, unknown>;
      expect(meta.roleKey).toBe("bursar");
    });

    it("roleKey: 'teacher' — creates a teacher invitation (2026-07-31)", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-teacher");

      const result = await usersService.invite(
        authCtx,
        { email: `teacher-invitee-${runId}@example.test`, roleKey: "teacher" },
        ctx,
      );

      expect(result.invitation.roleKey).toBe("teacher");

      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.findFirst({ where: { schoolId, action: "user.invite", entityId: result.invitation.id } }),
      );
      const meta = audit!.metadata as Record<string, unknown>;
      expect(meta.roleKey).toBe("teacher");
    });

    it("roleKey omitted — defaults to admin (unchanged pre-slice-15 behaviour)", async () => {
      const { authCtx } = await createActiveSchool("inv-default-role");

      const result = await usersService.invite(
        authCtx,
        { email: `default-role-${runId}@example.test` },
        ctx,
      );

      expect(result.invitation.roleKey).toBe("admin");
    });

    it("roleKey outside the allow-list — ValidationError INVALID_ROLE_KEY (defence-in-depth for direct callers bypassing the Zod pipe)", async () => {
      const { authCtx } = await createActiveSchool("inv-bad-role");

      await expect(
        usersService.invite(
          authCtx,
          // @ts-expect-error — deliberately passing a value outside the TS union
          // to exercise the runtime allow-list re-check a raw/untyped caller
          // (or a stale client) could otherwise slip past.
          { email: `bad-role-${runId}@example.test`, roleKey: "owner" },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "INVALID_ROLE_KEY" });
    });

    it("accept URL respects WEB_BASE_URL env var", async () => {
      const { authCtx } = await createActiveSchool("inv-url");

      const original = process.env.WEB_BASE_URL;
      process.env.WEB_BASE_URL = "https://prod.example.test";
      try {
        const result = await usersService.invite(
          authCtx,
          { email: `url-${runId}@example.test` },
          ctx,
        );
        expect(result.acceptUrl.startsWith("https://prod.example.test/invitations/")).toBe(true);
      } finally {
        if (original === undefined) delete process.env.WEB_BASE_URL;
        else process.env.WEB_BASE_URL = original;
      }
    });
  });

  // -----------------------------------------------------------------------
  // listUsers / listPendingInvitations
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // resendInvitation / revokeInvitation (2026-10-08)
  // -----------------------------------------------------------------------

  describe("staff access list (#626)", () => {
    it("listUsers includes the signed-in owner, marked isSelf", async () => {
      const { authCtx } = await createActiveSchool("list-self-owner");
      const users = await usersService.listUsers(authCtx);
      const self = users.find((u) => u.id === authCtx.userId);
      expect(self?.isSelf).toBe(true);
      expect(self?.roles.map((r) => r.key)).toContain("owner");
    });

    it("invite rejects a non-appointment extra duty", async () => {
      const { authCtx } = await createActiveSchool("inv-bad-appt");
      await expect(
        usersService.invite(
          authCtx,
          // Direct service caller bypassing Zod, as in the roleKey guard.
          { email: `bad-appt-${runId}@example.test`, roleKey: "teacher", appointmentRoleKeys: ["bursar" as never] },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "INVALID_APPOINTMENT_ROLE" });
    });
  });

  describe("resend and revoke", () => {
    const invitations = new InvitationsService();

    it("resend issues a fresh link for the same person and role, and the old link stops working", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-resend");
      const first = await usersService.invite(
        authCtx,
        { email: `resend-${runId}@example.test`, firstName: "Rex", lastName: "Resent", roleKey: "bursar" },
        ctx,
      );

      const second = await usersService.resendInvitation(authCtx, first.invitation.id, ctx);

      expect(second.invitation.id).not.toBe(first.invitation.id);
      expect(second.invitation).toMatchObject({
        email: `resend-${runId}@example.test`,
        firstName: "Rex",
        lastName: "Resent",
        roleKey: "bursar",
      });
      await expect(invitations.getByToken(first.token)).rejects.toMatchObject({ code: "INVITATION_EXPIRED" });
      await expect(invitations.getByToken(second.token)).resolves.toMatchObject({ email: `resend-${runId}@example.test` });

      const pending = await usersService.listPendingInvitations(authCtx);
      expect(pending.map((p) => p.id)).toEqual([second.invitation.id]);
      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.findFirst({ where: { action: "user.invite-resend", entityId: second.invitation.id } }),
      );
      expect(audit?.metadata).toMatchObject({ replaces: first.invitation.id, roleKey: "bursar" });
      expect(JSON.stringify(audit?.metadata)).not.toContain(`resend-${runId}@example.test`);
    });

    it("resend also revives an invitation that already expired", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-resend-exp");
      const first = await usersService.invite(authCtx, { email: `late-${runId}@example.test` }, ctx);
      await withTenant(schoolId, (db) =>
        db.invitation.update({ where: { id: first.invitation.id }, data: { expiresAt: new Date(Date.now() - 1000) } }),
      );

      const second = await usersService.resendInvitation(authCtx, first.invitation.id, ctx);
      await expect(invitations.getByToken(second.token)).resolves.toBeTruthy();
    });

    it("revoke kills the link and drops it from the pending list; a second revoke is refused", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-revoke");
      const first = await usersService.invite(authCtx, { email: `wrong-${runId}@example.test` }, ctx);

      const revoked = await usersService.revokeInvitation(authCtx, first.invitation.id, ctx);
      expect(revoked.invitationId).toBe(first.invitation.id);
      await expect(invitations.getByToken(first.token)).rejects.toMatchObject({ code: "INVITATION_EXPIRED" });
      expect(await usersService.listPendingInvitations(authCtx)).toEqual([]);
      await expect(usersService.revokeInvitation(authCtx, first.invitation.id, ctx)).rejects.toMatchObject({
        code: "NO_PENDING_INVITATION",
      });

      const audit = await withTenant(schoolId, (db) =>
        db.auditLog.count({ where: { action: "user.invite-revoke", entityId: first.invitation.id } }),
      );
      expect(audit).toBe(1);
    });

    it("another school's invitation, an owner invitation, or a malformed id is not found", async () => {
      const a = await createActiveSchool("inv-x-a");
      const b = await createActiveSchool("inv-x-b");
      const theirs = await usersService.invite(b.authCtx, { email: `theirs-${runId}@example.test` }, ctx);
      const owner = await withTenant(a.schoolId, (db) =>
        db.invitation.create({
          data: {
            schoolId: a.schoolId,
            email: `owner-inv-${runId}@example.test`,
            roleKey: "owner",
            tokenHash: `hash-owner-${runId}`,
            invitedBy: a.userId,
            expiresAt: new Date(Date.now() + 60_000),
          },
          select: { id: true },
        }),
      );

      for (const id of [theirs.invitation.id, owner.id, "not-a-uuid"]) {
        await expect(usersService.resendInvitation(a.authCtx, id, ctx)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(usersService.revokeInvitation(a.authCtx, id, ctx)).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      // The other school's link still works.
      await expect(invitations.getByToken(theirs.token)).resolves.toBeTruthy();
    });

    it("resend is refused once the person has already joined", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-joined");
      const first = await usersService.invite(authCtx, { email: `joined-${runId}@example.test` }, ctx);
      await withTenant(schoolId, (db) =>
        db.invitation.update({ where: { id: first.invitation.id }, data: { acceptedAt: new Date() } }),
      );
      await expect(usersService.resendInvitation(authCtx, first.invitation.id, ctx)).rejects.toMatchObject({
        code: "INVITATION_ALREADY_ACCEPTED",
      });
    });

    it("a teacher cannot resend or revoke", async () => {
      const { authCtx, schoolId } = await createActiveSchool("inv-rr-teacher");
      const first = await usersService.invite(authCtx, { email: `t-target-${runId}@example.test` }, ctx);
      const teacherRole = await basePrisma.role.findFirstOrThrow({
        where: { schoolId: null, key: "teacher", isSystem: true },
        select: { id: true },
      });
      const teacher = await withTenant(schoolId, async (db) => {
        const user = await db.user.create({
          data: {
            schoolId,
            firstName: "Tess",
            lastName: "Teacher",
            email: `teacher-inv-${runId}@example.test`,
            phone: randomPhone(),
            passwordHash: "argon2id$placeholder",
          },
          select: { id: true },
        });
        await db.userRole.create({ data: { userId: user.id, roleId: teacherRole.id } });
        return { sessionId: "sess-placeholder", userId: user.id, schoolId };
      });
      await expect(usersService.resendInvitation(teacher, first.invitation.id, ctx)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(usersService.revokeInvitation(teacher, first.invitation.id, ctx)).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  describe("listUsers", () => {
    it("includes the requester (isSelf) alongside other users", async () => {
      const { authCtx, schoolId, userId } = await createActiveSchool("list-others");

      // Create another user so the list isn't only the requester.
      const other = await createAdminUser(schoolId, "list-others");

      const users = await usersService.listUsers(authCtx);
      expect(users.find((u) => u.id === userId)?.isSelf).toBe(true);
      expect(users.find((u) => u.id === other.userId)?.isSelf).toBe(false);
    });

    // 2026-10-10: has-profile rides on each row, so the staff roster no longer
    // pages GET /teacher-profiles (which stopped at 200) to learn it.
    it("carries each user's teacher profile id, or null", async () => {
      const { authCtx, schoolId } = await createActiveSchool("list-profile");
      const { userId: withId } = await createAdminUser(schoolId, "list-profile-a");
      const { userId: withoutId } = await createAdminUser(schoolId, "list-profile-b");
      const profile = await withTenant(schoolId, (db) =>
        db.teacherProfile.create({ data: { schoolId, userId: withId, staffNumber: `SN-${runId}` }, select: { id: true } }),
      );

      const users = await usersService.listUsers(authCtx);
      expect(users.find((u) => u.id === withId)?.teacherProfileId).toBe(profile.id);
      expect(users.find((u) => u.id === withoutId)?.teacherProfileId).toBeNull();
    });

    it("rejects callers without owner/admin role", async () => {
      const { schoolId } = await createActiveSchool("list-nope");
      const { authCtx: noRoleCtx } = await withTenant(schoolId, async (db) => {
        const u = await db.user.create({
          data: {
            schoolId,
            firstName: "No",
            lastName: "Role",
            email: `list-norole-${runId}@example.test`,
            phone: randomPhone(),
            passwordHash: "argon2id$placeholder",
          },
          select: { id: true },
        });
        return {
          authCtx: { sessionId: "sess-placeholder", userId: u.id, schoolId },
        };
      });

      await expect(usersService.listUsers(noRoleCtx)).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  describe("listPendingInvitations", () => {
    it("returns only invitations that are not accepted AND not expired, with inviter denormalised", async () => {
      const { authCtx, schoolId, userId } = await createActiveSchool("list-inv");

      // Create three invitations: one fresh, one already accepted, one expired.
      const fresh = await usersService.invite(
        authCtx,
        { email: `fresh-${runId}@example.test` },
        ctx,
      );
      const accepted = await usersService.invite(
        authCtx,
        { email: `accepted-${runId}@example.test` },
        ctx,
      );
      const expired = await usersService.invite(
        authCtx,
        { email: `expired-${runId}@example.test` },
        ctx,
      );

      // Mark one accepted, push another into the past.
      await withTenant(schoolId, async (db) => {
        await db.invitation.update({
          where: { id: accepted.invitation.id },
          data: { acceptedAt: new Date() },
        });
        await db.invitation.update({
          where: { id: expired.invitation.id },
          data: { expiresAt: new Date(Date.now() - 60_000) },
        });
      });

      const pending = await usersService.listPendingInvitations(authCtx);
      const emails = pending.map((p) => p.email);
      expect(emails).toContain(`fresh-${runId}@example.test`);
      expect(emails).not.toContain(`accepted-${runId}@example.test`);
      expect(emails).not.toContain(`expired-${runId}@example.test`);

      const freshOut = pending.find((p) => p.id === fresh.invitation.id);
      expect(freshOut?.invitedBy.id).toBe(userId);
      expect(freshOut?.invitedBy.firstName).toBe("Owen");
    });
  });
});
