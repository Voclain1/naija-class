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
import { ClassroomConfirmationService } from "./classroom-confirmation.service.js";
import { AttendanceService } from "../attendance/attendance.service.js";
import { resolveTermForDate } from "../attendance/shared/attendance-shared.util.js";

@Global()
@Module({
  providers: [{ provide: REDIS_AUTH_CLIENT, useValue: {
    get: async () => null, set: async () => "OK", del: async () => 1,
  } }],
  exports: [REDIS_AUTH_CLIENT],
})
class FictionalSessionCacheModule {}

const service = new SmartAttendanceService();
const classroom = new ClassroomConfirmationService();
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


// Phase 2 classroom fixture: one arm with a form teacher, a subject teacher,
// an unassigned form teacher, a presence.read reader and a gate operator,
// plus enrolled students with issued cards on request.
async function classroomFixture() {
  const c = await fixture();
  const day = schoolDay();
  await service.configure(c.owner, { ...settings, expectedVersion: 0 });
  const gateId = randomUUID();
  await service.saveStation(c.owner, {
    id: gateId, name: "Phase 2 gate", operatorId: c.operator.userId, direction: "BOTH", enabled: true,
  });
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
      schoolId: c.schoolId, classLevelId: level.id, name: "Phase 2 class", code: "phase2-class",
      classTeacherId: formTeacher.id,
    } });
    const otherArm = await db.classArm.create({ data: {
      schoolId: c.schoolId, classLevelId: level.id, name: "Phase 2 other", code: "phase2-other",
      classTeacherId: otherTeacher.id,
    } });
    const term = await db.term.create({ data: {
      schoolId: c.schoolId, academicYearId: c.year.id, sequence: 1, name: "Phase 2 term",
      startDate: new Date(day), endDate: new Date(day),
    } });
    const subject = await db.subject.create({ data: {
      schoolId: c.schoolId, name: "Phase 2 subject", code: "phase2-subject",
    } });
    await db.teacherAssignment.create({ data: {
      schoolId: c.schoolId, teacherId: subjectTeacher.id, classArmId: arm.id,
      subjectId: subject.id, academicYearId: c.year.id,
    } });
    return { formTeacher, otherTeacher, subjectTeacher, reader, arm, otherArm, term };
  });
  const pupil = async (label: string, armId: string = people.arm.id, status = "ACTIVE") => {
    const student = await withTenant(c.schoolId, async (db) => {
      const row = await db.student.create({ data: {
        schoolId: c.schoolId, admissionNumber: `${label}-${randomUUID().slice(0, 6)}`,
        firstName: "Fictional", lastName: label, dateOfBirth: new Date("2014-01-01"),
        gender: "FEMALE", status: status as never,
      } });
      await db.enrollment.create({ data: {
        schoolId: c.schoolId, studentId: row.id, academicYearId: c.year.id,
        classArmId: armId, termId: people.term.id,
      } });
      return row;
    });
    const card = await withTenant(c.schoolId, (db) => db.idCard.create({ data: {
      schoolId: c.schoolId, academicYearId: c.year.id, cardNumber: randomUUID(),
      holderKind: "STUDENT", studentId: student.id, issuedBy: c.owner.userId,
    } }));
    return { student, card, credential: idCardToken(c.slug, card.id) };
  };
  return {
    ...c, day, gateId, people, pupil,
    formCtx: await session(c.schoolId, people.formTeacher.id),
    otherCtx: await session(c.schoolId, people.otherTeacher.id),
    subjectCtx: await session(c.schoolId, people.subjectTeacher.id),
    readerCtx: await session(c.schoolId, people.reader.id),
  };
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

  it("confirms classroom attendance by student QR with source, ledger and idempotent replay", async () => {
    const c = await classroomFixture();
    const ada = await c.pupil("Ada");
    const scanId = randomUUID();

    const first = await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: scanId, credential: ada.credential,
    });
    expect(first).toMatchObject({
      outcome: "CONFIRMED", reason: null, replayed: false, source: "STUDENT_QR",
      classroomStatus: "PRESENT", confirmationSource: "STUDENT_QR",
      student: { studentId: ada.student.id },
    });
    expect(first.confirmedAt).not.toBeNull();

    // Register mark carries the source; the gate record stays untouched.
    const view = await service.classroom(c.formCtx, c.people.arm.id, c.day);
    expect(view.students.find((s) => s.studentId === ada.student.id)).toMatchObject({
      classroomStatus: "PRESENT", confirmationSource: "STUDENT_QR", gateArrivedAt: null,
    });
    expect(view).toMatchObject({ enabled: true, platformEnabled: true });

    // Exact retry replays the stored outcome; a fresh scan of the same card
    // is ALREADY_CONFIRMED and changes neither mark nor source.
    const replay = await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: scanId, credential: ada.credential,
    });
    expect(replay).toMatchObject({ outcome: "CONFIRMED", replayed: true });
    const again = await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: randomUUID(), credential: ada.credential,
    });
    expect(again).toMatchObject({
      outcome: "ALREADY_CONFIRMED", replayed: false, confirmationSource: "STUDENT_QR",
    });

    // The same request id with a different card is an idempotency conflict.
    const bola = await c.pupil("Bola");
    await expect(classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: scanId, credential: bola.credential,
    })).rejects.toMatchObject({ code: "CLASSROOM_IDEMPOTENCY_CONFLICT" });

    // Concurrent scans of one card: exactly one CONFIRMED, the rest
    // ALREADY_CONFIRMED, one register row.
    const chidi = await c.pupil("Chidi");
    const raced = await Promise.all([0, 1, 2].map(() => classroom.confirmQr(
      c.formCtx, c.people.arm.id, { id: randomUUID(), credential: chidi.credential },
    )));
    expect(raced.filter((r) => r.outcome === "CONFIRMED")).toHaveLength(1);
    expect(raced.filter((r) => r.outcome === "ALREADY_CONFIRMED")).toHaveLength(2);

    // Concurrent exact retries of one request id: one write, one replay.
    const dara = await c.pupil("Dara");
    const retryId = randomUUID();
    const retries = await Promise.all([0, 1].map(() => classroom.confirmQr(
      c.formCtx, c.people.arm.id, { id: retryId, credential: dara.credential },
    )));
    expect(retries.map((r) => r.outcome)).toEqual(["CONFIRMED", "CONFIRMED"]);
    expect(retries.filter((r) => r.replayed)).toHaveLength(1);

    const ledger = await withTenant(c.schoolId, (db) => db.classroomConfirmationEvent.findMany({
      where: { schoolId: c.schoolId }, orderBy: { ordinal: "asc" },
    }));
    expect(ledger.map((e) => e.outcome)).toEqual([
      "CONFIRMED", "ALREADY_CONFIRMED",
      "CONFIRMED", "ALREADY_CONFIRMED", "ALREADY_CONFIRMED",
      "CONFIRMED",
    ]);
    expect(ledger.every((e) => e.source === "STUDENT_QR" && e.actorId === c.people.formTeacher.id)).toBe(true);
    const marks = await withTenant(c.schoolId, (db) => db.attendanceRecord.count({
      where: { schoolId: c.schoolId },
    }));
    expect(marks).toBe(3);

    // A scan is present-tense: another day is refused, never backdated.
    await expect(classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: randomUUID(), credential: bola.credential, day: "2020-01-01",
    })).rejects.toMatchObject({ code: "CLASSROOM_SCAN_DAY" });
  });

  it("names card failures distinctly: revoked, replaced, expired, staff, inactive, wrong class and school", async () => {
    const c = await classroomFixture();
    const scan = (credential: string) => classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: randomUUID(), credential,
    });

    const revoked = await c.pupil("Revoked");
    await withTenant(c.schoolId, (db) => db.idCard.update({
      where: { id: revoked.card.id }, data: { status: "CANCELLED", endedAt: new Date() },
    }));
    expect(await scan(revoked.credential)).toMatchObject({ outcome: "REJECTED", reason: "CARD_REVOKED" });

    const replaced = await c.pupil("Replaced");
    await withTenant(c.schoolId, (db) => db.idCard.update({
      where: { id: replaced.card.id }, data: { status: "REPLACED", endedAt: new Date() },
    }));
    expect(await scan(replaced.credential)).toMatchObject({ outcome: "REJECTED", reason: "CARD_REPLACED" });

    // A card from a finished academic session is expired for today's scan.
    const expired = await c.pupil("Expired");
    await withTenant(c.schoolId, async (db) => {
      const oldYear = await db.academicYear.create({ data: {
        schoolId: c.schoolId, label: "Finished session",
        startDate: new Date("2019-09-01"), endDate: new Date("2020-07-31"),
      } });
      await db.idCard.update({
        where: { id: expired.card.id }, data: { academicYearId: oldYear.id },
      });
    });
    expect(await scan(expired.credential)).toMatchObject({ outcome: "REJECTED", reason: "CARD_EXPIRED" });

    const staffCard = await issued(c, true);
    expect(await scan(staffCard.credential)).toMatchObject({ outcome: "REJECTED", reason: "CARD_NOT_STUDENT" });

    const withdrawn = await c.pupil("Withdrawn", c.people.arm.id, "WITHDRAWN");
    expect(await scan(withdrawn.credential)).toMatchObject({ outcome: "REJECTED", reason: "STUDENT_INACTIVE" });

    const elsewhere = await c.pupil("Elsewhere", c.people.otherArm.id);
    const wrongClass = await scan(elsewhere.credential);
    expect(wrongClass).toMatchObject({
      outcome: "REJECTED", reason: "WRONG_CLASS", student: { studentId: elsewhere.student.id },
    });

    // Forged and malformed credentials, and another school's genuine card.
    const genuine = await c.pupil("Genuine");
    const forged = genuine.credential.slice(0, -2) + (genuine.credential.endsWith("AA") ? "BB" : "AA");
    await expect(scan(forged)).rejects.toMatchObject({ code: "CLASSROOM_CARD_INVALID" });
    await expect(scan("not-a-card")).rejects.toMatchObject({ code: "CLASSROOM_CARD_INVALID" });
    const foreign = await fixture();
    const foreignCard = await issued(foreign);
    await expect(scan(foreignCard.credential)).rejects.toMatchObject({ code: "CLASSROOM_CARD_WRONG_SCHOOL" });

    // No register marks were made by any rejection; the ledger kept the
    // known-student attempts and nothing for the untrusted credentials.
    const marks = await withTenant(c.schoolId, (db) => db.attendanceRecord.count({
      where: { schoolId: c.schoolId },
    }));
    expect(marks).toBe(0);
    const ledger = await withTenant(c.schoolId, (db) => db.classroomConfirmationEvent.findMany({
      where: { schoolId: c.schoolId }, orderBy: { ordinal: "asc" },
      select: { outcome: true, reason: true },
    }));
    expect(ledger).toEqual([
      { outcome: "REJECTED", reason: "CARD_REVOKED" },
      { outcome: "REJECTED", reason: "CARD_REPLACED" },
      { outcome: "REJECTED", reason: "CARD_EXPIRED" },
      { outcome: "REJECTED", reason: "CARD_NOT_STUDENT" },
      { outcome: "REJECTED", reason: "STUDENT_INACTIVE" },
      { outcome: "REJECTED", reason: "WRONG_CLASS" },
    ]);
  });

  it("scopes confirmation to the form teacher and owner/admin, never presence.read or the gate", async () => {
    const c = await classroomFixture();
    const ada = await c.pupil("Ada");
    const attempt = (ctx: typeof c.formCtx) => classroom.confirmQr(ctx, c.people.arm.id, {
      id: randomUUID(), credential: ada.credential,
    });
    await expect(attempt(c.otherCtx)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(attempt(c.subjectCtx)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(attempt(c.readerCtx)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(attempt(c.operator)).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Another tenant's owner cannot reach this arm at all.
    const foreign = await fixture();
    await expect(classroom.confirmQr(foreign.owner, c.people.arm.id, {
      id: randomUUID(), credential: ada.credential,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Owner/admin may confirm; the ledger is invisible from the other tenant.
    expect(await attempt(c.owner)).toMatchObject({ outcome: "CONFIRMED" });
    const foreignLedger = await withTenant(foreign.schoolId, (db) =>
      db.classroomConfirmationEvent.count({ where: { schoolId: c.schoolId } }));
    expect(foreignLedger).toBe(0);

    // With the school switch off, confirmation writes stop; the traditional
    // register is a separate, universal surface.
    const bola = await c.pupil("Bola");
    await service.configure(c.owner, { ...settings, enabled: false, expectedVersion: 1 });
    await expect(classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: randomUUID(), credential: bola.credential,
    })).rejects.toMatchObject({ code: "PRESENCE_DISABLED" });
    await expect(classroom.confirmQuickRoster(c.formCtx, c.people.arm.id, {
      id: randomUUID(), studentIds: [bola.student.id],
    })).rejects.toMatchObject({ code: "PRESENCE_DISABLED" });
  });

  it("never overwrites a manual mark: present is already-confirmed, absent conflicts, correction restamps", async () => {
    const c = await classroomFixture();
    const attendance = new AttendanceService({
      queuePaidAbsence: async () => undefined,
      attendanceAbsent: async () => undefined,
    } as never);
    const reqCtx = { ipAddress: null, userAgent: null };
    const present = await c.pupil("Present");
    const absent = await c.pupil("Absent");
    const late = await c.pupil("Late");
    await attendance.markBulk(c.formCtx, {
      classArmId: c.people.arm.id, date: c.day,
      records: [
        { studentId: present.student.id, status: "PRESENT" },
        { studentId: absent.student.id, status: "ABSENT" },
        { studentId: late.student.id, status: "LATE" },
      ],
    }, reqCtx);

    const scan = (credential: string) => classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: randomUUID(), credential,
    });
    expect(await scan(present.credential)).toMatchObject({
      outcome: "ALREADY_CONFIRMED", classroomStatus: "PRESENT", confirmationSource: "MANUAL_REGISTER",
    });
    expect(await scan(late.credential)).toMatchObject({
      outcome: "ALREADY_CONFIRMED", classroomStatus: "LATE", confirmationSource: "MANUAL_REGISTER",
    });
    expect(await scan(absent.credential)).toMatchObject({
      outcome: "CONFLICT", classroomStatus: "ABSENT", confirmationSource: "MANUAL_REGISTER",
    });

    // The manual ABSENT still stands until the teacher corrects the
    // register; the correction restamps the source and the ledger keeps
    // the conflict attempt.
    const register = await attendance.getRegister(c.formCtx, {
      classArmId: c.people.arm.id, date: c.day,
    });
    expect(register.records.find((r) => r.studentId === absent.student.id)).toMatchObject({
      status: "ABSENT", source: "MANUAL_REGISTER",
    });
    await attendance.markBulk(c.formCtx, {
      classArmId: c.people.arm.id, date: c.day,
      records: [{ studentId: absent.student.id, status: "PRESENT" }],
    }, reqCtx);
    expect(await scan(absent.credential)).toMatchObject({
      outcome: "ALREADY_CONFIRMED", classroomStatus: "PRESENT", confirmationSource: "MANUAL_REGISTER",
    });
    const ledger = await withTenant(c.schoolId, (db) => db.classroomConfirmationEvent.findMany({
      where: { schoolId: c.schoolId, studentId: absent.student.id },
      orderBy: { ordinal: "asc" }, select: { outcome: true },
    }));
    expect(ledger.map((e) => e.outcome)).toEqual(["CONFLICT", "ALREADY_CONFIRMED"]);
  });

  it("confirms a reviewed quick-roster batch with per-student outcomes and replay", async () => {
    const c = await classroomFixture();
    const ada = await c.pupil("Ada");
    const bola = await c.pupil("Bola");
    const absent = await c.pupil("Absent");
    const withdrawn = await c.pupil("Withdrawn", c.people.arm.id, "WITHDRAWN");
    const elsewhere = await c.pupil("Elsewhere", c.people.otherArm.id);
    await withTenant(c.schoolId, (db) => db.attendanceRecord.createMany({
      data: [
        { schoolId: c.schoolId, studentId: bola.student.id, classArmId: c.people.arm.id,
          termId: c.people.term.id, date: new Date(c.day), status: "PRESENT",
          markedBy: c.people.formTeacher.id },
        { schoolId: c.schoolId, studentId: absent.student.id, classArmId: c.people.arm.id,
          termId: c.people.term.id, date: new Date(c.day), status: "ABSENT",
          markedBy: c.people.formTeacher.id },
      ],
    }));

    const batchId = randomUUID();
    const studentIds = [
      ada.student.id, bola.student.id, absent.student.id,
      withdrawn.student.id, elsewhere.student.id, randomUUID(),
    ];
    const batch = await classroom.confirmQuickRoster(c.formCtx, c.people.arm.id, {
      id: batchId, studentIds,
    });
    expect(batch.replayed).toBe(false);
    expect(batch.counts).toEqual({ CONFIRMED: 1, ALREADY_CONFIRMED: 1, CONFLICT: 1, REJECTED: 3 });
    expect(batch.results.map((r) => [r.outcome, r.reason])).toEqual([
      ["CONFIRMED", null],
      ["ALREADY_CONFIRMED", null],
      ["CONFLICT", null],
      ["REJECTED", "STUDENT_INACTIVE"],
      ["REJECTED", "NOT_ON_ROSTER"],
      ["REJECTED", "NOT_ON_ROSTER"],
    ]);
    expect(batch.results[0]).toMatchObject({ source: "QUICK_ROSTER", confirmationSource: "QUICK_ROSTER" });
    expect(batch.results[1]).toMatchObject({ confirmationSource: "MANUAL_REGISTER" });

    // Opening the roster confirms nobody: only the batch above wrote marks.
    const marks = await withTenant(c.schoolId, (db) => db.attendanceRecord.findMany({
      where: { schoolId: c.schoolId }, select: { studentId: true, source: true },
    }));
    expect(marks).toHaveLength(3);

    // Exact batch retry replays; the same batch id for other students is a
    // conflict; a subject teacher cannot run a batch at all.
    const replay = await classroom.confirmQuickRoster(c.formCtx, c.people.arm.id, {
      id: batchId, studentIds,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.counts).toEqual(batch.counts);
    await expect(classroom.confirmQuickRoster(c.formCtx, c.people.arm.id, {
      id: batchId, studentIds: [ada.student.id],
    })).rejects.toMatchObject({ code: "CLASSROOM_IDEMPOTENCY_CONFLICT" });
    await expect(classroom.confirmQuickRoster(c.subjectCtx, c.people.arm.id, {
      id: randomUUID(), studentIds: [ada.student.id],
    })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Ledger: one event per student, batch-linked, source-attributed.
    const ledger = await withTenant(c.schoolId, (db) => db.classroomConfirmationEvent.findMany({
      where: { schoolId: c.schoolId, batchId }, orderBy: { ordinal: "asc" },
    }));
    expect(ledger).toHaveLength(6);
    expect(ledger.every((e) => e.source === "QUICK_ROSTER" && e.cardId === null)).toBe(true);
  });

  it("replays the original event after a register correction without rewriting it", async () => {
    const c = await classroomFixture();
    const attendance = new AttendanceService({
      queuePaidAbsence: async () => undefined,
      attendanceAbsent: async () => undefined,
    } as never);
    const reqCtx = { ipAddress: null, userAgent: null };
    const ada = await c.pupil("Ada");
    const bola = await c.pupil("Bola");
    const chidi = await c.pupil("Chidi");
    const adaScan = randomUUID();
    const bolaScan = randomUUID();
    const batchId = randomUUID();

    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: adaScan, credential: ada.credential,
    })).toMatchObject({ outcome: "CONFIRMED", replayed: false, classroomStatus: "PRESENT" });
    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: bolaScan, credential: bola.credential,
    })).toMatchObject({ outcome: "CONFIRMED", replayed: false, classroomStatus: "PRESENT" });
    const batch = await classroom.confirmQuickRoster(c.formCtx, c.people.arm.id, {
      id: batchId, studentIds: [chidi.student.id],
    });
    expect(batch.results[0]).toMatchObject({ outcome: "CONFIRMED", classroomStatus: "PRESENT" });

    const ledgerBefore = await withTenant(c.schoolId, (db) => db.classroomConfirmationEvent.findMany({
      where: { schoolId: c.schoolId }, orderBy: { ordinal: "asc" },
    }));
    expect(ledgerBefore).toHaveLength(3);
    expect(ledgerBefore.every((e) => e.outcome === "CONFIRMED"
      && e.actorId === c.people.formTeacher.id && e.registerStatus === "PRESENT")).toBe(true);

    // Exact retry before any correction: normal replay, nothing rewritten.
    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: adaScan, credential: ada.credential,
    })).toMatchObject({
      outcome: "CONFIRMED", replayed: true,
      classroomStatus: "PRESENT", confirmationSource: "STUDENT_QR",
    });

    // The teacher then corrects the register: Ada absent, Bola excused,
    // Chidi absent. Corrections restamp the source; the ledger must not move.
    await attendance.markBulk(c.formCtx, {
      classArmId: c.people.arm.id, date: c.day,
      records: [
        { studentId: ada.student.id, status: "ABSENT" },
        { studentId: bola.student.id, status: "EXCUSED" },
        { studentId: chidi.student.id, status: "ABSENT" },
      ],
    }, reqCtx);

    // Exact retries return the stored outcome beside the CURRENT register
    // mark, so the client can report the correction instead of a fresh
    // confirmation.
    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: adaScan, credential: ada.credential,
    })).toMatchObject({
      outcome: "CONFIRMED", replayed: true,
      classroomStatus: "ABSENT", confirmationSource: "MANUAL_REGISTER",
    });
    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: bolaScan, credential: bola.credential,
    })).toMatchObject({
      outcome: "CONFIRMED", replayed: true,
      classroomStatus: "EXCUSED", confirmationSource: "MANUAL_REGISTER",
    });
    const rosterReplay = await classroom.confirmQuickRoster(c.formCtx, c.people.arm.id, {
      id: batchId, studentIds: [chidi.student.id],
    });
    expect(rosterReplay.replayed).toBe(true);
    expect(rosterReplay.counts).toEqual(batch.counts);
    expect(rosterReplay.results[0]).toMatchObject({
      outcome: "CONFIRMED", replayed: true, source: "QUICK_ROSTER",
      classroomStatus: "ABSENT", confirmationSource: "MANUAL_REGISTER",
    });

    // Original events are byte-for-byte the same rows: same ids, outcomes,
    // actors, timestamps and register-status snapshot; no new events.
    const ledgerAfter = await withTenant(c.schoolId, (db) => db.classroomConfirmationEvent.findMany({
      where: { schoolId: c.schoolId }, orderBy: { ordinal: "asc" },
    }));
    expect(ledgerAfter).toEqual(ledgerBefore);

    // And the corrected register marks stand.
    const marks = await withTenant(c.schoolId, (db) => db.attendanceRecord.findMany({
      where: { schoolId: c.schoolId }, orderBy: { studentId: "asc" },
      select: { studentId: true, status: true, source: true },
    }));
    expect(marks).toHaveLength(3);
    expect(marks.find((m) => m.studentId === ada.student.id))
      .toMatchObject({ status: "ABSENT", source: "MANUAL_REGISTER" });
    expect(marks.find((m) => m.studentId === bola.student.id))
      .toMatchObject({ status: "EXCUSED", source: "MANUAL_REGISTER" });
    expect(marks.find((m) => m.studentId === chidi.student.id))
      .toMatchObject({ status: "ABSENT", source: "MANUAL_REGISTER" });
  });

  it("replays with null current register state after the mark is removed", async () => {
    const c = await classroomFixture();
    const attendance = new AttendanceService({
      queuePaidAbsence: async () => undefined,
      attendanceAbsent: async () => undefined,
    } as never);
    const reqCtx = { ipAddress: null, userAgent: null };
    const ada = await c.pupil("Ada");
    const bola = await c.pupil("Bola");
    const chidi = await c.pupil("Chidi");
    const adaScan = randomUUID();
    const bolaScan = randomUUID();
    const batchId = randomUUID();

    // Ada confirms by QR; Bola's manual ABSENT blocks her scan (CONFLICT);
    // Chidi confirms by quick roster.
    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: adaScan, credential: ada.credential,
    })).toMatchObject({ outcome: "CONFIRMED", replayed: false, classroomStatus: "PRESENT" });
    await attendance.markBulk(c.formCtx, {
      classArmId: c.people.arm.id, date: c.day,
      records: [{ studentId: bola.student.id, status: "ABSENT" }],
    }, reqCtx);
    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: bolaScan, credential: bola.credential,
    })).toMatchObject({ outcome: "CONFLICT", replayed: false, classroomStatus: "ABSENT" });
    const batch = await classroom.confirmQuickRoster(c.formCtx, c.people.arm.id, {
      id: batchId, studentIds: [chidi.student.id],
    });
    expect(batch.results[0]).toMatchObject({ outcome: "CONFIRMED", classroomStatus: "PRESENT" });

    const ledgerBefore = await withTenant(c.schoolId, (db) => db.classroomConfirmationEvent.findMany({
      where: { schoolId: c.schoolId }, orderBy: { ordinal: "asc" },
    }));
    expect(ledgerBefore).toHaveLength(3);
    // Historical snapshots stay on the events: PRESENT, ABSENT, PRESENT.
    expect(ledgerBefore.map((e) => [e.outcome, e.registerStatus])).toEqual([
      ["CONFIRMED", "PRESENT"], ["CONFLICT", "ABSENT"], ["CONFIRMED", "PRESENT"],
    ]);

    // Every register mark is removed. Replays must report the CURRENT
    // state as null — never the event's historical snapshot.
    await withTenant(c.schoolId, (db) => db.attendanceRecord.deleteMany({
      where: { schoolId: c.schoolId },
    }));
    const nullState = { classroomStatus: null, confirmationSource: null, confirmedAt: null };
    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: adaScan, credential: ada.credential,
    })).toMatchObject({ outcome: "CONFIRMED", replayed: true, ...nullState });
    expect(await classroom.confirmQr(c.formCtx, c.people.arm.id, {
      id: bolaScan, credential: bola.credential,
    })).toMatchObject({ outcome: "CONFLICT", replayed: true, ...nullState });
    const rosterReplay = await classroom.confirmQuickRoster(c.formCtx, c.people.arm.id, {
      id: batchId, studentIds: [chidi.student.id],
    });
    expect(rosterReplay.replayed).toBe(true);
    expect(rosterReplay.counts).toEqual(batch.counts);
    expect(rosterReplay.results[0]).toMatchObject({
      outcome: "CONFIRMED", replayed: true, source: "QUICK_ROSTER", ...nullState,
    });

    // Ledger rows are identical and no extra event was created; the
    // register is still empty — replay itself changed nothing.
    const ledgerAfter = await withTenant(c.schoolId, (db) => db.classroomConfirmationEvent.findMany({
      where: { schoolId: c.schoolId }, orderBy: { ordinal: "asc" },
    }));
    expect(ledgerAfter).toEqual(ledgerBefore);
    const marks = await withTenant(c.schoolId, (db) => db.attendanceRecord.findMany({
      where: { schoolId: c.schoolId },
    }));
    expect(marks).toHaveLength(0);
  });

  it("treats the Africa/Lagos day as today between 00:00 and 01:00 Lagos", async () => {
    // 23:30 UTC on 15 Dec is 00:30 Lagos on 16 Dec: the Lagos day is today,
    // the next Lagos day is still future.
    const now = new Date("2026-12-15T23:30:00.000Z");
    // Mock only the containing-term lookup resolveTermForDate makes for the
    // Lagos today; every other term query (the coded-error classifier's
    // containing/previous/next/current lookups for the future day) finds
    // nothing, so the future day classifies as FUTURE_DATE (#627 codes
    // replaced the generic VALIDATION_ERROR for date refusals).
    const db = {
      term: {
        findFirst: async (args: { where?: { startDate?: { lte?: Date } } }) =>
          args.where?.startDate?.lte?.toISOString().slice(0, 10) === "2026-12-16"
            ? { id: "term-1" }
            : null,
      },
    } as never;
    await expect(resolveTermForDate(db, new Date("2026-12-16T00:00:00.000Z"), now))
      .resolves.toEqual({ id: "term-1" });
    await expect(resolveTermForDate(db, new Date("2026-12-17T00:00:00.000Z"), now))
      .rejects.toMatchObject({ code: "FUTURE_DATE" });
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
