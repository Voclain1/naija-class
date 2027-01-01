import * as fs from "node:fs";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Test } from "@nestjs/testing";
import { ConfigModule } from "@nestjs/config";
import { APP_FILTER } from "@nestjs/core";
import { Global, Module, type INestApplication } from "@nestjs/common";
import request from "supertest";

import {
  DEFAULT_CLASS_LEVELS,
  DEFAULT_GRADE_BOUNDARIES,
  DEFAULT_GRADING_COMPONENTS,
  SUBJECT_CATALOGUE,
  basePrisma,
  withTenant,
} from "@school-kit/db";
import { AuthService } from "../modules/auth/auth.service";
import * as password from "../common/auth/password";
import { REDIS_AUTH_CLIENT } from "../common/auth/redis-auth.provider";
import { createSession } from "../common/auth/sessions";

import { HttpExceptionFilter } from "../common/http-exception.filter";
import { FeatureSwitchesService } from "../common/features/feature-switches.service";
import { PlatformAdminModule } from "../modules/platform-admin/platform-admin.module";
import { listPublicSchoolCodes } from "../common/slug/school-code";
import { InvitationsModule } from "../modules/invitations/invitations.module";

// Platform super-admin — internal, read-only, cross-tenant admin surface
// (2026-08-02). Same real-HTTP-through-the-real-guard discipline as
// portal-payments.controller.spec.ts: `PlatformAdminGuard` IS the code path
// a real request runs, so a rejection here is the same 403/401 a real
// request would get. This spec is the acceptance test named in the
// approved plan-first: role-rejection, flag-check, positive cross-tenant
// proof, allow-listed-shape assertion, import-boundary check, audit
// logging.

// apps/api compiles under CommonJS (NestJS/webpack) — __dirname is a
// native CommonJS global here, unlike the workspace's ESM packages
// (see CLAUDE.md's "ESM module resolution" note, which is about
// packages/*, not apps/api itself).

