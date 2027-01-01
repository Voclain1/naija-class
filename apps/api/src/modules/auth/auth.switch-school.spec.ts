import { createHash } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { signupOwnerSchema } from "@school-kit/types";

import { FeatureSwitchesService } from "../../common/features/feature-switches.service";
import { AuthService } from "./auth.service";

// Integration spec — real Postgres, same style as auth.login.spec.ts.
// Branches: one administrator, two separate schools. Switching must
// re-prove the target school's password; sharing an email across
// memberships must never by itself grant entry to the other school.
// Entitlement (2026-12-30): free for pioneer schools, a paying-school
// feature after the pioneer period — a free school with no entitlement is
// refused add/switch. Phase A: pioneer is a dated status on the school
// (pioneerGrantedAt/pioneerEndsAt); the operator `branches` switch remains
// as an independent manual grant (source "manual").

describe("AuthService.switchSchool (branches)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  // A clock that jumps past the feature-switch cache TTL on every
  // read, so turning the pioneer grant off in the gate test is seen
  // at once instead of within the production 30s staleness bound.
  let tick = 0;
  const service = new AuthService(
    undefined,
    undefined,
    undefined,
    new FeatureSwitchesService({ get: () => undefined } as never, () => (tick += 31_000)),
  );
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

  async function loginA() {
    const login = await service.login(
      { email, password: passwordA, schoolCode: `branch-a-${runId}` },
      ctx,
    );
    if (login.requiresTwoFactor || login.passwordUpdateRequired || login.requiresSchoolSelection) {
      throw new Error("expected session");
    }
    return contextFor(schoolA, userA, login.token);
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
    schoolA = a.school.id;
    userA = a.user.id;
    // Manual grant: school A is on the free plan, entitled only while
    // the operator's `branches` switch is on for it.
    await basePrisma.school.update({
      where: { id: schoolA },
      data: { featureSwitches: { branches: true } },
    });
    // Public signup refuses the same email again, so school B comes
    // through addSchool — owner-only, current password re-proved.
    const authCtx = await contextFor(schoolA, userA, a.token);
    const b = await service.addSchool(
      authCtx,
      { schoolName: "Branch College", currentPassword: passwordA, password: passwordB },
      ctx,
    );
    cleanup.add(b.school.id);
    schoolB = b.school.id;
    // addSchool generates the slug from the name; pin it to the code
    // the switch tests below use.
    await basePrisma.school.update({
      where: { id: schoolB },
      data: { slug: `branch-b-${runId}` },
    });
  });

  afterAll(async () => {
    for (const id of cleanup) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  it("wrong target password refuses and keeps the current session", async () => {
    const authCtx = await loginA();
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
    const authCtx = await loginA();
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
    const authCtx = await loginA();
    await expect(
      service.switchSchool(authCtx, { schoolCode: `branch-a-${runId}`, password: passwordA }, ctx),
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    await expect(
      service.switchSchool(authCtx, { schoolCode: "no-such-school", password: passwordA }, ctx),
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
  });

  it("a free school with no pioneer grant cannot add or switch; a paid plan can", async () => {
    // Pioneer period over for both schools: grant off, still free.
    await basePrisma.school.update({
      where: { id: schoolA },
      data: { featureSwitches: {} },
    });
    const authCtx = await loginA();
    await expect(
      service.switchSchool(authCtx, { schoolCode: `branch-b-${runId}`, password: passwordB }, ctx),
    ).rejects.toMatchObject({ code: "BRANCHES_NOT_ENTITLED" });
    await expect(
      service.addSchool(
        authCtx,
        { schoolName: "Branch Annex", currentPassword: passwordA, password: passwordB },
        ctx,
      ),
    ).rejects.toMatchObject({ code: "BRANCHES_NOT_ENTITLED" });
    expect(await service.branchesEntitlement(schoolA)).toMatchObject({
      entitled: false,
      source: "none",
    });

    // Paying school: entitled with no grant.
    await basePrisma.school.update({
      where: { id: schoolA },
      data: { plan: "STARTER" },
    });
    expect(await service.branchesEntitlement(schoolA)).toMatchObject({
      entitled: true,
      source: "paid",
    });
    const switched = await service.switchSchool(
      authCtx,
      { schoolCode: `branch-b-${runId}`, password: passwordB },
      ctx,
    );
    if (switched.requiresTwoFactor || switched.passwordUpdateRequired) {
      throw new Error("expected session");
    }
    expect(switched.school.id).toBe(schoolB);
  });

  it("pioneer-active free school can switch with the manual switch off; ended cannot", async () => {
    const day = 86_400_000;
    // Free plan, manual switch off, pioneer period live: entitled as pioneer.
    await basePrisma.school.update({
      where: { id: schoolA },
      data: {
        plan: "FREE",
        featureSwitches: {},
        pioneerGrantedAt: new Date(Date.now() - day),
        pioneerEndsAt: new Date(Date.now() + day),
      },
    });
    expect(await service.branchesEntitlement(schoolA)).toMatchObject({
      entitled: true,
      source: "pioneer",
    });
    const authCtx = await loginA();
    const switched = await service.switchSchool(
      authCtx,
      { schoolCode: `branch-b-${runId}`, password: passwordB },
      ctx,
    );
    if (switched.requiresTwoFactor || switched.passwordUpdateRequired) {
      throw new Error("expected session");
    }
    expect(switched.school.id).toBe(schoolB);

    // Pioneer ended, still free, switch still off: refused again. The
    // either-side rule does not save it — school B is free and unmarked.
    await basePrisma.school.update({
      where: { id: schoolA },
      data: { pioneerEndsAt: new Date(Date.now() - 1000) },
    });
    expect(await service.branchesEntitlement(schoolA)).toMatchObject({
      entitled: false,
      source: "none",
    });
    const backCtx = await loginA();
    await expect(
      service.switchSchool(backCtx, { schoolCode: `branch-b-${runId}`, password: passwordB }, ctx),
    ).rejects.toMatchObject({ code: "BRANCHES_NOT_ENTITLED" });

    // Either side entitled is enough: pioneer on the TARGET side alone
    // lets the (unentitled) current school switch into it.
    await basePrisma.school.update({
      where: { id: schoolB },
      data: { pioneerGrantedAt: new Date(Date.now() - day), pioneerEndsAt: null },
    });
    const eitherCtx = await loginA();
    const either = await service.switchSchool(
      eitherCtx,
      { schoolCode: `branch-b-${runId}`, password: passwordB },
      ctx,
    );
    if (either.requiresTwoFactor || either.passwordUpdateRequired) {
      throw new Error("expected session");
    }
    expect(either.school.id).toBe(schoolB);

    // Leave the fixtures as the previous test left them.
    await basePrisma.school.update({
      where: { id: schoolA },
      data: { plan: "STARTER", pioneerGrantedAt: null, pioneerEndsAt: null },
    });
    await basePrisma.school.update({
      where: { id: schoolB },
      data: { pioneerGrantedAt: null, pioneerEndsAt: null },
    });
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
