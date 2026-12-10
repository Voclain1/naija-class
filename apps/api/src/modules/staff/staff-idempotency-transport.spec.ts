// Staff Management 2.0 — Idempotency-Key at the TRANSPORT layer.
//
// staff-management.spec.ts proves the backend idempotency semantics, but it
// boots without CORS and without the global prefix, so it cannot prove a
// browser on an approved origin is allowed to send the header, nor that the
// header survives the real HTTP boundary into the service. This suite boots
// production-shaped — global prefix `api/v1` plus the exact configureCors()
// main.ts uses — and drives preflight + actual requests with Origin headers.
//
// What this does not prove: real-browser enforcement (the browser's contract
// given the headers asserted here), the hosted preview proxy forwarding the
// header (frontend-owned; see the contract §2), or production CORS env
// values on the VPS (deploy config; this suite injects its own origins).
import { Global, Module, type INestApplication } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import Redis from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { AuthGuard } from "../../common/auth/auth.guard";
import { hashPassword } from "../../common/auth/password";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider";
import { createSession } from "../../common/auth/sessions";
import { configureCors } from "../../common/cors";
import { EmailService } from "../../common/email/email.service";
import { HttpExceptionFilter } from "../../common/http-exception.filter";
import { LoginLockoutService } from "../../common/auth/login-lockout";
import { StaffAccessService } from "./staff-access.service";
import { StaffController } from "./staff.controller";
import { StaffReauthLimiter } from "./staff-reauth-limiter";
import { StaffService } from "./staff.service";

const PASSWORD = "Correct-Horse-9";
const runId = Math.random().toString(36).slice(2, 8);
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");

const WEB_ORIGIN = "https://app.example.test";
const PORTAL_ORIGIN = "https://portal.example.test";
const SCHOOL_ORIGIN = "https://virgo.schoolkit.ng";
const EVIL_ORIGIN = "https://evil.example.test";

@Global()
@Module({ providers: [{ provide: REDIS_AUTH_CLIENT, useValue: redis }], exports: [REDIS_AUTH_CLIENT] })
class RealRedisModule {}

