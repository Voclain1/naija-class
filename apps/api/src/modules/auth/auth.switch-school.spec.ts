import { createHash } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { signupOwnerSchema } from "@school-kit/types";

import { AuthService } from "./auth.service";

// Integration spec — real Postgres, same style as auth.login.spec.ts.
// Branches: one administrator, two separate schools. Switching must
// re-prove the target school's password; sharing an email across
// memberships must never by itself grant entry to the other school.

describe("AuthService.switchSchool (branches)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const service = new AuthService();
  const ctx = { ipAddress: "127.0.0.1", userAgent: "vitest" };
  const email = `branch-${runId}@example.test`;
  const passwordA = "Correct-Horse-9";
  const passwordB = "Different-Horse-7";
  const cleanup = new Set<string>();
  let schoolA: string;
  let schoolB: string;
  let userA: string;

  async function signup(schoolName: string, slug: string, password: string, phone: string) {
    const r = await service.signupOwner(
      signupOwnerSchema.parse({
        schoolName,
        schoolSlug: slug,
        ownerFirstName: "Ada",
        ownerLastName: "Admin",
        ownerEmail: email,
        ownerPhone: phone,
        password,
        ndprConsent: true as const,
      }),
      ctx,
    );
    cleanup.add(r.school.id);
    return r;
  }

  async function contextFor(schoolId: string, userId: string, token: string) {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const session = await withTenant(schoolId, (db) =>
      db.session.findFirstOrThrow({ where: { userId, tokenHash }, select: { id: true } }),
    );
    return { sessionId: session.id, userId, schoolId };
  }

  beforeAll(async () => {
    const a = await signup("Branch Nursery", `branch-a-${runId}`, passwordA, "+2348050000011");
    const b = await signup("Branch College", `branch-b-${runId}`, passwordB, "+2348050000022");
    schoolA = a.school.id;
    schoolB = b.school.id;
    userA = a.user.id;
  });

  afterAll(async () => {
    for (const id of cleanup) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  it("wrong target password refuses and keeps the current session", async () => {
    const login = await service.login(
      { email, password: passwordA, schoolCode: `branch-a-${runId}` },
      ctx,
    );
    if (login.requiresTwoFactor || login.passwordUpdateRequired || login.requiresSchoolSelection) {
      throw new Error("expected session");
    }
    const authCtx = await contextFor(schoolA, userA, login.token);
    // School A's password is not school B's password.
    await expect(
      service.switchSchool(authCtx, { schoolCode: `branch-b-${runId}`, password: passwordA }, ctx),
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    const stillThere = await withTenant(schoolA, (db) =>
      db.session.findUnique({ where: { id: authCtx.sessionId } }),
    );
    expect(stillThere).not.toBeNull();
  });

  it("correct target password switches, revokes the old session, audits in the target", async () => {
    const login = await service.login(
      { email, password: passwordA, schoolCode: `branch-a-${runId}` },
      ctx,
    );
    if (login.requiresTwoFactor || login.passwordUpdateRequired || login.requiresSchoolSelection) {
      throw new Error("expected session");
    }
    const authCtx = await contextFor(schoolA, userA, login.token);
    const switched = await service.switchSchool(
      authCtx,
      { schoolCode: `branch-b-${runId}`, password: passwordB },
      ctx,
    );
    if (switched.requiresTwoFactor || switched.passwordUpdateRequired) {
      throw new Error("expected session");
    }
    expect(switched.school.id).toBe(schoolB);
    const oldSession = await withTenant(schoolA, (db) =>
      db.session.findUnique({ where: { id: authCtx.sessionId } }),
    );
    expect(oldSession).toBeNull();
    const audits = await withTenant(schoolB, (db) =>
      db.auditLog.findMany({ where: { action: "auth.school_switched" } }),
    );
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });

  it("refuses switching to the current school and to a school with no membership", async () => {
    const login = await service.login(
      { email, password: passwordA, schoolCode: `branch-a-${runId}` },
      ctx,
    );
    if (login.requiresTwoFactor || login.passwordUpdateRequired || login.requiresSchoolSelection) {
      throw new Error("expected session");
    }
    const authCtx = await contextFor(schoolA, userA, login.token);
    await expect(
      service.switchSchool(authCtx, { schoolCode: `branch-a-${runId}`, password: passwordA }, ctx),
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    await expect(
      service.switchSchool(authCtx, { schoolCode: "no-such-school", password: passwordA }, ctx),
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
  });

  it("support sessions cannot switch", async () => {
    await expect(
      service.switchSchool(
        {
          sessionId: "support",
          userId: "platform-admin",
          schoolId: schoolA,
          support: {
            supportSessionId: "s1",
            scope: "SETUP",
            reason: "test",
            expiresAt: new Date().toISOString(),
          },
        },
        { schoolCode: `branch-b-${runId}`, password: passwordB },
        ctx,
      ),
    ).rejects.toMatchObject({ code: "SUPPORT_SESSION" });
  });
});