// The admin module now reaches AuthModule through payment notifications.
// As in the governance/lifecycle HTTP specs, keep the auth cache inert so
// these probes exercise real PostgreSQL sessions without external Redis I/O.
@Global()
@Module({
  providers: [{ provide: REDIS_AUTH_CLIENT, useValue: { get: async () => null, set: async () => "OK", del: async () => 1, pttl: async () => -2, incr: async () => 1, expire: async () => 1 } }],
  exports: [REDIS_AUTH_CLIENT],
})
class InertRedisAuthModule {}

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 1_000_000_00)
    .toString()
    .padStart(8, "0");
  return `+23486${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };

describe("Platform admin access (2026-08-02)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const schoolIdsToCleanup = new Set<string>();
  const userIdsForAuditCleanup = new Set<string>();
  let app: INestApplication;

  let schoolA: string;
  let schoolB: string;
  let platformAdminUserId: string;
  let platformAdminToken: string;
  let ownerAToken: string;
  let adminAToken: string;
  let teacherAToken: string;
  let bursarAToken: string;
  let nonAdminBToken: string; // second school, isPlatformAdmin=false explicitly

  const PLATFORM_ADMIN_PASSWORD = "Correct-Horse-Platform-9";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), InertRedisAuthModule, PlatformAdminModule, InvitationsModule],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api/v1");
    await app.init();

    // aiEnabled is set EXPLICITLY on both fixtures (2026-08-14). These schools
    // start with AI on so the toggle cases below have something real to turn
    // off — and stating it here means the suite no longer silently inherits
    // whatever School.aiEnabled's schema default happens to be. It did inherit
    // it until the default flipped to false (migration 20260814120000), at
    // which point three cases here failed on a change that was not about them.
    const schoolRowA = await basePrisma.school.create({
      data: {
        name: `Platform Admin Spec A ${runId}`,
        slug: `platform-admin-a-${runId}`,
        status: "ACTIVE",
        aiEnabled: true,
      },
      select: { id: true },
    });
    schoolA = schoolRowA.id;
    schoolIdsToCleanup.add(schoolA);

    const schoolRowB = await basePrisma.school.create({
      data: {
        name: `Platform Admin Spec B ${runId}`,
        slug: `platform-admin-b-${runId}`,
        status: "ACTIVE",
        aiEnabled: true,
      },
      select: { id: true },
    });
    schoolB = schoolRowB.id;
    schoolIdsToCleanup.add(schoolB);

    await withTenant(schoolA, async (db) => {
      await db.student.create({
        data: {
          schoolId: schoolA,
          admissionNumber: `ADM-PA-${runId}`,
          firstName: "Student",
          lastName: `A-${runId}`,
          dateOfBirth: new Date("2015-01-01"),
          gender: "FEMALE",
        },
      });
    });

    async function makeStaff(
      schoolId: string,
      roleKey: string,
      suffix: string,
      extra: { isPlatformAdmin?: boolean; passwordHash?: string } = {},
    ) {
      return withTenant(schoolId, async (db) => {
        const u = await db.user.create({
          data: {
            schoolId,
            firstName: roleKey[0]!.toUpperCase() + roleKey.slice(1),
            lastName: `Staff-${suffix}`,
            email: `${roleKey}-${suffix}-${runId}@example.test`,
            phone: randomPhone(),
            passwordHash: extra.passwordHash ?? "argon2id$placeholder",
            isPlatformAdmin: extra.isPlatformAdmin ?? false,
          },
          select: { id: true },
        });
        const role = await db.role.findFirst({
          where: { schoolId: null, key: roleKey, isSystem: true },
          select: { id: true },
        });
        if (!role) throw new Error(`system role '${roleKey}' not seeded — run pnpm db:seed`);
        await db.userRole.create({ data: { userId: u.id, roleId: role.id } });
        return u.id;
      });
    }

    const ownerAId = await makeStaff(schoolA, "owner", "a");
    const adminAId = await makeStaff(schoolA, "admin", "a");
    const teacherAId = await makeStaff(schoolA, "teacher", "a");
    const bursarAId = await makeStaff(schoolA, "bursar", "a");
    const nonAdminBId = await makeStaff(schoolB, "owner", "b", { isPlatformAdmin: false });

    const platformAdminHash = await password.hashPassword(PLATFORM_ADMIN_PASSWORD);
    platformAdminUserId = await makeStaff(schoolA, "owner", "platform-admin", {
      isPlatformAdmin: true,
      passwordHash: platformAdminHash,
    });
    userIdsForAuditCleanup.add(platformAdminUserId);

    ownerAToken = (await createSession(schoolA, ownerAId, reqCtx)).rawToken;
    adminAToken = (await createSession(schoolA, adminAId, reqCtx)).rawToken;
    teacherAToken = (await createSession(schoolA, teacherAId, reqCtx)).rawToken;
    bursarAToken = (await createSession(schoolA, bursarAId, reqCtx)).rawToken;
    nonAdminBToken = (await createSession(schoolB, nonAdminBId, reqCtx)).rawToken;
    platformAdminToken = (await createSession(schoolA, platformAdminUserId, reqCtx)).rawToken;
  });

  afterAll(async () => {
    await basePrisma.auditLog.deleteMany({
      where: { userId: { in: [...userIdsForAuditCleanup] } },
    });
    for (const id of schoolIdsToCleanup) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await app.close();
    await basePrisma.$disconnect();
  });

  it.each([
    ["owner", () => ownerAToken],
    ["admin", () => adminAToken],
    ["teacher", () => teacherAToken],
    ["bursar", () => bursarAToken],
  ])(
    "%s's ordinary staff session gets a real 403 from PlatformAdminGuard (not 401)",
    async (_role, getToken) => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${getToken()}`);
      expect(res.status).toBe(403);
    },
  );

  // 2026-10-02 — platform_admin_resolve_session now returns user_is_active.
  // Before it, a staff account switched off with is_active = false kept its
  // cross-tenant platform access, because this guard never read the column.
  // Restored in `finally` so no later test depends on the order this runs in.
  it("a platform admin whose account is switched off is refused at once, and restored when it is switched back on", async () => {
    const setActive = (isActive: boolean) =>
      withTenant(schoolA, (db) => db.user.update({ where: { id: platformAdminUserId }, data: { isActive } }));
    const call = () =>
      request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);

    // Control: the same token works first, so the refusal below is the switch.
    expect((await call()).status).toBe(200);
    try {
      await setActive(false);
      const refused = await call();
      // 401, like AuthGuard — a switched-off account is not a usable
      // identity, which is different from a live non-admin session's 403.
      expect(refused.status).toBe(401);
      expect(refused.body.error.code).toBe("USER_INACTIVE");
    } finally {
      await setActive(true);
    }
    expect((await call()).status).toBe(200);
  });

  it("a user with isPlatformAdmin=false is rejected even with the correct request shape", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/v1/platform-admin/schools")
      .set("Authorization", `Bearer ${nonAdminBToken}`);
    expect(res.status).toBe(403);
  });

  it("no bearer token gets a 401 (unauthenticated, not just forbidden)", async () => {
    const res = await request(app.getHttpServer()).get("/api/v1/platform-admin/schools");
    expect(res.status).toBe(401);
  });

  it("POST /platform-admin/login succeeds for ANY valid staff credential (no new credential system) — the platform-admin flag is checked only by the guard on subsequent requests", async () => {
    // Mint a real password for ownerA specifically to exercise the login
    // endpoint itself (the sessions above were minted directly via
    // createSession, bypassing login).
    const loginHash = await password.hashPassword("Correct-Horse-Owner-9");
    const loginOwnerId = await withTenant(schoolA, async (db) => {
      const u = await db.user.create({
        data: {
          schoolId: schoolA,
          firstName: "Login",
          lastName: `Owner-${runId}`,
          email: `login-owner-${runId}@example.test`,
          phone: randomPhone(),
          passwordHash: loginHash,
        },
        select: { id: true },
      });
      const role = await db.role.findFirst({ where: { schoolId: null, key: "owner", isSystem: true }, select: { id: true } });
      if (!role) throw new Error("system role 'owner' not seeded — run pnpm db:seed");
      await db.userRole.create({ data: { userId: u.id, roleId: role.id } });
      return u.id;
    });
    userIdsForAuditCleanup.add(loginOwnerId);

    const loginRes = await request(app.getHttpServer())
      .post("/api/v1/platform-admin/login")
      .send({ email: `login-owner-${runId}@example.test`, password: "Correct-Horse-Owner-9" });
    expect(loginRes.status).toBe(200);
    expect(typeof loginRes.body.token).toBe("string");

    // The freshly-issued token authenticates (guard finds a real session)
    // but is still forbidden — this owner is not a platform admin.
    const dataRes = await request(app.getHttpServer())
      .get("/api/v1/platform-admin/schools")
      .set("Authorization", `Bearer ${loginRes.body.token}`);
    expect(dataRes.status).toBe(403);
  });

  it("wrong password on /platform-admin/login is rejected with INVALID_CREDENTIALS", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/v1/platform-admin/login")
      .send({ email: `owner-a-${runId}-does-not-exist@example.test`, password: "whatever-12345" });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("the designated platform admin can also authenticate via the real login endpoint", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/v1/platform-admin/login")
      .send({
        email: `owner-platform-admin-${runId}@example.test`,
        password: PLATFORM_ADMIN_PASSWORD,
      });
    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe("string");

    const dataRes = await request(app.getHttpServer())
      .get("/api/v1/platform-admin/schools")
      .set("Authorization", `Bearer ${res.body.token}`);
    expect(dataRes.status).toBe(200);
  });

  it("restricts messaging emergency controls to platform admins and preserves the audit revision", async () => {
    const url = "/api/v1/platform-admin/messaging/emergency-controls";
    const body = { channel: "SMS", stopped: false, evidenceRef: "fictional-control-test" };
    const form = (token: string) => request(app.getHttpServer()).post(url).set("Authorization", `Bearer ${token}`).send(body);
    expect((await form(ownerAToken)).status).toBe(403);
    const accepted = await form(platformAdminToken);
    expect(accepted.status).toBe(201);
    expect(accepted.body).toMatchObject({ stopped: false, revision: expect.any(String) });
    const revision = BigInt(accepted.body.revision);
    expect(await basePrisma.messagingEmergencyControl.findUnique({ where: { revision } }))
      .toMatchObject({ actorId: platformAdminUserId, evidenceRef: body.evidenceRef });
    await expect(basePrisma.messagingEmergencyControl.delete({ where: { revision } })).rejects.toThrow();
  });

  it("writes versioned spending ceilings and exposes the school scope only to platform admins", async () => {
    const url = `/api/v1/platform-admin/schools/${schoolA}/messaging/spending-limit`;
    const body = { dailyKobo: "25", evidenceRef: "fictional-school-budget" };
    const write = (token: string) => request(app.getHttpServer()).post(url).set("Authorization", `Bearer ${token}`).send(body);
    expect((await write(ownerAToken)).status).toBe(403);
    const result = await write(platformAdminToken);
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ dailyKobo: "25", revision: expect.any(String) });
    expect(await basePrisma.messagingSpendLimitRevision.findUnique({ where: { revision: BigInt(result.body.revision) } }))
      .toMatchObject({ actorId: platformAdminUserId, scope: schoolA, dailyKobo: 25 });
    expect((await request(app.getHttpServer()).get(url).set("Authorization", `Bearer ${platformAdminToken}`)).body)
      .toEqual(result.body);
  });

  it("records provider activation separately from emergency controls", async () => {
    const url = "/api/v1/platform-admin/messaging/provider-activation";
    const payload = { channel: "SMS", enabled: true, evidenceRef: "fictional-release" };
    const post = (token: string) => request(app.getHttpServer()).post(url).set("Authorization", `Bearer ${token}`).send(payload);
    expect((await post(ownerAToken)).status).toBe(403);
    const result = await post(platformAdminToken);
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ enabled: true, revision: expect.any(String) });
    expect(await basePrisma.messagingReviewRevision.findUnique({ where: { revision: BigInt(result.body.revision) } }))
      .toMatchObject({ actorId: platformAdminUserId, scope: "platform", reviewKey: "provider:SMS", snapshot: true });
  });

  it("publishes immutable effective prices and can suspend a school template review", async () => {
    const root = `/api/v1/platform-admin/schools/${schoolA}/messaging`;
    const post = (path: string, token: string, body: unknown) => request(app.getHttpServer()).post(`${root}/${path}`)
      .set("Authorization", `Bearer ${token}`).send(body as object);
    const rate = {
      key: "TERMII_SMS", version: "fictional-fixture", evidence: "fictional-rate-sheet",
      effectiveFrom: "2020-01-01T00:00:00Z", effectiveUntil: "2090-01-01T00:00:00Z", verifiedAt: "2020-01-01T00:00:00Z",
      providerAmount: "5", rateNumerator: "1", rateDenominator: "1", taxBasisPoints: "0", marginBasisPoints: "0",
    };
    const catalog = { evidenceRef: "fictional-approved-rate", rates: [rate] };
    expect((await post("price-catalog", ownerAToken, catalog)).status).toBe(403);
    expect((await post("price-catalog", platformAdminToken, { ...catalog, rates: [rate, { ...rate, version: "overlaps" }] })).status).toBe(400);
    const price = await post("price-catalog", platformAdminToken, catalog);
    expect(price.status).toBe(201);
    const revision = BigInt(price.body.revision);
    expect(await basePrisma.messagingReviewRevision.findUnique({ where: { revision } }))
      .toMatchObject({ actorId: platformAdminUserId, scope: schoolA, snapshot: [rate] });
    await expect(basePrisma.messagingReviewRevision.delete({ where: { revision } })).rejects.toThrow();
    expect((await post("templates/fee_invoice_issued/review", platformAdminToken,
      { evidenceRef: "fictional-provider-reclassification", review: null })).status).toBe(201);
  });

  it("a real platform-admin session positively returns schools from BOTH seeded schools", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/v1/platform-admin/schools")
      .set("Authorization", `Bearer ${platformAdminToken}`);
    expect(res.status).toBe(200);
    const ids: string[] = res.body.map((r: { schoolId: string }) => r.schoolId);
    expect(ids).toContain(schoolA);
    expect(ids).toContain(schoolB);
  });

  it("school rows contain ONLY the allow-listed keys", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/v1/platform-admin/schools")
      .set("Authorization", `Bearer ${platformAdminToken}`);
    const row = res.body.find((r: { schoolId: string }) => r.schoolId === schoolA);
    expect(row).toBeDefined();
    // This list is a deliberate allow-list, not a snapshot — it exists so that
    // widening this cross-tenant surface can never happen silently. Every
    // addition here should be a conscious decision recorded alongside the
    // migration that changed platform_admin_list_schools()'s return shape:
    //   - ownerInvite{Pending,ExpiresAt}  2026-08-07 (school provisioning)
    //   - earlyAccessGrantedAt            2026-08-09 (early-access marker;
    //     commercial status ABOUT the tenancy, in the same category as
    //     isActive/ownerInvitePending — not the school's own financial
    //     configuration, which stays out of scope per CLAUDE.md's inventory)
    //   - aiEnabled                       2026-08-14 (per-school AI kill
    //     switch; same category — platform status about the tenancy, set by
    //     the operator. Note what did NOT come with it: aiMonthlyTokenBudget
    //     is spend configuration and parentSummaryEnabled is the school's own
    //     opt-in, and neither is needed to answer "is AI on here")
    //   - staffMobileEnabled              2026-08-25 (per-school staff mobile
    //     rollout gate; same category again — operator-set platform status.
    //     Added specifically so PATCH .../staff-mobile is not a blind write.
    //     The enable direction had an accidental proof (a successful staff
    //     mobile login is impossible while the flag is false); the DISABLE
    //     direction had none, which is the wrong way round for a kill switch)
    //   - slug, hasOwner, aiMonthlyTokenBudget,
    //     aiEffectiveMonthlyTokenBudget   2026-10-06 (platform-admin tools,
    //     slice 1). The omissions decision for slug and the budget is revisited
    //     EXPLICITLY in migration 20261006120000: slug because two schools can
    //     share a name and this is the list an operator picks from before a
    //     write; the budget because PATCH .../ai-budget now writes it, and a
    //     write with no read is the blind-write gap. hasOwner is a boolean
    //     about the tenancy that drives "resend owner invite".
    //   - suspendedAt                     2026-10-07 (slice 2, school
    //     lifecycle). Operator-set platform status about the tenancy, like
    //     isActive — and the read for POST .../suspend, so it is not a blind
    //     write.
    //   - smartImportEnabled              2026-10-11. Smart Student Import's
    //     own per-school switch, operator-set like aiEnabled, and the read for
    //     PATCH .../smart-import.
    //   - plan, studentCapOverride, studentCap, studentsOnRoll
    //                                     2026-10-11 (docs/modules/plans.md):
    //     the read for PATCH .../plan, and each school against its cap.
    //     Operator-set status and an aggregate count; no price or billing.
    //   - smsSenderId, smsSenderStatus    2026-10-11 (docs/modules/school-identity.md
    //     slice 2): the read for PATCH .../sms-sender. Operator-decided status;
    //     the name itself is printed on every SMS the school sends.
    //   - featureSwitches                 2026-11-06 (docs/modules/feature-switches.md):
    //     the read for PATCH .../features. Operator-set status about the
    //     tenancy, like aiEnabled and smartImportEnabled.
    //   - isInternalTestSchool            2026-11-28 (docs/technical-seo.md):
    //     the read for PATCH .../internal-test, so flagging SchoolKit's own
    //     test/demo/QA tenancy is not a blind write. Operator-set status
    //     about the tenancy, like staffMobileEnabled; it changes only the
    //     school's search state, never its access.
    //   - pioneerGrantedAt, pioneerEndsAt, pioneerActive
    //                                     Phase A (migration
    //     20270413120000_school_pioneer, roster fn 13th revision): the read
    //     for PATCH .../pioneer, so marking/ending/revoking pioneer is not
    //     a blind write, and the roster can badge pioneer schools.
    //     Operator-set commercial status about the tenancy, like plan;
    //     pioneerActive is computed by the API from the two stamps.
    expect(Object.keys(row).sort()).toEqual(
      [
        "featureSwitches",
        "pioneerGrantedAt",
        "pioneerEndsAt",
        "pioneerActive",
        "isInternalTestSchool",
        "aiEnabled",
        "smsSenderId",
        "smsSenderStatus",
        "smartImportEnabled",
        "plan",
        "studentCapOverride",
        "studentCap",
        "studentsOnRoll",
        "aiEffectiveMonthlyTokenBudget",
        "aiMonthlyTokenBudget",
        "hasOwner",
        "slug",
        "suspendedAt",
        "staffMobileEnabled",
        "createdAt",
        "earlyAccessGrantedAt",
        "isActive",
        "name",
        "ownerInviteExpiresAt",
        "ownerInvitePending",
        "schoolId",
        "staffCount",
        "studentCount",
      ].sort(),
    );
    // Basic count sanity: schoolA has 1 student and >= 5 staff users seeded above.
    expect(row.studentCount).toBe(1);
    expect(row.staffCount).toBeGreaterThanOrEqual(5);
    expect(row.slug).toBe(`platform-admin-a-${runId}`);
    expect(row.hasOwner).toBe(true);
    expect(row.isInternalTestSchool).toBe(false);
    // Nobody backfilled pioneer: a school nobody marked is not pioneer.
    expect(row.pioneerGrantedAt).toBeNull();
    expect(row.pioneerEndsAt).toBeNull();
    expect(row.pioneerActive).toBe(false);
    // Every known feature, resolved, and off for a school nobody switched on.
    expect(row.featureSwitches).toEqual({ "assistant-help": false, "assistant-billing": false, "student-intake": false, "reminder-campaigns": false, "student-corrections": false, "assistant-workspace": false, "assistant-model-routing": false, "assistant-voice": false, "direct-bank-transfer": false, "student-credit": false, hr: false, branches: false, cbt: false, "section-settlement": false, "ai-assistant": false });
  });

  it("GET /platform-admin/users with no filter returns users across BOTH schools; with schoolId filters to one", async () => {
    const allRes = await request(app.getHttpServer())
      .get("/api/v1/platform-admin/users")
      .set("Authorization", `Bearer ${platformAdminToken}`);
    expect(allRes.status).toBe(200);
    const allSchoolIds = new Set(allRes.body.map((r: { schoolId: string }) => r.schoolId));
    expect(allSchoolIds.has(schoolA)).toBe(true);
    expect(allSchoolIds.has(schoolB)).toBe(true);

    const filteredRes = await request(app.getHttpServer())
      .get(`/api/v1/platform-admin/users?schoolId=${schoolB}`)
      .set("Authorization", `Bearer ${platformAdminToken}`);
    expect(filteredRes.status).toBe(200);
    expect(filteredRes.body.length).toBeGreaterThan(0);
    for (const row of filteredRes.body) {
      expect(row.schoolId).toBe(schoolB);
    }
  });

  it("user rows contain ONLY the allow-listed keys — no email/phone/BVN/password fields", async () => {
    const res = await request(app.getHttpServer())
      .get(`/api/v1/platform-admin/users?schoolId=${schoolA}`)
      .set("Authorization", `Bearer ${platformAdminToken}`);
    expect(res.body.length).toBeGreaterThan(0);
    for (const row of res.body) {
      expect(Object.keys(row).sort()).toEqual(
        [
          "createdAt",
          "firstName",
          "isActive",
          "lastLoginAt",
          "lastName",
          "roleNames",
          "schoolId",
          "userId",
        ].sort(),
      );
    }
  });

  describe("POST /platform-admin/schools — provisioning (2026-08-07)", () => {
    it("happy path: creates a School + owner Invitation, and the returned acceptUrl's token actually works against POST /invitations/:token/accept", async () => {
      const ownerEmail = `provisioned-owner-${runId}@example.test`;
      const res = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ schoolName: `Provisioned School ${runId}`, ownerEmail });
      expect(res.status).toBe(201); // NestJS default for @Post() is 201 (no @HttpCode override here)
      expect(res.body.schoolId).toEqual(expect.any(String));
      expect(res.body.schoolSlug).toMatch(/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/);
      expect(res.body.ownerEmail).toBe(ownerEmail);
      expect(typeof res.body.acceptUrl).toBe("string");
      schoolIdsToCleanup.add(res.body.schoolId);

      // The school shows as owner-invite-pending in the list read.
      const listRes = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      const row = listRes.body.find((r: { schoolId: string }) => r.schoolId === res.body.schoolId);
      expect(row.ownerInvitePending).toBe(true);
      expect(typeof row.ownerInviteExpiresAt).toBe("string");

      // The acceptUrl's token is real and works, end to end, through the
      // unmodified generic invitations accept endpoint.
      const token = res.body.acceptUrl.split("/invitations/")[1];
      expect(token).toBeTruthy();

      const getRes = await request(app.getHttpServer()).get(`/api/v1/invitations/${token}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.roleKey).toBe("owner");
      expect(getRes.body.schoolName).toBe(`Provisioned School ${runId}`);
      // The platform admin's own User row lives in schoolA, not the new
      // school — the tenant-scoped inviter lookup correctly finds nothing
      // and falls back to the documented "An administrator" label.
      expect(getRes.body.invitedByName).toBe("An administrator");

      const acceptRes = await request(app.getHttpServer())
        .post(`/api/v1/invitations/${token}/accept`)
        .send({
          firstName: "New",
          lastName: "Owner",
          password: "Correct-Horse-NewOwner-9",
          ndprConsent: true,
        });
      expect(acceptRes.status).toBe(200);
      expect(acceptRes.body.school.id).toBe(res.body.schoolId);
      expect(acceptRes.body.school.status).toBe("ONBOARDING");
      expect(typeof acceptRes.body.token).toBe("string");
      userIdsForAuditCleanup.add(acceptRes.body.user.id);

      // Owner-invite-pending flips false once accepted.
      const listAfterRes = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      const rowAfter = listAfterRes.body.find(
        (r: { schoolId: string }) => r.schoolId === res.body.schoolId,
      );
      expect(rowAfter.ownerInvitePending).toBe(false);
    });

    it("duplicate email — an existing User's email is rejected with 409 EMAIL_TAKEN", async () => {
      // ownerA (seeded in beforeAll) already has a real User row.
      const res = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ schoolName: "Should Not Be Created", ownerEmail: `owner-a-${runId}@example.test` });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("EMAIL_TAKEN");
    });

    it("duplicate email — a pending owner invite from an earlier provisioning call is rejected with 409 INVITE_PENDING", async () => {
      const ownerEmail = `dup-pending-owner-${runId}@example.test`;
      const first = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ schoolName: `Dup Pending First ${runId}`, ownerEmail });
      expect(first.status).toBe(201);
      schoolIdsToCleanup.add(first.body.schoolId);

      const second = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ schoolName: `Dup Pending Second ${runId}`, ownerEmail });
      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe("INVITE_PENDING");
    });

    it("slug collision — two schools whose names slugify identically get distinct slugs", async () => {
      const first = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({
          schoolName: `Slug Collision ${runId}`,
          ownerEmail: `slug-collision-1-${runId}@example.test`,
        });
      expect(first.status).toBe(201);
      schoolIdsToCleanup.add(first.body.schoolId);

      const second = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({
          // Same name -> same base slug -> must collide and retry.
          schoolName: `Slug Collision ${runId}`,
          ownerEmail: `slug-collision-2-${runId}@example.test`,
        });
      expect(second.status).toBe(201);
      schoolIdsToCleanup.add(second.body.schoolId);

      expect(second.body.schoolSlug).not.toBe(first.body.schoolSlug);
      expect(second.body.schoolSlug.startsWith(first.body.schoolSlug)).toBe(true);
    });

    // ---- Academic-structure seeding (2026-08-14) ----
    //
    // Regression cover for a real production defect: from this endpoint's
    // first ship (2026-08-07) until 2026-08-14 it created a School and an
    // Invitation and NOTHING else, because signupOwner's seeding block was
    // inline in signupOwner rather than a shared callable. Four schools
    // provisioned on 2026-08-08 were left with zero class levels, zero arms,
    // zero subjects and no grading scheme — an owner could accept the invite,
    // log in, and do nothing at all. One of those owners abandoned the school
    // and re-registered through self-serve signup instead.
    it("seeds the full academic structure — the gap that left four provisioned schools unusable", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({
          schoolName: `Seeded Provisioning ${runId}`,
          ownerEmail: `seeded-provisioning-${runId}@example.test`,
        });
      expect(res.status).toBe(201);
      schoolIdsToCleanup.add(res.body.schoolId);

      const seeded = await withTenant(res.body.schoolId, async (db) => ({
        levels: await db.classLevel.count(),
        arms: await db.classArm.count(),
        subjects: await db.subject.count(),
        schemes: await db.gradingScheme.count(),
        components: await db.gradingComponent.count(),
        boundaries: await db.gradeBoundary.count(),
      }));

      // A provisioned school starts with AI and Smart Student Import ON
      // (2026-10-25). Asserted on the REAL endpoint rather than trusting the
      // schema defaults, because createSchool states both explicitly — this is
      // the test that would fail if someone removed those lines believing the
      // defaults cover them, and then later changed a default.
      const provisioned = await basePrisma.school.findUniqueOrThrow({
        where: { id: res.body.schoolId },
        select: { aiEnabled: true, smartImportEnabled: true },
      });
      expect(provisioned).toEqual({ aiEnabled: true, smartImportEnabled: true });

      expect(seeded.levels).toBe(DEFAULT_CLASS_LEVELS.length);
      // One default arm per level — the specific thing whose absence blocks
      // every enrollment workflow in the product.
      expect(seeded.arms).toBe(DEFAULT_CLASS_LEVELS.length);
      expect(seeded.subjects).toBe(SUBJECT_CATALOGUE.length);
      expect(seeded.schemes).toBe(1);
      expect(seeded.components).toBe(DEFAULT_GRADING_COMPONENTS.length);
      expect(seeded.boundaries).toBe(DEFAULT_GRADE_BOUNDARIES.length);
    });

    // The test that actually prevents a recurrence. The bug was not "rows are
    // missing" — it was "two code paths that must agree were free to drift".
    // Asserting the two paths produce IDENTICAL structure fails if a future
    // change seeds one and not the other, whatever the seed contents become.
    it("produces structure identical to a self-serve signup (the drift this fix removes)", async () => {
      const provisioned = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({
          schoolName: `Parity Provisioned ${runId}`,
          ownerEmail: `parity-provisioned-${runId}@example.test`,
        });
      expect(provisioned.status).toBe(201);
      schoolIdsToCleanup.add(provisioned.body.schoolId);

      // Constructed directly, not through DI — signupOwner touches neither
      // Redis nor email, and the class documents this exact usage.
      const signedUp = await new AuthService().signupOwner(
        {
          schoolName: `Parity Signup ${runId}`,
          ownerFirstName: "Parity",
          ownerLastName: "Owner",
          ownerEmail: `parity-signup-${runId}@example.test`,
          ownerPhone: randomPhone(),
          password: "Correct-Horse-Parity-9",
          ndprConsent: true,
        },
        { ipAddress: null, userAgent: null },
      );
      schoolIdsToCleanup.add(signedUp.school.id);
      userIdsForAuditCleanup.add(signedUp.user.id);

      const structureOf = (schoolId: string) =>
        withTenant(schoolId, async (db) => ({
          levels: (
            await db.classLevel.findMany({ select: { code: true }, orderBy: { code: "asc" } })
          ).map((r) => r.code),
          arms: (
            await db.classArm.findMany({ select: { code: true }, orderBy: { code: "asc" } })
          ).map((r) => r.code),
          subjects: (
            await db.subject.findMany({ select: { code: true }, orderBy: { code: "asc" } })
          ).map((r) => r.code),
          components: (
            await db.gradingComponent.findMany({ select: { key: true }, orderBy: { key: "asc" } })
          ).map((r) => r.key),
          boundaries: (
            await db.gradeBoundary.findMany({ select: { letter: true }, orderBy: { letter: "asc" } })
          ).map((r) => r.letter),
        }));

      expect(await structureOf(provisioned.body.schoolId)).toEqual(
        await structureOf(signedUp.school.id),
      );
    });
  });

  // ---- Early-access marker (2026-08-09) — the surface's second write ----
  //
  // Marker only: nothing in the platform reads earlyAccessGrantedAt to make a
  // decision. These tests cover the two things that CAN go wrong regardless —
  // an unguarded write on a cross-tenant surface, and a set/clear that doesn't
  // round-trip through platform_admin_list_schools().
  describe("PATCH /platform-admin/schools/:schoolId/early-access", () => {
    it("an ordinary staff session gets a 403, and no token gets a 401", async () => {
      const forbidden = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/early-access`)
        .set("Authorization", `Bearer ${ownerAToken}`)
        .send({ earlyAccess: true });
      expect(forbidden.status).toBe(403);

      const unauthorized = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/early-access`)
        .send({ earlyAccess: true });
      expect(unauthorized.status).toBe(401);
    });

    it("sets then clears the marker, and the change round-trips through the schools list", async () => {
      const set = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/early-access`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ earlyAccess: true });
      expect(set.status).toBe(200);
      expect(set.body.earlyAccessGrantedAt).not.toBeNull();

      const afterSet = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      const rowSet = afterSet.body.find((r: { schoolId: string }) => r.schoolId === schoolA);
      expect(rowSet.earlyAccessGrantedAt).not.toBeNull();

      const clear = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/early-access`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ earlyAccess: false });
      expect(clear.status).toBe(200);
      expect(clear.body.earlyAccessGrantedAt).toBeNull();

      const afterClear = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      const rowClear = afterClear.body.find((r: { schoolId: string }) => r.schoolId === schoolA);
      expect(rowClear.earlyAccessGrantedAt).toBeNull();
    });

    it("an unknown schoolId is a 404, not a silent no-op", async () => {
      const res = await request(app.getHttpServer())
        .patch("/api/v1/platform-admin/schools/does-not-exist/early-access")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ earlyAccess: true });
      expect(res.status).toBe(404);
    });
  });

  // ---- Pioneer status (Phase A) — live entitlement, unlike early-access ----
  //
  // Mark/end/revoke round-trip through the roster, audit rows carry the
  // transition, reason is required to end/revoke, a past end on mark is
  // refused, and re-marking while active does not move the grant stamp.
  describe("PATCH /platform-admin/schools/:schoolId/pioneer", () => {
    const url = (schoolId: string) => `/api/v1/platform-admin/schools/${schoolId}/pioneer`;
    const send = (schoolId: string, body: unknown, token = platformAdminToken) =>
      request(app.getHttpServer()).patch(url(schoolId)).set("Authorization", `Bearer ${token}`).send(body as object);
    const listRow = async (schoolId: string) => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      expect(res.status).toBe(200);
      return res.body.find((r: { schoolId: string }) => r.schoolId === schoolId);
    };

    it("is refused to school staff and without a token", async () => {
      expect((await send(schoolA, { action: "mark" }, ownerAToken)).status).toBe(403);
      const unauthorized = await request(app.getHttpServer()).patch(url(schoolA)).send({ action: "mark" });
      expect(unauthorized.status).toBe(401);
    });

    it("marks, re-marks without moving the grant, ends and revokes — audited, read back each time", async () => {
      const endsAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const marked = await send(schoolA, { action: "mark", endsAt });
      expect(marked.status).toBe(200);
      expect(marked.body).toMatchObject({ schoolId: schoolA, pioneerEndsAt: endsAt, pioneerActive: true });
      expect(marked.body.pioneerGrantedAt).not.toBeNull();
      const grantedAt = marked.body.pioneerGrantedAt as string;
      expect(await listRow(schoolA)).toMatchObject({
        pioneerGrantedAt: grantedAt,
        pioneerEndsAt: endsAt,
        pioneerActive: true,
      });
      // The other school is untouched, and early access was not set for it.
      expect(await listRow(schoolB)).toMatchObject({ pioneerGrantedAt: null, pioneerActive: false });

      // Re-mark while active with no end supplied: grant stamp and end stay.
      const remarked = await send(schoolA, { action: "mark" });
      expect(remarked.status).toBe(200);
      expect(remarked.body).toMatchObject({ pioneerGrantedAt: grantedAt, pioneerEndsAt: endsAt, pioneerActive: true });

      // Re-mark adjusting the end to open-ended: grant still does not move.
      const reopened = await send(schoolA, { action: "mark", endsAt: null });
      expect(reopened.body).toMatchObject({ pioneerGrantedAt: grantedAt, pioneerEndsAt: null, pioneerActive: true });

      // End now, with a reason: grant kept, no longer active.
      const ended = await send(schoolA, { action: "end", reason: "Pioneer term finished" });
      expect(ended.status).toBe(200);
      expect(ended.body.pioneerGrantedAt).toBe(grantedAt);
      expect(ended.body.pioneerEndsAt).not.toBeNull();
      expect(ended.body.pioneerActive).toBe(false);
      expect(await listRow(schoolA)).toMatchObject({ pioneerGrantedAt: grantedAt, pioneerActive: false });

      const audit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-pioneer", entityId: schoolA },
        orderBy: { createdAt: "desc" },
      });
      expect(audit).toMatchObject({ schoolId: null, userId: platformAdminUserId, entityType: "school" });
      expect(audit?.metadata).toMatchObject({
        field: "pioneer",
        action: "end",
        from: { pioneerGrantedAt: grantedAt, pioneerEndsAt: null },
        to: { pioneerGrantedAt: grantedAt },
        reason: "Pioneer term finished",
      });

      // Marking again after an end starts a new period; revoke clears both.
      const again = await send(schoolA, { action: "mark" });
      expect(again.body.pioneerActive).toBe(true);
      expect(again.body.pioneerGrantedAt).not.toBe(grantedAt);
      const revoked = await send(schoolA, { action: "revoke", reason: "Marked in error" });
      expect(revoked.body).toEqual({
        schoolId: schoolA,
        pioneerGrantedAt: null,
        pioneerEndsAt: null,
        pioneerActive: false,
        pioneerLockedPlan: null,
        pioneerLockedPricePerTermKobo: null,
      });
      expect(await listRow(schoolA)).toMatchObject({ pioneerGrantedAt: null, pioneerActive: false });
    });

    it("requires a reason to end or revoke, refuses a past end on mark, and 404s unknown schools", async () => {
      expect((await send(schoolA, { action: "end" })).status).toBe(400);
      expect((await send(schoolA, { action: "revoke", reason: "x" })).status).toBe(400);
      expect((await send(schoolA, { action: "mark", endsAt: new Date(Date.now() - 1000).toISOString() })).status).toBe(400);
      expect((await send(schoolA, { action: "mark", pioneerGrantedAt: new Date().toISOString() })).status).toBe(400);
      // Ending a school that was never marked is a conflict, not a no-op.
      const endNever = await send(schoolB, { action: "end", reason: "No period to end" });
      expect(endNever.status).toBe(409);
      expect(endNever.body.error.code).toBe("PIONEER_NOT_ACTIVE");
      expect((await send("does-not-exist", { action: "mark" })).status).toBe(404);
    });
  });

  // The per-school AI kill switch. Structurally the twin of early-access
  // above, with one material difference: this flag is READ ON THE HOT PATH by
  // AiGenerationService.reserve(), so these tests assert the value actually
  // lands on the School row, not merely that the endpoint echoes it back.
  describe("PATCH /platform-admin/schools/:schoolId/ai (2026-08-14)", () => {
    it("an ordinary staff session gets a 403, and no token gets a 401", async () => {
      const forbidden = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai`)
        .set("Authorization", `Bearer ${ownerAToken}`)
        .send({ aiEnabled: false });
      expect(forbidden.status).toBe(403);

      const unauthorized = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai`)
        .send({ aiEnabled: false });
      expect(unauthorized.status).toBe(401);

      // Neither rejected call may have moved the underlying row.
      const school = await basePrisma.school.findUnique({
        where: { id: schoolA },
        select: { aiEnabled: true },
      });
      expect(school?.aiEnabled).toBe(true);
    });

    it("disables then re-enables, and the value round-trips through both the School row and the schools list", async () => {
      const off = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiEnabled: false });
      expect(off.status).toBe(200);
      expect(off.body).toEqual({ schoolId: schoolA, aiEnabled: false });

      // The row itself, not just the response — this is the value the AI gate
      // reads.
      const rowAfterOff = await basePrisma.school.findUnique({
        where: { id: schoolA },
        select: { aiEnabled: true },
      });
      expect(rowAfterOff?.aiEnabled).toBe(false);

      const listAfterOff = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      expect(
        listAfterOff.body.find((r: { schoolId: string }) => r.schoolId === schoolA).aiEnabled,
      ).toBe(false);
      // Scoped to the one school — the sibling tenant is untouched.
      expect(
        listAfterOff.body.find((r: { schoolId: string }) => r.schoolId === schoolB).aiEnabled,
      ).toBe(true);

      // Re-enabling is the whole point of this endpoint existing.
      const on = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiEnabled: true });
      expect(on.status).toBe(200);
      expect(on.body).toEqual({ schoolId: schoolA, aiEnabled: true });

      const rowAfterOn = await basePrisma.school.findUnique({
        where: { id: schoolA },
        select: { aiEnabled: true },
      });
      expect(rowAfterOn?.aiEnabled).toBe(true);
    });

    it("is idempotent — setting the value it already holds succeeds and still writes an audit row recording the re-assertion", async () => {
      const before = await basePrisma.auditLog.count({
        where: { action: "platform_admin.schools.set-ai-enabled", entityId: schoolB },
      });

      const first = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolB}/ai`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiEnabled: true });
      expect(first.body.aiEnabled).toBe(true);

      const after = await basePrisma.auditLog.count({
        where: { action: "platform_admin.schools.set-ai-enabled", entityId: schoolB },
      });
      expect(after).toBe(before + 1);

      // from === to distinguishes a re-assertion from a real transition.
      const row = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-ai-enabled", entityId: schoolB },
        orderBy: { createdAt: "desc" },
        select: { metadata: true, schoolId: true, entityType: true, userId: true },
      });
      expect(row?.metadata).toMatchObject({ field: "aiEnabled", from: true, to: true });
      // Cross-tenant surface convention: schoolId null, school identified by
      // entityId (see the service's comment for why).
      expect(row?.schoolId).toBeNull();
      expect(row?.entityType).toBe("school");
      expect(row?.userId).toBe(platformAdminUserId);
    });

    it("records the real transition in the audit metadata when the value does move", async () => {
      await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolB}/ai`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiEnabled: false });

      const row = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-ai-enabled", entityId: schoolB },
        orderBy: { createdAt: "desc" },
        select: { metadata: true },
      });
      expect(row?.metadata).toMatchObject({ field: "aiEnabled", from: true, to: false });

      // Leave schoolB as we found it so test order stays irrelevant.
      await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolB}/ai`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiEnabled: true });
    });

    it("rejects a non-boolean body — the Zod pipe, not a coerced truthy string", async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiEnabled: "yes" });
      expect(res.status).toBe(400);
    });

    it("an unknown schoolId is a 404, not a silent no-op", async () => {
      const res = await request(app.getHttpServer())
        .patch("/api/v1/platform-admin/schools/does-not-exist/ai")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiEnabled: true });
      expect(res.status).toBe(404);
    });
  });

  describe("PATCH /platform-admin/schools/:schoolId/staff-mobile (CP1)", () => {
    it("pairs ordinary-staff rejection with a platform-admin control and touches one school only", async () => {
      const rejected = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/staff-mobile`)
        .set("Authorization", `Bearer ${ownerAToken}`)
        .send({ staffMobileEnabled: true });
      expect(rejected.status).toBe(403);
      expect((await basePrisma.school.findUnique({ where: { id: schoolA }, select: { staffMobileEnabled: true } }))?.staffMobileEnabled).toBe(false);

      const enabled = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/staff-mobile`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ staffMobileEnabled: true });
      expect(enabled.status).toBe(200);
      expect(enabled.body).toEqual({ schoolId: schoolA, staffMobileEnabled: true });
      expect((await basePrisma.school.findUnique({ where: { id: schoolA }, select: { staffMobileEnabled: true } }))?.staffMobileEnabled).toBe(true);
      expect((await basePrisma.school.findUnique({ where: { id: schoolB }, select: { staffMobileEnabled: true } }))?.staffMobileEnabled).toBe(false);

      const audit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-staff-mobile", entityId: schoolA },
        orderBy: { createdAt: "desc" },
      });
      expect(audit).toMatchObject({ schoolId: null, userId: platformAdminUserId, entityType: "school" });
      expect(audit?.metadata).toMatchObject({ field: "staffMobileEnabled", from: false, to: true });
    });

    it("the schools LIST reflects the write in BOTH directions (the blind-write fix)", async () => {
      // Regression for the gap found during CP2 Gate 5 (2026-08-25): the PATCH
      // shipped without staffMobileEnabled on any read surface, so the write's
      // own echo was the only signal it had worked.
      //
      // The enable direction had an accidental substitute proof — a successful
      // staff mobile login is impossible while the flag is false, since it is
      // re-read at both password acceptance and challenge completion. The
      // DISABLE direction had none: "nobody logged in" is not an observation,
      // and a failed disable is indistinguishable from a successful one from
      // outside. Both directions are asserted here, and the disable half is
      // the one that was genuinely unverifiable before.
      const listOnce = async (): Promise<boolean> => {
        const res = await request(app.getHttpServer())
          .get("/api/v1/platform-admin/schools")
          .set("Authorization", `Bearer ${platformAdminToken}`);
        expect(res.status).toBe(200);
        return res.body.find((r: { schoolId: string }) => r.schoolId === schoolB)
          .staffMobileEnabled as boolean;
      };

      expect(await listOnce()).toBe(false);

      await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolB}/staff-mobile`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ staffMobileEnabled: true })
        .expect(200);
      expect(await listOnce()).toBe(true);

      await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolB}/staff-mobile`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ staffMobileEnabled: false })
        .expect(200);
      expect(await listOnce()).toBe(false);

      // And the list is not reporting one school's flag for another.
      await basePrisma.school.update({
        where: { id: schoolB },
        data: { staffMobileEnabled: false },
      });
    });

    it("rejects non-boolean input and unknown schools", async () => {
      expect((await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/staff-mobile`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ staffMobileEnabled: "yes" })).status).toBe(400);
      expect((await request(app.getHttpServer())
        .patch("/api/v1/platform-admin/schools/does-not-exist/staff-mobile")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ staffMobileEnabled: true })).status).toBe(404);
    });
  });

  describe("PATCH /platform-admin/schools/:schoolId/sms-sender (school-identity slice 2)", () => {
    // The school's side (POST /schools/me/sms-sender) is covered in
    // schools.service.spec.ts; here the request is put in place directly.
    const setRequested = (schoolId: string, senderId: string) =>
      basePrisma.school.update({
        where: { id: schoolId },
        data: { smsSenderId: senderId, smsSenderStatus: "REQUESTED", smsSenderRequestedAt: new Date(), smsSenderDecidedAt: null },
      });
    const reset = (schoolId: string) =>
      basePrisma.school.update({
        where: { id: schoolId },
        data: { smsSenderId: null, smsSenderStatus: "NONE", smsSenderRequestedAt: null, smsSenderDecidedAt: null },
      });
    const listed = async (schoolId: string) => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      expect(res.status).toBe(200);
      const row = res.body.find((r: { schoolId: string }) => r.schoolId === schoolId);
      return { smsSenderId: row.smsSenderId, smsSenderStatus: row.smsSenderStatus };
    };
    const decide = (schoolId: string, decision: unknown, token = platformAdminToken) =>
      request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolId}/sms-sender`)
        .set("Authorization", `Bearer ${token}`)
        .send({ decision });

    it("records an approval for a REQUESTED name only, audited and read back", async () => {
      // Nothing asked: nothing to decide.
      expect((await decide(schoolA, "APPROVED")).status).toBe(409);

      await setRequested(schoolA, "SchoolA1");
      expect(await listed(schoolA)).toEqual({ smsSenderId: "SchoolA1", smsSenderStatus: "REQUESTED" });
      expect(await listed(schoolB)).toEqual({ smsSenderId: null, smsSenderStatus: "NONE" });

      // School staff cannot approve their own name.
      expect((await decide(schoolA, "APPROVED", ownerAToken)).status).toBe(403);
      expect((await decide(schoolA, "MAYBE")).status).toBe(400);
      expect((await decide("does-not-exist", "APPROVED")).status).toBe(404);

      const approved = await decide(schoolA, "APPROVED");
      expect(approved.status).toBe(200);
      expect(approved.body).toEqual({ schoolId: schoolA, senderId: "SchoolA1", status: "APPROVED" });
      expect(await listed(schoolA)).toEqual({ smsSenderId: "SchoolA1", smsSenderStatus: "APPROVED" });
      const audit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.decide-sms-sender", entityId: schoolA },
        orderBy: { createdAt: "desc" },
      });
      expect(audit).toMatchObject({ schoolId: null, userId: platformAdminUserId, entityType: "school" });
      expect(audit?.metadata).toMatchObject({ senderId: "SchoolA1", from: "REQUESTED", to: "APPROVED" });

      // Deciding twice is refused: nothing is waiting any more.
      expect((await decide(schoolA, "REJECTED")).status).toBe(409);

      await setRequested(schoolA, "SchoolA2");
      expect((await decide(schoolA, "REJECTED")).body).toMatchObject({ senderId: "SchoolA2", status: "REJECTED" });
      expect(await listed(schoolA)).toEqual({ smsSenderId: "SchoolA2", smsSenderStatus: "REJECTED" });

      await reset(schoolA);
    });
  });

  describe("PATCH /platform-admin/schools/:schoolId/smart-import (2026-10-11)", () => {
    const flagOf = async (schoolId: string) =>
      (await basePrisma.school.findUnique({ where: { id: schoolId }, select: { smartImportEnabled: true } }))
        ?.smartImportEnabled;
    const listed = async (schoolId: string): Promise<boolean> => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      expect(res.status).toBe(200);
      return res.body.find((r: { schoolId: string }) => r.schoolId === schoolId).smartImportEnabled as boolean;
    };

    it("is refused to school staff, audited for a platform admin, and read back in both directions", async () => {
      // Schools start with the switch ON since 2026-10-25, so begin from off
      // to exercise both directions.
      await basePrisma.school.updateMany({ where: { id: { in: [schoolA, schoolB] } }, data: { smartImportEnabled: false } });
      const rejected = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/smart-import`)
        .set("Authorization", `Bearer ${ownerAToken}`)
        .send({ smartImportEnabled: true });
      expect(rejected.status).toBe(403);
      expect(await flagOf(schoolA)).toBe(false);
      expect(await listed(schoolA)).toBe(false);

      const enabled = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/smart-import`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ smartImportEnabled: true });
      expect(enabled.status).toBe(200);
      expect(enabled.body).toEqual({ schoolId: schoolA, smartImportEnabled: true });
      expect(await listed(schoolA)).toBe(true);
      expect(await flagOf(schoolB)).toBe(false);

      const audit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-smart-import", entityId: schoolA },
        orderBy: { createdAt: "desc" },
      });
      expect(audit).toMatchObject({ schoolId: null, userId: platformAdminUserId, entityType: "school" });
      expect(audit?.metadata).toMatchObject({ field: "smartImportEnabled", from: false, to: true });

      await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/smart-import`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ smartImportEnabled: false })
        .expect(200);
      expect(await listed(schoolA)).toBe(false);
    });

    it("rejects non-boolean input and unknown schools", async () => {
      expect((await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/smart-import`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ smartImportEnabled: "yes" })).status).toBe(400);
      expect((await request(app.getHttpServer())
        .patch("/api/v1/platform-admin/schools/does-not-exist/smart-import")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ smartImportEnabled: true })).status).toBe(404);
    });
  });

  // Search-eligibility classification (docs/technical-seo.md; maintainer
  // amendment 2026-12-13): operator-only, reason required, audited, and
  // reversible without a rename. PostgreSQL-backed: the sitemap index list
  // (listPublicSchoolCodes) is read from the real database after every
  // write, so these assertions are about served state, not the predicate
  // alone (school-code.spec.ts holds the pure truth table).
  describe("PATCH /platform-admin/schools/:schoolId/internal-test + sitemap filtering (2026-12-13)", () => {
    const url = (schoolId: string) => `/api/v1/platform-admin/schools/${schoolId}/internal-test`;
    const inSitemapIndex = async (slug: string) =>
      (await listPublicSchoolCodes()).some((row) => row.slug === slug);
    const listedFlag = async (schoolId: string): Promise<boolean> => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      expect(res.status).toBe(200);
      return res.body.find((r: { schoolId: string }) => r.schoolId === schoolId).isInternalTestSchool as boolean;
    };
    async function makeFictionalSchool(
      slug: string,
      data: {
        status?: "ACTIVE" | "ONBOARDING" | "ARCHIVED";
        aiDataClassification?: string;
        suspendedAt?: Date;
        deletionStartedAt?: Date;
      } = {},
    ) {
      const row = await basePrisma.school.create({
        data: { name: `SEO fictional ${slug}`, slug, status: "ACTIVE", ...data },
        select: { id: true, slug: true },
      });
      schoolIdsToCleanup.add(row.id);
      return row;
    }

    it("never auto-classifies from slug or FICTIONAL, and lifecycle states filter the sitemap index", async () => {
      // A legitimate school whose slug matches the old safety-net patterns
      // AND whose AI data classification is FICTIONAL: neither may push it
      // out of search. Only an operator flag can.
      const legit = await makeFictionalSchool(`test-academy-${runId}`, { aiDataClassification: "FICTIONAL" });
      expect(await inSitemapIndex(legit.slug)).toBe(true);
      expect(await listedFlag(legit.id)).toBe(false);

      const onboarding = await makeFictionalSchool(`seo-onboarding-${runId}`, { status: "ONBOARDING" });
      const archived = await makeFictionalSchool(`seo-archived-${runId}`, { status: "ARCHIVED" });
      const suspended = await makeFictionalSchool(`seo-suspended-${runId}`, { suspendedAt: new Date() });
      const deleting = await makeFictionalSchool(`seo-deleting-${runId}`, { deletionStartedAt: new Date() });
      for (const row of [onboarding, archived, suspended, deleting]) {
        expect(await inSitemapIndex(row.slug), row.slug).toBe(false);
      }
    });

    it("flags and restores one school through the audited endpoint, same slug throughout", async () => {
      const legit = await basePrisma.school.findUniqueOrThrow({
        where: { slug: `test-academy-${runId}` },
        select: { id: true, slug: true },
      });

      // School staff cannot classify; nobody can classify without a reason.
      const staffAttempt = await request(app.getHttpServer())
        .patch(url(legit.id))
        .set("Authorization", `Bearer ${ownerAToken}`)
        .send({ isInternalTestSchool: true, reason: "staff attempt" });
      expect(staffAttempt.status).toBe(403);
      const noReason = await request(app.getHttpServer())
        .patch(url(legit.id))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ isInternalTestSchool: true });
      expect(noReason.status).toBe(400);
      expect(await inSitemapIndex(legit.slug)).toBe(true);

      // Flag after (fictional) owner verification: out of the index, read
      // back on the roster, audited with the reason.
      const flagged = await request(app.getHttpServer())
        .patch(url(legit.id))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ isInternalTestSchool: true, reason: "Owner verified fictional QA tenant (test fixture)" });
      expect(flagged.status).toBe(200);
      expect(flagged.body).toEqual({ schoolId: legit.id, isInternalTestSchool: true });
      expect(await listedFlag(legit.id)).toBe(true);
      expect(await inSitemapIndex(legit.slug)).toBe(false);
      const flagAudit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-internal-test", entityId: legit.id },
        orderBy: { createdAt: "desc" },
      });
      expect(flagAudit).toMatchObject({ schoolId: null, userId: platformAdminUserId, entityType: "school" });
      expect(flagAudit?.metadata).toMatchObject({
        field: "isInternalTestSchool",
        from: false,
        to: true,
        reason: "Owner verified fictional QA tenant (test fixture)",
      });

      // Restore: clearing the flag returns the SAME slug to the index.
      // No rename is involved at any point.
      const restored = await request(app.getHttpServer())
        .patch(url(legit.id))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ isInternalTestSchool: false, reason: "Owner verified legitimate school (test fixture)" });
      expect(restored.status).toBe(200);
      expect(restored.body).toEqual({ schoolId: legit.id, isInternalTestSchool: false });
      expect(await listedFlag(legit.id)).toBe(false);
      expect(await inSitemapIndex(legit.slug)).toBe(true);
      const audits = await basePrisma.auditLog.findMany({
        where: { action: "platform_admin.schools.set-internal-test", entityId: legit.id },
        select: { metadata: true },
      });
      expect(audits.map((a) => a.metadata)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ from: false, to: true, reason: "Owner verified fictional QA tenant (test fixture)" }),
          expect.objectContaining({ from: true, to: false, reason: "Owner verified legitimate school (test fixture)" }),
        ]),
      );
      const after = await basePrisma.school.findUniqueOrThrow({
        where: { id: legit.id },
        select: { slug: true, status: true, suspendedAt: true, deletionStartedAt: true },
      });
      expect(after).toEqual({ slug: legit.slug, status: "ACTIVE", suspendedAt: null, deletionStartedAt: null });
    });

    it("rejects non-boolean input and unknown schools", async () => {
      expect((await request(app.getHttpServer())
        .patch(url(schoolA))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ isInternalTestSchool: "yes", reason: "not a boolean" })).status).toBe(400);
      expect((await request(app.getHttpServer())
        .patch(url("does-not-exist"))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ isInternalTestSchool: true, reason: "unknown school" })).status).toBe(404);
    });
  });

  describe("PATCH /platform-admin/schools/:schoolId/features (2026-11-06)", () => {
    const url = (schoolId: string) => `/api/v1/platform-admin/schools/${schoolId}/features`;
    const stored = async (schoolId: string) =>
      (await basePrisma.school.findUnique({ where: { id: schoolId }, select: { featureSwitches: true } }))
        ?.featureSwitches;
    const listed = async (schoolId: string) => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      expect(res.status).toBe(200);
      return res.body.find((r: { schoolId: string }) => r.schoolId === schoolId).featureSwitches;
    };

    it.each([
      ["owner", () => ownerAToken],
      ["admin", () => adminAToken],
      ["teacher", () => teacherAToken],
      ["bursar", () => bursarAToken],
    ])("is refused to the school's own %s, and changes nothing", async (_role, token) => {
      const res = await request(app.getHttpServer())
        .patch(url(schoolA))
        .set("Authorization", `Bearer ${token()}`)
        .send({ key: "assistant-help", enabled: true });
      expect(res.status).toBe(403);
      expect(await stored(schoolA)).toEqual({});
    });

    it("needs a session at all (401 without one)", async () => {
      const res = await request(app.getHttpServer()).patch(url(schoolA)).send({ key: "assistant-help", enabled: true });
      expect(res.status).toBe(401);
    });

    it("turns a key on and off for one school only, audits each write, and reads it back", async () => {
      const on = await request(app.getHttpServer())
        .patch(url(schoolA))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ key: "assistant-help", enabled: true });
      expect(on.status).toBe(200);
      expect(on.body).toEqual({ schoolId: schoolA, featureSwitches: { "assistant-help": true, "assistant-billing": false, "student-intake": false, "reminder-campaigns": false, "student-corrections": false, "assistant-workspace": false, "assistant-model-routing": false, "assistant-voice": false, "direct-bank-transfer": false, "student-credit": false, hr: false, branches: false, cbt: false, "section-settlement": false, "ai-assistant": false } });
      expect(await listed(schoolA)).toEqual({ "assistant-help": true, "assistant-billing": false, "student-intake": false, "reminder-campaigns": false, "student-corrections": false, "assistant-workspace": false, "assistant-model-routing": false, "assistant-voice": false, "direct-bank-transfer": false, "student-credit": false, hr: false, branches: false, cbt: false, "section-settlement": false, "ai-assistant": false });
      // The other school is untouched.
      expect(await stored(schoolB)).toEqual({});
      expect(await listed(schoolB)).toEqual({ "assistant-help": false, "assistant-billing": false, "student-intake": false, "reminder-campaigns": false, "student-corrections": false, "assistant-workspace": false, "assistant-model-routing": false, "assistant-voice": false, "direct-bank-transfer": false, "student-credit": false, hr: false, branches: false, cbt: false, "section-settlement": false, "ai-assistant": false });

      const audit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-feature", entityId: schoolA },
        orderBy: { createdAt: "desc" },
      });
      expect(audit).toMatchObject({ schoolId: null, userId: platformAdminUserId, entityType: "school" });
      expect(audit?.metadata).toEqual({ field: "featureSwitches", key: "assistant-help", from: false, to: true });

      // The resolver in the same process sees the write at once (invalidate).
      const resolver = app.get(FeatureSwitchesService);
      expect(await resolver.isOn(schoolA, "assistant-help")).toBe(true);

      const off = await request(app.getHttpServer())
        .patch(url(schoolA))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ key: "assistant-help", enabled: false });
      expect(off.status).toBe(200);
      expect(await listed(schoolA)).toEqual({ "assistant-help": false, "assistant-billing": false, "student-intake": false, "reminder-campaigns": false, "student-corrections": false, "assistant-workspace": false, "assistant-model-routing": false, "assistant-voice": false, "direct-bank-transfer": false, "student-credit": false, hr: false, branches: false, cbt: false, "section-settlement": false, "ai-assistant": false });
      expect(await resolver.isOn(schoolA, "assistant-help")).toBe(false);
      const offAudit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-feature", entityId: schoolA },
        orderBy: { createdAt: "desc" },
      });
      expect(offAudit?.metadata).toEqual({ field: "featureSwitches", key: "assistant-help", from: true, to: false });
    });

    it("audits a write of the value already held, with from equal to to", async () => {
      await request(app.getHttpServer())
        .patch(url(schoolB))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ key: "assistant-help", enabled: false })
        .expect(200);
      const audit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-feature", entityId: schoolB },
        orderBy: { createdAt: "desc" },
      });
      expect(audit?.metadata).toEqual({ field: "featureSwitches", key: "assistant-help", from: false, to: false });
    });

    it("keeps keys it does not touch, including ones this build does not know", async () => {
      // A stray key written by hand must survive a write to another key, and
      // still never read as a feature.
      await basePrisma.school.update({ where: { id: schoolB }, data: { featureSwitches: { "legacy-key": true } } });
      await request(app.getHttpServer())
        .patch(url(schoolB))
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ key: "assistant-help", enabled: true })
        .expect(200);
      expect(await stored(schoolB)).toEqual({ "legacy-key": true, "assistant-help": true });
      expect(await listed(schoolB)).toEqual({ "assistant-help": true, "assistant-billing": false, "student-intake": false, "reminder-campaigns": false, "student-corrections": false, "assistant-workspace": false, "assistant-model-routing": false, "assistant-voice": false, "direct-bank-transfer": false, "student-credit": false, hr: false, branches: false, cbt: false, "section-settlement": false, "ai-assistant": false });
      await basePrisma.school.update({ where: { id: schoolB }, data: { featureSwitches: {} } });
    });

    it("refuses unknown keys, non-boolean values, extra fields and unknown schools", async () => {
      const send = (schoolId: string, body: unknown) =>
        request(app.getHttpServer())
          .patch(url(schoolId))
          .set("Authorization", `Bearer ${platformAdminToken}`)
          .send(body as object);
      expect((await send(schoolA, { key: "not-a-feature", enabled: true })).status).toBe(400);
      expect((await send(schoolA, { key: "assistant-help", enabled: "true" })).status).toBe(400);
      expect((await send(schoolA, { key: "assistant-help", enabled: true, schoolId: schoolB })).status).toBe(400);
      expect((await send(schoolA, {})).status).toBe(400);
      expect((await send("does-not-exist", { key: "assistant-help", enabled: true })).status).toBe(404);
      expect(await stored(schoolA)).toEqual({ "assistant-help": false });
    });
  });

  describe("PATCH /platform-admin/schools/:schoolId/plan (2026-10-11)", () => {
    const listRow = async (schoolId: string) => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      expect(res.status).toBe(200);
      return res.body.find((r: { schoolId: string }) => r.schoolId === schoolId) as {
        plan: string;
        studentCapOverride: number | null;
        studentCap: number | null;
        studentsOnRoll: number;
      };
    };

    it("is refused to school staff, audited, and read back for that school only", async () => {
      const before = await listRow(schoolA);
      expect(before).toMatchObject({ plan: "FREE", studentCapOverride: null, studentCap: 100, studentsOnRoll: 1 });

      expect((await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/plan`)
        .set("Authorization", `Bearer ${ownerAToken}`)
        .send({ plan: "GROWTH", studentCapOverride: null })).status).toBe(403);

      const res = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/plan`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ plan: "STARTER", studentCapOverride: 250 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ schoolId: schoolA, plan: "STARTER", studentCapOverride: 250, studentCap: 250 });
      expect(await listRow(schoolA)).toMatchObject({ plan: "STARTER", studentCapOverride: 250, studentCap: 250 });
      expect(await listRow(schoolB)).toMatchObject({ plan: "FREE", studentCapOverride: null });

      const audit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.schools.set-plan", entityId: schoolA },
        orderBy: { createdAt: "desc" },
      });
      expect(audit).toMatchObject({ schoolId: null, userId: platformAdminUserId, entityType: "school" });
      expect(audit?.metadata).toMatchObject({
        from: { plan: "FREE", studentCapOverride: null },
        to: { plan: "STARTER", studentCapOverride: 250 },
      });

      await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/plan`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ plan: "FREE", studentCapOverride: null })
        .expect(200);
    });

    it("rejects an unknown plan, a non-positive cap and unknown schools", async () => {
      for (const body of [
        { plan: "GOLD", studentCapOverride: null },
        { plan: "FREE", studentCapOverride: 0 },
        { plan: "FREE" },
      ]) {
        expect((await request(app.getHttpServer())
          .patch(`/api/v1/platform-admin/schools/${schoolA}/plan`)
          .set("Authorization", `Bearer ${platformAdminToken}`)
          .send(body)).status).toBe(400);
      }
      expect((await request(app.getHttpServer())
        .patch("/api/v1/platform-admin/schools/does-not-exist/plan")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ plan: "FREE", studentCapOverride: null })).status).toBe(404);
    });
  });

  describe("PATCH /platform-admin/schools/:schoolId/ai-budget (2026-10-06)", () => {
    const listRow = async (schoolId: string) => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      return res.body.find((r: { schoolId: string }) => r.schoolId === schoolId);
    };

    it("an ordinary staff session gets a 403, no token a 401, and neither moves the row", async () => {
      const forbidden = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai-budget`)
        .set("Authorization", `Bearer ${ownerAToken}`)
        .send({ aiMonthlyTokenBudget: 5 });
      expect(forbidden.status).toBe(403);
      const unauthorized = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai-budget`)
        .send({ aiMonthlyTokenBudget: 5 });
      expect(unauthorized.status).toBe(401);
      const school = await basePrisma.school.findUnique({ where: { id: schoolA }, select: { aiMonthlyTokenBudget: true } });
      expect(school?.aiMonthlyTokenBudget).toBeNull();
    });

    it("sets a cap, then clears it back to the default, round-tripping through the row, the list and the audit trail", async () => {
      const before = await listRow(schoolA);
      expect(before.aiMonthlyTokenBudget).toBeNull();
      const platformDefault = before.aiEffectiveMonthlyTokenBudget;
      expect(platformDefault).toBeGreaterThan(0);

      const set = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai-budget`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiMonthlyTokenBudget: 750_000 });
      expect(set.status).toBe(200);
      expect(set.body).toEqual({ schoolId: schoolA, aiMonthlyTokenBudget: 750_000, aiEffectiveMonthlyTokenBudget: 750_000 });
      expect((await basePrisma.school.findUnique({ where: { id: schoolA } }))?.aiMonthlyTokenBudget).toBe(750_000);
      const capped = await listRow(schoolA);
      expect(capped.aiMonthlyTokenBudget).toBe(750_000);
      expect(capped.aiEffectiveMonthlyTokenBudget).toBe(750_000);

      const cleared = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/${schoolA}/ai-budget`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiMonthlyTokenBudget: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.aiMonthlyTokenBudget).toBeNull();
      expect(cleared.body.aiEffectiveMonthlyTokenBudget).toBe(platformDefault);
      expect((await listRow(schoolA)).aiMonthlyTokenBudget).toBeNull();

      const audit = await basePrisma.auditLog.findMany({
        where: { userId: platformAdminUserId, action: "platform_admin.schools.set-ai-budget", entityId: schoolA },
        orderBy: { createdAt: "asc" },
        select: { metadata: true, schoolId: true },
      });
      expect(audit.map((a) => a.metadata)).toEqual([
        { field: "aiMonthlyTokenBudget", from: null, to: 750_000 },
        { field: "aiMonthlyTokenBudget", from: 750_000, to: null },
      ]);
      expect(audit.every((a) => a.schoolId === null)).toBe(true);
    });

    it("rejects a non-integer, a negative, an over-large or a string budget, and an unknown school", async () => {
      for (const bad of [1.5, -1, 1_000_000_001, "500000"]) {
        const res = await request(app.getHttpServer())
          .patch(`/api/v1/platform-admin/schools/${schoolA}/ai-budget`)
          .set("Authorization", `Bearer ${platformAdminToken}`)
          .send({ aiMonthlyTokenBudget: bad });
        expect(res.status, String(bad)).toBe(400);
      }
      const missing = await request(app.getHttpServer())
        .patch(`/api/v1/platform-admin/schools/00000000-0000-0000-0000-000000000000/ai-budget`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ aiMonthlyTokenBudget: 1000 });
      expect(missing.status).toBe(404);
    });
  });

  describe("owner invitations: resend and cancel (2026-10-06)", () => {
    const provision = async (label: string) => {
      const ownerEmail = `resend-${label}-${runId}@example.test`;
      const res = await request(app.getHttpServer())
        .post("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ schoolName: `Resend ${label} ${runId}`, ownerEmail });
      expect(res.status).toBe(201);
      schoolIdsToCleanup.add(res.body.schoolId);
      return { schoolId: res.body.schoolId as string, ownerEmail, token: res.body.acceptUrl.split("/invitations/")[1] as string };
    };
    const invitationStatus = async (token: string) =>
      (await request(app.getHttpServer()).get(`/api/v1/invitations/${token}`)).status;
    const resend = (schoolId: string, body: object = {}, token = platformAdminToken) =>
      request(app.getHttpServer())
        .post(`/api/v1/platform-admin/schools/${schoolId}/owner-invitation/resend`)
        .set("Authorization", `Bearer ${token}`)
        .send(body);

    it("an ordinary staff session gets a 403 on both routes, and nothing changes", async () => {
      const p = await provision("forbidden");
      expect((await resend(p.schoolId, {}, ownerAToken)).status).toBe(403);
      const cancel = await request(app.getHttpServer())
        .post(`/api/v1/platform-admin/schools/${p.schoolId}/owner-invitation/cancel`)
        .set("Authorization", `Bearer ${ownerAToken}`);
      expect(cancel.status).toBe(403);
      expect(await invitationStatus(p.token)).toBe(200);
    });

    it("resend to the same address kills the old link and the new one works end to end", async () => {
      const p = await provision("same");
      const res = await resend(p.schoolId);
      expect(res.status).toBe(200);
      expect(res.body.ownerEmail).toBe(p.ownerEmail);
      const newToken = res.body.acceptUrl.split("/invitations/")[1];
      expect(newToken).not.toBe(p.token);

      expect(await invitationStatus(p.token)).toBe(410); // the old link now reads as expired
      expect(await invitationStatus(newToken)).toBe(200);

      const accept = await request(app.getHttpServer())
        .post(`/api/v1/invitations/${newToken}/accept`)
        .send({ firstName: "Re", lastName: "Sent", password: "Correct-Horse-Resent-9", ndprConsent: true });
      expect(accept.status).toBe(200);
      expect(accept.body.school.id).toBe(p.schoolId);
      userIdsForAuditCleanup.add(accept.body.user.id);

      // Now the school has an owner: the roster says so, and resend is refused.
      const list = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      const row = list.body.find((r: { schoolId: string }) => r.schoolId === p.schoolId);
      expect(row.hasOwner).toBe(true);
      const refused = await resend(p.schoolId);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("SCHOOL_HAS_OWNER");
    });

    it("resend to a corrected address goes to the new address, and the old address is free again", async () => {
      const p = await provision("typo");
      const corrected = `Corrected-${runId}@Example.test`;
      const res = await resend(p.schoolId, { ownerEmail: corrected });
      expect(res.status).toBe(200);
      expect(res.body.ownerEmail).toBe(corrected.toLowerCase());
      expect(await invitationStatus(p.token)).toBe(410);

      const audit = await basePrisma.auditLog.findFirst({
        where: { action: "platform_admin.owner-invitation.resend", entityId: p.schoolId },
        select: { metadata: true, schoolId: true },
      });
      expect(audit?.schoolId).toBeNull();
      expect(audit?.metadata).toMatchObject({ emailChanged: true, endedCount: 1 });
      expect(JSON.stringify(audit?.metadata)).not.toContain(corrected.toLowerCase()); // redacted, not the raw address
    });

    it("resend works after the invitation has expired — the case the roster's pending flag cannot show", async () => {
      const p = await provision("lapsed");
      await basePrisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_school_id', ${p.schoolId}, true)`;
        await tx.invitation.updateMany({ where: { schoolId: p.schoolId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      });
      const list = await request(app.getHttpServer())
        .get("/api/v1/platform-admin/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`);
      const row = list.body.find((r: { schoolId: string }) => r.schoolId === p.schoolId);
      expect(row).toMatchObject({ hasOwner: false, ownerInvitePending: false });

      const res = await resend(p.schoolId);
      expect(res.status).toBe(200);
      expect(await invitationStatus(res.body.acceptUrl.split("/invitations/")[1])).toBe(200);
    });

    it("resend to an address that already has an account is refused, and the open invitation is left alone", async () => {
      const p = await provision("taken");
      const res = await resend(p.schoolId, { ownerEmail: `owner-a-${runId}@example.test` });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("EMAIL_TAKEN");
      expect(await invitationStatus(p.token)).toBe(200); // the transaction rolled back
    });

    it("cancel ends the open invitation without sending another; a second cancel ends nothing", async () => {
      const p = await provision("cancel");
      const cancel = () =>
        request(app.getHttpServer())
          .post(`/api/v1/platform-admin/schools/${p.schoolId}/owner-invitation/cancel`)
          .set("Authorization", `Bearer ${platformAdminToken}`);
      const first = await cancel();
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ schoolId: p.schoolId, cancelledCount: 1 });
      expect(await invitationStatus(p.token)).toBe(410);
      expect((await cancel()).body.cancelledCount).toBe(0);
    });

    it("an unknown school is a 404 on both routes", async () => {
      const unknown = "00000000-0000-0000-0000-000000000000";
      expect((await resend(unknown, { ownerEmail: `x-${runId}@example.test` })).status).toBe(404);
      const cancel = await request(app.getHttpServer())
        .post(`/api/v1/platform-admin/schools/${unknown}/owner-invitation/cancel`)
        .set("Authorization", `Bearer ${platformAdminToken}`);
      expect(cancel.status).toBe(404);
    });
  });

  it("every platform-admin read/write writes an audit_logs row namespaced platform_admin.*", async () => {
    const rows = await basePrisma.auditLog.findMany({
      where: { userId: platformAdminUserId, action: { startsWith: "platform_admin." } },
      select: { action: true },
    });
    const actions = new Set(rows.map((r) => r.action));
    expect(actions.has("platform_admin.login")).toBe(true);
    expect(actions.has("platform_admin.schools.list")).toBe(true);
    expect(actions.has("platform_admin.users.list")).toBe(true);
    expect(actions.has("platform_admin.schools.create")).toBe(true);
    expect(actions.has("platform_admin.schools.set-early-access")).toBe(true);
    expect(actions.has("platform_admin.schools.set-pioneer")).toBe(true);
    expect(actions.has("platform_admin.schools.set-ai-enabled")).toBe(true);
    expect(actions.has("platform_admin.schools.set-staff-mobile")).toBe(true);
    expect(actions.has("platform_admin.schools.set-ai-budget")).toBe(true);
    expect(actions.has("platform_admin.owner-invitation.resend")).toBe(true);
    expect(actions.has("platform_admin.owner-invitation.cancel")).toBe(true);
  });

  it("import-boundary: the platform-admin service never imports withTenant or references Invoice/Payment/Student Prisma delegates", () => {
    const servicePath = path.join(
      __dirname,
      "..",
      "modules",
      "platform-admin",
      "platform-admin.service.ts",
    );
    const source = fs.readFileSync(servicePath, "utf-8");
    expect(source).not.toMatch(/\bwithTenant\b/);
    expect(source).not.toMatch(/\.invoice\./i);
    expect(source).not.toMatch(/\.payment\./i);
    expect(source).not.toMatch(/\.student\./i);
  });
});