@Module({
  imports: [RealRedisModule],
  controllers: [StaffController],
  providers: [
    StaffService,
    StaffAccessService,
    StaffReauthLimiter,
    LoginLockoutService,
    AuthGuard,
    PermissionsGuard,
    { provide: EmailService, useValue: { send: async () => undefined } },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
class StaffTransportTestModule {}

interface Person {
  id: string;
  token: string;
}

let app: INestApplication;
let schoolId: string;
let admin: Person;
const savedEnv: Record<string, string | undefined> = {};

async function makePerson(label: string, roleKeys: string[]): Promise<Person> {
  const roles = await basePrisma.role.findMany({
    where: { schoolId: null, isSystem: true, key: { in: roleKeys } },
    select: { id: true },
  });
  const passwordHash = await hashPassword(PASSWORD);
  const user = await withTenant(schoolId, (db) =>
    db.user.create({
      data: {
        schoolId,
        email: `${label}-${runId}@example.test`,
        firstName: label,
        lastName: `Transport${runId}`,
        passwordHash,
        emailVerified: true,
        roles: { create: roles.map((r) => ({ roleId: r.id })) },
      },
      select: { id: true },
    }),
  );
  const { rawToken } = await createSession(schoolId, user.id, { ipAddress: "127.0.0.1", userAgent: "vitest" });
  return { id: user.id, token: rawToken };
}

const auditRows = (targetId: string) =>
  withTenant(schoolId, (db) =>
    db.auditLog.findMany({
      where: { action: "staff.sessions-revoke", entityId: targetId },
      orderBy: { createdAt: "asc" },
    }),
  );

function preflight(origin: string, path: string) {
  return request(app.getHttpServer())
    .options(path)
    .set("Origin", origin)
    .set("Access-Control-Request-Method", "POST")
    .set("Access-Control-Request-Headers", "authorization,content-type,idempotency-key");
}

function revoke(targetId: string, key: string, reason = "Lost phone", origin = WEB_ORIGIN) {
  return request(app.getHttpServer())
    .post(`/api/v1/staff/${targetId}/sessions/revoke`)
    .set("Origin", origin)
    .set("Authorization", `Bearer ${admin.token}`)
    .set("Idempotency-Key", key)
    .send({ reason });
}

beforeAll(async () => {
  for (const name of ["CORS_ORIGIN", "CORS_ORIGIN_PORTAL", "CORS_ORIGIN_CBT", "SCHOOL_ADDRESS_DOMAIN"]) {
    savedEnv[name] = process.env[name];
  }
  process.env.CORS_ORIGIN = WEB_ORIGIN;
  process.env.CORS_ORIGIN_PORTAL = PORTAL_ORIGIN;
  process.env.CORS_ORIGIN_CBT = "https://cbt.example.test";
  process.env.SCHOOL_ADDRESS_DOMAIN = "schoolkit.ng";

  const mod = await Test.createTestingModule({ imports: [StaffTransportTestModule] }).compile();
  app = mod.createNestApplication();
  app.setGlobalPrefix("api/v1");
  configureCors(app);
  await app.init();

  const school = await basePrisma.school.create({
    data: { name: `Staff Transport ${runId}`, slug: `staff-transport-${runId}`, status: "ACTIVE" },
    select: { id: true },
  });
  schoolId = school.id;
  admin = await makePerson("admin", ["admin"]);
});

afterAll(async () => {
  if (schoolId) await basePrisma.school.delete({ where: { id: schoolId } }).catch(() => undefined);
  await app.close();
  redis.disconnect();
  await basePrisma.$disconnect();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("CORS preflight for Idempotency-Key", () => {
  it("permits the header for the approved web origin, with credentials", async () => {
    const teacher = await makePerson("preflight", ["teacher"]);
    const r = await preflight(WEB_ORIGIN, `/api/v1/staff/${teacher.id}/sessions/revoke`);
    expect(r.status).toBe(204);
    expect(r.headers["access-control-allow-origin"]).toBe(WEB_ORIGIN);
    expect(r.headers["access-control-allow-credentials"]).toBe("true");
    expect(r.headers["access-control-allow-methods"]).toContain("POST");
    const allowed = String(r.headers["access-control-allow-headers"]).toLowerCase();
    expect(allowed).toContain("idempotency-key");
    expect(allowed).toContain("authorization");
    expect(allowed).toContain("content-type");
  });

  it("permits a school address with credentials, and the portal origin without", async () => {
    const school = await preflight(SCHOOL_ORIGIN, "/api/v1/staff/roles");
    expect(school.headers["access-control-allow-origin"]).toBe(SCHOOL_ORIGIN);
    expect(school.headers["access-control-allow-credentials"]).toBe("true");
    expect(String(school.headers["access-control-allow-headers"]).toLowerCase()).toContain("idempotency-key");

    const portal = await preflight(PORTAL_ORIGIN, "/api/v1/staff/roles");
    expect(portal.headers["access-control-allow-origin"]).toBe(PORTAL_ORIGIN);
    expect(portal.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("does not approve an unapproved origin (no allow-origin, no credentials)", async () => {
    // CORS does not stop non-browser clients executing a request; what it
    // withholds is the browser's permission to send/read cross-origin. The
    // assertion is therefore about the headers, not a server-side block.
    const r = await preflight(EVIL_ORIGIN, "/api/v1/staff/roles");
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    expect(r.headers["access-control-allow-credentials"]).toBeUndefined();

    const actual = await request(app.getHttpServer())
      .get("/api/v1/staff")
      .set("Origin", EVIL_ORIGIN)
      .set("Authorization", `Bearer ${admin.token}`);
    expect(actual.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("Idempotency-Key over real HTTP transport", () => {
  it("reaches the backend unchanged and is recorded on the audit row", async () => {
    const teacher = await makePerson("reaches", ["teacher"]);
    const key = `transport-${runId}-reaches`;
    const r = await revoke(teacher.id, key);
    expect(r.status).toBe(200);
    expect(r.body.replayed).toBe(false);
    expect(r.headers["access-control-allow-origin"]).toBe(WEB_ORIGIN);
    expect(r.headers["access-control-allow-credentials"]).toBe("true");
    expect(String(r.headers["access-control-expose-headers"]).toLowerCase()).toContain("content-disposition");

    const rows = await auditRows(teacher.id);
    expect(rows).toHaveLength(1);
    expect((rows[0].metadata as { idempotencyKey?: string }).idempotencyKey).toBe(key);

    // Negative control: a malformed key is refused by the service's format
    // check, which is only possible if the header reached the backend.
    const bad = await revoke(teacher.id, "short");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("INVALID_IDEMPOTENCY_KEY");
  });

  it("a lost confirmation response can be retried with the original key; mutation and audit happen once", async () => {
    const teacher = await makePerson("lostresponse", ["teacher"]);
    const key = `transport-${runId}-lost`;
    // The first response is deliberately not branched on: the server has
    // committed, the client never saw the outcome. (A true socket drop
    // mid-response is racy — the abort may land before commit — and belongs
    // in manual/e2e verification, not CI.)
    const first = await revoke(teacher.id, key);
    expect(first.status).toBe(200);

    const fresh = await createSession(schoolId, teacher.id, { ipAddress: "127.0.0.1", userAgent: "vitest" });
    const retry = await revoke(teacher.id, key);
    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBe(true);
    expect(retry.body.effects.sessionsEnded).toBe(first.body.effects.sessionsEnded);

    // Mutation once: the session created after the first call survives the
    // retry (403 = authenticated teacher without user.read; 401 = dead).
    const probe = await request(app.getHttpServer())
      .get("/api/v1/staff")
      .set("Origin", WEB_ORIGIN)
      .set("Authorization", `Bearer ${fresh.rawToken}`);
    expect(probe.status).toBe(403);

    // Audit once, carrying the original key.
    const rows = await auditRows(teacher.id);
    expect(rows).toHaveLength(1);
    expect((rows[0].metadata as { idempotencyKey?: string }).idempotencyKey).toBe(key);
  });

  it("conflicting reuse of the same key is rejected and changes nothing", async () => {
    const teacher = await makePerson("conflict", ["teacher"]);
    const key = `transport-${runId}-conflict`;
    const first = await revoke(teacher.id, key);
    expect(first.status).toBe(200);
    const fresh = await createSession(schoolId, teacher.id, { ipAddress: "127.0.0.1", userAgent: "vitest" });

    const conflict = await revoke(teacher.id, key, "A different reason");
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await auditRows(teacher.id)).toHaveLength(1);

    const probe = await request(app.getHttpServer())
      .get("/api/v1/staff")
      .set("Origin", WEB_ORIGIN)
      .set("Authorization", `Bearer ${fresh.rawToken}`);
    expect(probe.status).toBe(403);
  });
});
