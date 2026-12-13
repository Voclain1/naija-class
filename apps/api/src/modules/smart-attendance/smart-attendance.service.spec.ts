import { createHash, randomUUID } from "node:crypto";

import { Global, Module, type INestApplication } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { basePrisma, withTenant } from "@school-kit/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider.js";
import { HttpExceptionFilter } from "../../common/http-exception.filter.js";
import { portalBaseUrl } from "../../common/portal-url.js";
import { deleteSchoolRows } from "../platform-admin/school-deletion.js";
import { AuthService } from "../auth/auth.service.js";
import { idCardToken } from "../id-cards/id-card-token.js";
import { lagosToday } from "../id-cards/id-cards.service.js";
import { SmartAttendanceModule } from "./smart-attendance.module.js";
import { SmartAttendanceService } from "./smart-attendance.service.js";

@Global()
@Module({
  providers: [{ provide: REDIS_AUTH_CLIENT, useValue: {
    get: async () => null, set: async () => "OK", del: async () => 1,
  } }],
  exports: [REDIS_AUTH_CLIENT],
})
class FictionalSessionCacheModule {}

const service = new SmartAttendanceService();
const schoolIds: string[] = [];
const schoolDay = () => lagosToday();
const settings = {
  enabled: true, weekdays: [1, 2, 3, 4, 5, 6, 7], studentArrival: 0, staffArrival: 0, graceMinutes: 0,
};

async function session(schoolId: string, userId: string): Promise<AuthContext> {
  const row = await withTenant(schoolId, (db) => db.session.create({
    data: { userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3600_000) },
  }));
  return { schoolId, userId, sessionId: row.id };
}

async function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const slug = `presence-${suffix}`;
  const signed = await new AuthService().signupOwner({
    schoolName: "Fictional Gate Academy", schoolSlug: slug, ownerFirstName: "Fictional", ownerLastName: "Owner",
    ownerEmail: `${slug}@example.test`, ownerPhone: `+23498${Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0")}`,
    password: "Correct-Horse-9", ndprConsent: true,
  }, { ipAddress: "127.0.0.1", userAgent: "attendance-fixture" });
  const schoolId = signed.school.id;
  schoolIds.push(schoolId);
  await basePrisma.school.update({ where: { id: schoolId }, data: { status: "ACTIVE", onboardingStep: 5 } });
  const owner = await session(schoolId, signed.user.id);
  const { user, secondUser, year, student } = await withTenant(schoolId, async (db) => {
    const user = await db.user.create({ data: { schoolId, email: `gate-${slug}@example.test`, firstName: "Fictional", lastName: "Operator" } });
    const secondUser = await db.user.create({ data: { schoolId, email: `gate-2-${slug}@example.test`, firstName: "Second", lastName: "Operator" } });
    const year = await db.academicYear.create({ data: { schoolId, label: "Gate fixture year",
      startDate: new Date("2020-01-01"), endDate: new Date("2099-12-31"), isCurrent: true } });
    const student = await db.student.create({ data: { schoolId, admissionNumber: suffix, firstName: "Fictional",
      lastName: "Student", dateOfBirth: new Date("2014-01-01"), gender: "FEMALE" } });
    return { user, secondUser, year, student };
  });
  const operator = await session(schoolId, user.id);
  const otherOperator = await session(schoolId, secondUser.id);
  return { schoolId, slug, owner, operator, otherOperator, year, student };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function issued(fx: Fixture, staff = false) {
  const card = await withTenant(fx.schoolId, (db) => db.idCard.create({ data: {
    schoolId: fx.schoolId, academicYearId: fx.year.id, cardNumber: randomUUID(),
    holderKind: staff ? "STAFF" : "STUDENT", userId: staff ? fx.owner.userId : null,
    studentId: staff ? null : fx.student.id, issuedBy: fx.owner.userId,
  } }));
  return { ...card, credential: idCardToken(fx.slug, card.id) };
}

