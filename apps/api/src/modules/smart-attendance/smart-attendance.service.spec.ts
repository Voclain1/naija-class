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
import { PresenceExtensionsService } from "./presence-extensions.service.js";
import { gateNoticeCurrent } from "./presence-notice.js";
import { PresenceReadService } from "./presence-read.service.js";
import { PresenceReportService } from "./presence-report.service.js";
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

  it("qualifies device proof, offline replay, invalid clocks, review ordering and revocation", async () => {
    vi.stubEnv("SMART_ATTENDANCE_OFFLINE", "true");
    const ext = new PresenceExtensionsService(service);
    await ext.features(a.owner, { offline: true, mobile: false, schedules: false, notifications: false });
    const device = await ext.enroll(a.owner, { stationId, label: "Fictional guarded device" });
    await expect(ext.grant(a.operator, { ...device, deviceKey: "x".repeat(43) })).rejects.toMatchObject({ code: "PRESENCE_DEVICE_UNAVAILABLE" });
    const grant = await ext.grant(a.operator, device);
    const arrival = { ...input("IN"), elapsedMs: 0, deviceCapturedAt: grant.startsAt.toISOString() };
    const departure = { ...input("OUT"), elapsedMs: 0, deviceCapturedAt: grant.startsAt.toISOString() };
    const drift = { ...input("IN"), elapsedMs: 0, deviceCapturedAt: new Date(+grant.startsAt - 180_000).toISOString() };
    const batch = { ...device, grantId: grant.id, events: [departure, arrival, drift] };
    const { items } = await ext.sync(a.operator, batch);
    expect(items.map((item) => item.reason)).toEqual(["SUPERVISOR_REVIEW_REQUIRED", "SUPERVISOR_REVIEW_REQUIRED", "CLOCK_MISMATCH"]);
    expect((await ext.sync(a.operator, batch)).items.every((item) => item.replayed)).toBe(true);
    const approve = { accept: true, reason: "VERIFIED_STATION_LOG" } as const;
    await expect(ext.review(a.owner, departure.id, approve)).rejects.toMatchObject({ code: "PRESENCE_REVIEW_SEQUENCE" });
    await ext.review(a.owner, arrival.id, approve);
    await ext.review(a.owner, departure.id, approve);
    expect((await ext.review(a.owner, departure.id, approve)).replayed).toBe(true);
    await ext.revoke(a.owner, device.deviceId);
    expect((await ext.sync(a.operator, { ...batch, events: [{ ...arrival, id: randomUUID() }] })).items[0]?.reason).toBe("DEVICE_REVOKED");
    vi.stubEnv("SMART_ATTENDANCE_OFFLINE", "false");
  });

  it("rotates staff credentials and binds consumption to one supervised scan", async () => {
    vi.stubEnv("SMART_ATTENDANCE_MOBILE", "true");
    const ext = new PresenceExtensionsService(service);
    await ext.features(a.owner, { offline: false, mobile: true, schedules: false, notifications: false });
    const stale = await ext.mobileCredential(a.owner);
    const current = await ext.mobileCredential(a.owner);
    await expect(ext.mobileLookup(a.operator, { stationId, credential: stale.credential })).rejects.toMatchObject({ code: "PRESENCE_CARD_INVALID" });
    const scan = input("OUT", current.credential);
    expect(await ext.mobileLookup(a.operator, scan)).toMatchObject({ holderKind: "STAFF" });
    const repeated = await Promise.all([service.scan(a.operator, scan, true), service.scan(a.operator, scan, true)]);
    expect(repeated.filter((row) => row.replayed)).toHaveLength(1);
    await expect(service.scan(a.operator, { ...scan, id: randomUUID() }, true)).rejects.toMatchObject({ code: "PRESENCE_CARD_INVALID" });
    vi.stubEnv("SMART_ATTENDANCE_MOBILE", "false");
  });

  it("attributes an overnight visit to its shift and checks report authorization", async () => {
    vi.stubEnv("SMART_ATTENDANCE_SCHEDULES", "true");
    const ext = new PresenceExtensionsService(service);
    const reports = new PresenceReportService();
    await ext.features(a.owner, { offline: false, mobile: false, schedules: true, notifications: false });
    await reports.schedule(a.owner, { id: randomUUID(), staffId: a.owner.userId, roleId: null, priority: 0,
      weekdays: [1, 2, 3, 4, 5, 6, 7], startMinute: 1320, durationMinutes: 480, graceMinutes: 10,
      departureGraceMinutes: 5, enabled: true });
    const past = new Date(+new Date(schoolDay()) - 2 * 86_400_000);
    const next = new Date(+past + 86_400_000);
    await reports.calendar(a.owner, { day: lagosToday(past), working: true, reason: "SUPERVISOR_REGISTER" });
    try {
      vi.setSystemTime(new Date(+past + 21 * 3600_000));
      const first = await service.scan(a.operator, input("IN", staff.credential));
      expect(first.event.schoolDay).toBe(lagosToday(past));
      vi.setSystemTime(new Date(+next + 4 * 3600_000));
      const last = await service.scan(a.otherOperator, input("OUT", staff.credential, exitId));
      expect(last.event).toMatchObject({ schoolDay: first.event.schoolDay, outcome: "RECORDED" });
      const request = { from: first.event.schoolDay, to: first.event.schoolDay, offset: 0, limit: 50, kind: "STAFF" } as const;
      expect((await reports.report(a.owner, request, true)).data).toMatchObject([{ completedMinutes: 420, earlyDepartureMinutes: 55 }]);
      await expect(reports.report(a.operator, request, true)).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally { vi.useRealTimers(); vi.stubEnv("SMART_ATTENDANCE_SCHEDULES", "false"); }
  });

  it("fences disabled, corrected and delayed guardian notices without contacting any provider", async () => {
    const ext = new PresenceExtensionsService(service);
    const visit = await service.scan(a.operator, input("IN"));
    const current = () => withTenant(a.schoolId, (db) => gateNoticeCurrent(db, a.schoolId, visit.event.id));
    expect(await current()).toBe(false);
    vi.stubEnv("SMART_ATTENDANCE_NOTIFICATIONS", "true");
    await ext.features(a.owner, { offline: false, mobile: false, schedules: false, notifications: true });
    try {
      expect(await current()).toBe(true);
      expect(await withTenant(a.schoolId, (db) => gateNoticeCurrent(db, a.schoolId, visit.event.id, randomUUID()))).toBe(false);
      vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
      expect(await current()).toBe(false);
      vi.useRealTimers();
      await service.correct(a.owner, visit.event.id, { id: randomUUID(), action: "VOID", reason: "DUPLICATE" });
      expect(await current()).toBe(false);
    } finally { vi.useRealTimers(); vi.stubEnv("SMART_ATTENDANCE_NOTIFICATIONS", "false"); }
  });

  it("scopes read identities, dashboard, operator selection and receipt of a CSV to authorized staff", async () => {
    const reads = new PresenceReadService();
    const day = schoolDay();
    const { arm, level } = await withTenant(a.schoolId, async (db) => {
      const level = await db.classLevel.findFirstOrThrow({ where: { schoolId: a.schoolId } });
      const arm = await db.classArm.create({ data: { schoolId: a.schoolId, classLevelId: level.id, name: "Fixture class", code: "presence-fixture" } });
      const term = await db.term.create({ data: { schoolId: a.schoolId, academicYearId: a.year.id, sequence: 1,
        name: "Fixture term", startDate: new Date(day), endDate: new Date(day) } });
      await db.enrollment.create({ data: { schoolId: a.schoolId, studentId: a.student.id, academicYearId: a.year.id,
        classArmId: arm.id, termId: term.id } });
      return { arm, level };
    });
    const params = { day, limit: 50, offset: 0 };
    const dayRows = await service.days(a.owner, params, true);
    expect(dayRows.data).toEqual(expect.arrayContaining([expect.objectContaining({
      holderId: a.student.id, person: { displayName: "Fictional Student",
        classArm: { id: arm.id, name: arm.name }, classLevel: { id: level.id, name: level.name }, staffRoles: [] },
    })]));
    expect(dayRows.data).toEqual(expect.arrayContaining([expect.objectContaining({
      holderId: a.owner.userId, person: expect.objectContaining({ staffRoles: expect.arrayContaining([
        expect.objectContaining({ name: "Owner" }),
      ]) }),
    })]));
    expect((await service.days(a.owner, params)).data[0]).not.toHaveProperty("person");
    expect((await service.events(a.owner, params, false, true)).data).toEqual(expect.arrayContaining([
      expect.objectContaining({ actorDisplayName: "Fictional Operator" }),
    ]));
    expect((await service.days(b.owner, params, true)).data).toEqual([]);
    expect((await reads.dashboard(b.owner, day)).groups.every((group) => group.checkedIn === 0)).toBe(true);
    expect((await reads.dashboard(a.owner, day)).groups.find((group) => group.kind === "STUDENT")?.checkedIn).toBe(1);
    expect((await reads.operators(a.owner, { search: "Fictional Operator", offset: 0 })).data)
      .toEqual([{ id: a.operator.userId, displayName: "Fictional Operator" }]);
    const ext = new PresenceExtensionsService(service);
    expect(await ext.reviews(a.owner, 0, true)).toEqual(expect.arrayContaining([
      expect.objectContaining({ operatorDisplayName: "Fictional Operator" }),
    ]));
    for (const blocked of [
      () => service.days(a.operator, params, true),
      () => reads.dashboard(a.operator, day),
      () => reads.operators(a.operator, { search: "", offset: 0 }),
      () => reads.eventsCsv(a.operator, { from: day, to: day }),
      () => ext.reviews(a.operator, 0, true),
    ]) await expect(blocked()).rejects.toMatchObject({ code: "FORBIDDEN" });

    const token = randomUUID() + randomUUID();
    await withTenant(a.schoolId, (db) => db.session.update({
      where: { id: a.owner.sessionId }, data: { tokenHash: createHash("sha256").update(token).digest("hex") },
    }));
    const response = await request(app.getHttpServer()).post("/api/v1/smart-attendance/read/exports/days.csv")
      .set("Authorization", `Bearer ${token}`).send({ from: day, to: day, classArmId: arm.id }).expect(200);
    expect(response.headers["content-type"]).toMatch(/text\/csv/);
    expect(response.headers["content-disposition"]).toContain("attachment");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.text).toContain('"Fictional Student"');
    expect(response.text).toContain('"Fixture class"');
    expect(response.text).not.toContain('"Fictional Owner"');
    expect(response.text).not.toContain(card.credential);
    const exported = await withTenant(a.schoolId, (db) => db.auditLog.count({
      where: { schoolId: a.schoolId, action: "presence.days.csv_exported", userId: a.owner.userId },
    }));
    expect(exported).toBe(1);
  });

  it("discovers access server-side and scopes classroom confirmation to the form teacher", async () => {
    const c = await fixture();
    const day = schoolDay();
    await service.configure(c.owner, { ...settings, expectedVersion: 0 });
    const gateId = randomUUID();
    await service.saveStation(c.owner, { id: gateId, name: "Phase 1 gate", operatorId: c.operator.userId, direction: "BOTH", enabled: true });

    const teacherRole = await basePrisma.role.findFirstOrThrow({
      where: { schoolId: null, key: "teacher", isSystem: true }, select: { id: true },
    });
    const people = await withTenant(c.schoolId, async (db) => {
      const make = async (label: string) => {
        const user = await db.user.create({ data: {
          schoolId: c.schoolId, email: `${label}-${randomUUID().slice(0, 8)}@example.test`,
          firstName: "Fictional", lastName: label,
        } });
        await db.userRole.create({ data: { userId: user.id, roleId: teacherRole.id } });
        return user;
      };
      const formTeacher = await make("FormTeacher");
      const otherTeacher = await make("OtherTeacher");
      const subjectTeacher = await make("SubjectTeacher");
      const reader = await db.user.create({ data: {
        schoolId: c.schoolId, email: `reader-${randomUUID().slice(0, 8)}@example.test`,
        firstName: "Fictional", lastName: "Reader",
      } });
      const readerRole = await db.role.create({ data: {
        schoolId: c.schoolId, key: "presence-reader", name: "Presence reader", permissions: ["presence.read"],
      } });
      await db.userRole.create({ data: { userId: reader.id, roleId: readerRole.id } });

      const level = await db.classLevel.findFirstOrThrow({ where: { schoolId: c.schoolId } });
      const arm = await db.classArm.create({ data: {
        schoolId: c.schoolId, classLevelId: level.id, name: "Phase 1 class", code: "phase1-class",
        classTeacherId: formTeacher.id,
      } });
      const otherArm = await db.classArm.create({ data: {
        schoolId: c.schoolId, classLevelId: level.id, name: "Other class", code: "phase1-other",
        classTeacherId: otherTeacher.id,
      } });
      const term = await db.term.create({ data: {
        schoolId: c.schoolId, academicYearId: c.year.id, sequence: 1, name: "Phase 1 term",
        startDate: new Date(day), endDate: new Date(day),
      } });
      await db.enrollment.create({ data: {
        schoolId: c.schoolId, studentId: c.student.id, academicYearId: c.year.id,
        classArmId: arm.id, termId: term.id,
      } });
      const subject = await db.subject.create({ data: { schoolId: c.schoolId, name: "Phase 1 subject", code: "phase1-subject" } });
      await db.teacherAssignment.create({ data: {
        schoolId: c.schoolId, teacherId: subjectTeacher.id, classArmId: arm.id,
        subjectId: subject.id, academicYearId: c.year.id,
      } });
      return { formTeacher, otherTeacher, subjectTeacher, reader, arm, otherArm, term };
    });
    const formCtx = await session(c.schoolId, people.formTeacher.id);
    const otherCtx = await session(c.schoolId, people.otherTeacher.id);
    const subjectCtx = await session(c.schoolId, people.subjectTeacher.id);
    const readerCtx = await session(c.schoolId, people.reader.id);

    // Discovery: each capability comes from its own grant, never a role name.
    const ownerAccess = await service.access(c.owner);
    expect(ownerAccess).toMatchObject({ administer: true, overview: true, review: true, export: true, enabled: true, platformEnabled: true });
    expect(ownerAccess.gateStations).toEqual([]); // owner without a station assignment cannot scan
    expect(ownerAccess.classroomArms.map((arm) => arm.id)).toEqual(expect.arrayContaining([people.arm.id, people.otherArm.id]));

    const operatorAccess = await service.access(c.operator);
    expect(operatorAccess).toMatchObject({ administer: false, overview: false, review: false, export: false });
    expect(operatorAccess.gateStations.map((station) => station.id)).toEqual([gateId]);
    expect(operatorAccess.classroomArms).toEqual([]);

    const formAccess = await service.access(formCtx);
    expect(formAccess).toMatchObject({ administer: false, overview: false });
    expect(formAccess.gateStations).toEqual([]); // teacher alone earns no gate access
    expect(formAccess.classroomArms).toEqual([
      { id: people.arm.id, name: "Phase 1 class", classLevelName: expect.any(String) },
    ]);

    const readerAccess = await service.access(readerCtx);
    expect(readerAccess).toMatchObject({ administer: false, overview: true, review: false });
    expect(readerAccess.classroomArms).toEqual([]);
    expect(readerAccess.gateStations).toEqual([]);

    // Gate scanning still requires the station assignment itself.
    const pupilCard = await issued(c);
    for (const ctx of [formCtx, c.owner]) {
      await expect(service.scan(ctx, {
        id: randomUUID(), stationId: gateId, credential: pupilCard.credential,
        direction: "IN", identityConfirmed: true,
      })).rejects.toMatchObject({ code: "PRESENCE_STATION_UNAVAILABLE" });
    }

    // Classroom: assigned form teacher and owner in; everyone else out.
    const before = await service.classroom(formCtx, people.arm.id, day);
    expect(before.classArm.id).toBe(people.arm.id);
    expect(before.students).toEqual([expect.objectContaining({
      studentId: c.student.id, classroomStatus: null, confirmedByName: null, gateArrivedAt: null,
    })]);
    await expect(service.classroom(otherCtx, people.arm.id, day)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.classroom(subjectCtx, people.arm.id, day)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.classroom(readerCtx, people.arm.id, day)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.classroom(c.operator, people.arm.id, day)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.classroom(formCtx, people.otherArm.id, day)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await service.classroom(c.owner, people.arm.id, day)).students).toHaveLength(1);

    // The two records stay separate: a gate arrival does not confirm the
    // classroom, and a register mark does not invent a gate arrival.
    const arrivedAt = new Date();
    await withTenant(c.schoolId, (db) => db.presenceDay.create({ data: {
      schoolId: c.schoolId, holderKind: "STUDENT", holderId: c.student.id,
      schoolDay: new Date(day), policyVersion: 1, arrivalCutoff: 480, firstIn: arrivedAt,
    } }));
    const gateOnly = await service.classroom(formCtx, people.arm.id, day);
    expect(gateOnly.students[0]).toMatchObject({ classroomStatus: null, gateArrivedAt: arrivedAt.toISOString() });

    await withTenant(c.schoolId, (db) => db.attendanceRecord.create({ data: {
      schoolId: c.schoolId, studentId: c.student.id, classArmId: people.arm.id, termId: people.term.id,
      date: new Date(day), status: "PRESENT", markedBy: people.formTeacher.id,
    } }));
    const confirmed = await service.classroom(formCtx, people.arm.id, day);
    expect(confirmed.students[0]).toMatchObject({
      classroomStatus: "PRESENT", confirmedByName: "Fictional FormTeacher",
      gateArrivedAt: arrivedAt.toISOString(),
    });
    expect(confirmed.students[0]?.confirmedAt).not.toBeNull();
  });

  it("samples 100 accepted scans at ten per second across two concurrent stations", async () => {
    const perf = await fixture();
    const stations = [
      { id: randomUUID(), name: "Fixture station 1", operatorId: perf.operator.userId, direction: "IN", enabled: true },
      { id: randomUUID(), name: "Fixture station 2", operatorId: perf.otherOperator.userId, direction: "IN", enabled: true },
    ] as const;
    await service.configure(perf.owner, { ...settings, expectedVersion: 0 });
    for (const station of stations) await service.saveStation(perf.owner, station);
    const cards = await withTenant(perf.schoolId, async (db) => {
      const students = Array.from({ length: 400 }, (_, i) => ({
        id: randomUUID(), schoolId: perf.schoolId, admissionNumber: `PERF-${i}`, firstName: "Fictional", lastName: "Pupil",
        dateOfBirth: new Date("2014-01-01"), gender: "FEMALE" as const,
      }));
      await db.student.createMany({ data: students });
      const records = students.map((student, i) => ({
        id: randomUUID(), schoolId: perf.schoolId, studentId: student.id, academicYearId: perf.year.id,
        issuedBy: perf.owner.userId, cardNumber: `PERF-${i}`, holderKind: "STUDENT" as const,
      }));
      await db.idCard.createMany({ data: records });
      return records.slice(0, 100).map((record) => idCardToken(perf.slug, record.id));
    });
    const started = performance.now();
    const results = await Promise.all(cards.map(async (credential, index) => {
      await new Promise((resolve) => setTimeout(resolve, Math.floor(index / 2) * 200));
      const before = performance.now();
      const i = index % 2;
      const visit = await service.scan(i ? perf.otherOperator : perf.operator, input("IN", credential, stations[i]!.id));
      return { ms: performance.now() - before, outcome: visit.event.outcome };
    }));
    const times = results.map(({ ms }) => ms).sort((a, b) => a - b);
    expect(results.every(({ outcome }) => outcome === "RECORDED")).toBe(true);
    const elapsed = performance.now() - started;
    const reads = new PresenceReadService();
    const date = schoolDay();
    const files = await Promise.all([reads.eventsCsv(perf.owner, { from: date, to: date }),
      reads.daysCsv(perf.owner, { from: date, to: date })]);
    for (const file of files) expect(file.toString("utf8").trimEnd().split("\r\n")).toHaveLength(101);
    console.info(JSON.stringify({ presenceBenchmark: { samples: times.length, offeredPerSecond: 10, stations: 2,
      fictionalRoster: 400, durationMs: Math.round(elapsed),
      p50Ms: Math.round(times[49]!), p95Ms: Math.round(times[94]!), maxMs: Math.round(times[99]!) } }));
  }, 30_000);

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