describe("Smart Attendance against PostgreSQL and runtime RLS", () => {
  let app: INestApplication;
  let a: Fixture;
  let b: Fixture;
  let card: Awaited<ReturnType<typeof issued>>;
  let staff: Awaited<ReturnType<typeof issued>>;
  const stationId = randomUUID();
  const exitId = randomUUID();
  const input = (direction: "IN" | "OUT", credential?: string, station = stationId) => ({
    id: randomUUID(), stationId: station, credential: credential ?? card.credential, direction, identityConfirmed: true as const,
  });

  beforeAll(async () => {
    vi.stubEnv("SMART_ATTENDANCE_ENABLED", "true");
    const testing = await Test.createTestingModule({
      imports: [FictionalSessionCacheModule, SmartAttendanceModule],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    }).compile();
    app = testing.createNestApplication();
    app.setGlobalPrefix("api/v1");
    await app.init();
    a = await fixture();
    b = await fixture();
    card = await issued(a);
    staff = await issued(a, true);
    await service.saveStation(a.owner, { id: stationId, name: "Fixture main gate", operatorId: a.operator.userId, direction: "BOTH", enabled: true });
    await service.saveStation(a.owner, { id: exitId, name: "Fixture annex", operatorId: a.otherOperator.userId, direction: "BOTH", enabled: true });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.close();
    // Exercise the same isolated tenant-erasure path used by platform admin.
    for (const schoolId of schoolIds) await withTenant(schoolId, (db) => deleteSchoolRows(db, schoolId));
    await basePrisma.$disconnect();
  });

  it("requires the platform and school gates, and prevents stale policy writes", async () => {
    expect(await service.policy(a.owner)).toMatchObject({ enabled: false, version: 0, offlineEnabled: false });
    await expect(service.scan(a.operator, input("IN"))).rejects.toMatchObject({ code: "PRESENCE_DISABLED" });
    await service.configure(a.owner, { ...settings, expectedVersion: 0 });
    try {
      vi.stubEnv("SMART_ATTENDANCE_ENABLED", "false");
      await expect(service.scan(a.operator, input("IN"))).rejects.toMatchObject({ code: "PRESENCE_DISABLED" });
    } finally { vi.stubEnv("SMART_ATTENDANCE_ENABLED", "true"); }
    await expect(service.configure(a.owner, { ...settings, expectedVersion: 0 })).rejects.toMatchObject({ code: "PRESENCE_POLICY_CHANGED" });
  });

  it("returns minimal identity for the existing printed URL without recording a visit", async () => {
    const result = await service.lookup(a.operator, { stationId, credential: `${portalBaseUrl()}/id/${card.credential}` });
    expect(result).toEqual({ displayName: "Fictional Student", holderKind: "STUDENT" });
    expect((await service.days(a.owner, { day: schoolDay(), limit: 50, offset: 0 })).data).toEqual([]);
    const foreign = await issued(b);
    for (const credential of [foreign.credential, idCardToken(b.slug, card.id), card.credential.slice(0, -1), `https://invalid.example/id/${card.credential}`]) {
      await expect(service.lookup(a.operator, { stationId, credential })).rejects.toMatchObject({ code: "PRESENCE_CARD_INVALID" });
    }
  });

  it("requires a live assigned session and gives the scanner no reporting or management access", async () => {
    await expect(service.scan(a.otherOperator, input("IN"))).rejects.toMatchObject({ code: "PRESENCE_STATION_UNAVAILABLE" });
    await expect(service.scan(b.owner, input("IN"))).rejects.toMatchObject({ code: "PRESENCE_CARD_INVALID" });
    const read = { day: schoolDay(), limit: 50, offset: 0 };
    await expect(service.days(a.operator, read)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.events(a.operator, read, true)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.configure(a.operator, { ...settings, expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const revoked = await session(a.schoolId, a.operator.userId);
    await withTenant(a.schoolId, (db) => db.session.update({ where: { id: revoked.sessionId }, data: { revokedAt: new Date() } }));
    await expect(service.scan(revoked, input("IN"))).rejects.toMatchObject({ code: "INVALID_SESSION" });
  });

  it("requires staff authentication and accepts a supervised scan over HTTP", async () => {
    const token = randomUUID() + randomUUID();
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await withTenant(a.schoolId, (db) => db.session.update({
      where: { id: a.operator.sessionId }, data: { tokenHash },
    }));
    const path = "/api/v1/smart-attendance/scans";
    const server = app.getHttpServer();
    const payload = input("OUT");
    await request(server).post(path).send(payload).expect(401);
    await request(server).post(path).set("Authorization", `Bearer ${token}`)
      .send({ ...payload, capturedAt: new Date().toISOString() }).expect(400);
    const result = await request(server).post(path).set("Authorization", `Bearer ${token}`)
      .send(payload).expect(200);
    expect(result.body).toMatchObject({ event: { outcome: "NO_OPEN_VISIT" }, replayed: false });
    expect(result.headers["cache-control"]).toBe("no-store");
  });

  it("serializes idempotency and different stations, and supports multiple visits", async () => {
    expect((await service.scan(a.operator, input("OUT"))).event.outcome).toBe("NO_OPEN_VISIT");
    const scan = input("IN");
    const results = await Promise.all([
      service.scan(a.operator, scan), service.scan(a.operator, scan),
      service.scan(a.otherOperator, input("IN", card.credential, exitId)),
    ]);
    expect(results.slice(0, 2).filter((r) => r.replayed)).toHaveLength(1);
    expect(results[0]!.event.id).toBe(results[1]!.event.id);
    expect([results[0]!.event.outcome, results[2]!.event.outcome].sort()).toEqual(["ALREADY_IN", "RECORDED"]);
    await expect(service.scan(a.operator, { ...scan, direction: "OUT" })).rejects.toMatchObject({ code: "PRESENCE_IDEMPOTENCY_CONFLICT" });
    expect((await service.scan(a.operator, input("OUT"))).event.outcome).toBe("RECORDED");
    expect((await service.scan(a.operator, input("IN"))).event.outcome).toBe("RECORDED");
    expect((await service.scan(a.operator, input("OUT"))).event.outcome).toBe("RECORDED");
    const query = { day: schoolDay(), limit: 50, offset: 0 };
    expect((await service.days(a.owner, query)).data).toMatchObject([{ holderId: a.student.id, openSince: null }]);
    expect((await service.events(b.owner, query)).data).toEqual([]);
    expect(await withTenant(a.schoolId, (db) => db.attendanceRecord.count({ where: { schoolId: a.schoolId } }))).toBe(0);
    expect(await withTenant(a.schoolId, (db) => db.subjectAttendanceRecord.count({ where: { schoolId: a.schoolId } }))).toBe(0);
  });

  it("suppresses lateness on a school holiday and replays audited corrections without editing history", async () => {
    const date = new Date(schoolDay());
    await withTenant(a.schoolId, (db) => db.schoolEvent.create({ data: {
      schoolId: a.schoolId, title: "Fictional holiday", category: "HOLIDAY", startDate: date, endDate: date,
      createdBy: a.owner.userId, updatedBy: a.owner.userId,
    } }));
    const checkIn = (await service.scan(a.operator, input("IN", staff.credential))).event;
    const checkOut = (await service.scan(a.operator, input("OUT", staff.credential))).event;
    const query = { day: schoolDay(), kind: "STAFF" as const, limit: 50, offset: 0 };
    expect((await service.days(a.owner, query)).data[0]).toMatchObject({ lateMinutes: null, holderKind: "STAFF" });
    const correction = { id: randomUUID(), action: "VOID", reason: "WRONG_DIRECTION" } as const;
    await expect(service.correct(a.operator, checkOut.id, correction)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const response = await service.correct(a.owner, checkOut.id, correction);
    expect(response.event.outcome).toBe("CORRECTED");
    expect((await service.correct(a.owner, checkOut.id, correction)).replayed).toBe(true);
    expect((await service.days(a.owner, query)).data[0]).toMatchObject({ openSince: checkIn.capturedAt, lastOut: null });
    const rows = (await service.events(a.owner, query, true)).data;
    expect(rows.map((r) => r.action)).toEqual(["IN", "OUT", "VOID"]);
    expect(JSON.stringify(rows)).not.toContain(staff.credential);
    const audits = await withTenant(a.schoolId, (db) => db.auditLog.findMany({ where: {
      schoolId: a.schoolId, action: { in: ["presence.event.corrected", "presence.events.exported"] },
    } }));
    expect(audits.map((r) => r.action).sort()).toEqual(["presence.event.corrected", "presence.events.exported"]);
    const affected = await withTenant(a.schoolId, (db) => db.presenceEvent.deleteMany({ where: { schoolId: a.schoolId } }));
    expect(affected.count).toBe(0);
    await expect(withTenant(a.schoolId, (db) => db.presenceEvent.updateMany({
      where: { schoolId: a.schoolId }, data: { outcome: "NO_OPEN_VISIT" },
    }))).rejects.toThrow();
  });

  it("rejects replaced cards, deactivated holders, and expired academic sessions", async () => {
    const tryCard = (credential: string) => service.lookup(a.operator, { stationId, credential });
    await withTenant(a.schoolId, (db) => db.idCard.update({ where: { id: card.id }, data: { status: "REPLACED", endedAt: new Date() } }));
    await expect(tryCard(card.credential)).rejects.toMatchObject({ code: "PRESENCE_CARD_INVALID" });
    const replacement = await issued(a);
    await withTenant(a.schoolId, (db) => db.student.update({ where: { id: a.student.id }, data: { status: "WITHDRAWN" } }));
    await expect(tryCard(replacement.credential)).rejects.toMatchObject({ code: "PRESENCE_CARD_INVALID" });
    await withTenant(a.schoolId, (db) => db.academicYear.update({ where: { id: a.year.id }, data: { endDate: new Date("2021-01-01") } }));
    await expect(tryCard(staff.credential)).rejects.toMatchObject({ code: "PRESENCE_CARD_INVALID" });
  });
});
