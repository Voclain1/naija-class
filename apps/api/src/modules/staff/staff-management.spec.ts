// Staff Management 2.0, Stage A — proven at the HTTP boundary through the real
// AuthGuard (with a real Redis session cache), the real PermissionsGuard, the
// real services and a real database. Role changes and suspensions are checked
// with credentials obtained BEFORE the change, which is the scenario the work
// exists for: no logout, no waiting out a cache.
import { Controller, Get, Global, Module, UseGuards, type INestApplication } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { createHash } from "node:crypto";
import Redis from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { AuthGuard } from "../../common/auth/auth.guard";
import { hashPassword } from "../../common/auth/password";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider";
import { createSession } from "../../common/auth/sessions";
import { EmailService } from "../../common/email/email.service";
import { HttpExceptionFilter } from "../../common/http-exception.filter";
import { TeacherProfilesController } from "../teacher-profiles/teacher-profiles.controller";
import { ClassArmsService } from "../class-arms/class-arms.service";
import { TeacherAssignmentsService } from "../teacher-assignments/teacher-assignments.service";
import { TeacherProfilesService } from "../teacher-profiles/teacher-profiles.service";
import { StaffAccessService } from "./staff-access.service";
import { StaffController } from "./staff.controller";
import { LoginLockoutService } from "../../common/auth/login-lockout";
import { StaffReauthLimiter } from "./staff-reauth-limiter";
import { StaffService } from "./staff.service";

const PASSWORD = "Correct-Horse-9";
const runId = Math.random().toString(36).slice(2, 8);
const sent: Array<{ to: string; subject: string; html: string }> = [];
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");

@Global()
@Module({ providers: [{ provide: REDIS_AUTH_CLIENT, useValue: redis }], exports: [REDIS_AUTH_CLIENT] })
class RealRedisModule {}

/** An endpoint guarded by AuthGuard ALONE: the surface where only the session cache stands between a revoked token and access. */
@Controller("probe")
@UseGuards(AuthGuard)
class ProbeController {
  @Get()
  ping() {
    return { ok: true };
  }
}

let failSends = false;

@Module({
  imports: [RealRedisModule],
  controllers: [StaffController, ProbeController, TeacherProfilesController],
  providers: [
    StaffService,
    StaffAccessService,
    TeacherProfilesService,
    StaffReauthLimiter,
    LoginLockoutService,
    AuthGuard,
    PermissionsGuard,
    { provide: EmailService, useValue: { send: async (m: { to: string; subject: string; html: string }) => { if (failSends) throw new Error("provider down"); sent.push(m); } } },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
class StaffTestModule {}

interface Person {
  id: string;
  token: string;
  email: string;
}
interface School {
  id: string;
  owner: Person;
  admin: Person;
  admin2: Person;
  teacher: Person;
  bursar: Person;
  teacher2: Person;
}

let app: INestApplication;
const schoolIds: string[] = [];
let A: School;
let B: School;

async function makePerson(schoolId: string, label: string, roleKeys: string[]): Promise<Person> {
  const email = `${label}-${runId}@example.test`;
  const roles = await basePrisma.role.findMany({ where: { schoolId: null, isSystem: true, key: { in: roleKeys } }, select: { id: true } });
  const passwordHash = await hashPassword(PASSWORD);
  const user = await withTenant(schoolId, (db) =>
    db.user.create({
      data: {
        schoolId,
        email,
        firstName: label,
        lastName: `Spec${runId}`,
        passwordHash,
        emailVerified: true,
        roles: { create: roles.map((r) => ({ roleId: r.id })) },
      },
      select: { id: true },
    }),
  );
  const { rawToken } = await createSession(schoolId, user.id, { ipAddress: "127.0.0.1", userAgent: "vitest" });
  return { id: user.id, token: rawToken, email };
}

async function makeSchool(tag: string): Promise<School> {
  const school = await basePrisma.school.create({
    data: { name: `Staff Spec ${tag} ${runId}`, slug: `staff-${tag}-${runId}`, status: "ACTIVE" },
    select: { id: true },
  });
  schoolIds.push(school.id);
  const id = school.id;
  return {
    id,
    owner: await makePerson(id, `owner${tag}`, ["owner"]),
    admin: await makePerson(id, `admin${tag}`, ["admin"]),
    admin2: await makePerson(id, `adminb${tag}`, ["admin"]),
    teacher: await makePerson(id, `teacher${tag}`, ["teacher"]),
    bursar: await makePerson(id, `bursar${tag}`, ["bursar"]),
    teacher2: await makePerson(id, `teachertwo${tag}`, ["teacher"]),
  };
}

type M = "get" | "post" | "patch";
function api(method: M, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) {
  let r = request(app.getHttpServer())[method](`/staff${path}`);
  if (token) r = r.set("Authorization", `Bearer ${token}`);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return body === undefined ? r : r.send(body as object);
}

/** A prisma-shaped client that always runs under one school's tenant GUC (FORCE RLS applies to the test too). */
function scopedTo(schoolId: () => string) {
  return new Proxy({} as Record<string, Record<string, (a?: unknown) => Promise<unknown>>>, {
    get: (_t, model: string) =>
      new Proxy({}, { get: (_m, method: string) => (args?: unknown) => withTenant(schoolId(), (db) => (db as never as Record<string, Record<string, (a?: unknown) => Promise<unknown>>>)[model][method](args)) }),
  }) as unknown as import("@school-kit/db").PrismaClient;
}
const scoped = scopedTo(() => A.id);
const scopedB = scopedTo(() => B.id);

const hash = (t: string) => createHash("sha256").update(t).digest("hex");
const auditRows = (schoolId: string, action: string, targetId: string) =>
  withTenant(schoolId, (db) => db.auditLog.findMany({ where: { action, entityId: targetId }, orderBy: { createdAt: "asc" } }));
const roleKeys = async (userId: string) =>
  (await scoped.userRole.findMany({ where: { userId }, select: { role: { select: { key: true } } } })).map((r) => r.role.key).sort();

/** preview → confirm for a role change, returning the confirm response. */
async function changeRoles(s: { token: string }, targetId: string, body: { addRoleKeys?: string[]; removeRoleKeys?: string[]; responsibilityDecision?: "RELEASE" }, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const prev = await api("post", `/${targetId}/roles/preview`, s.token, body);
  if (prev.status !== 200) return prev;
  return api("post", `/${targetId}/roles`, s.token, { ...body, previewToken: prev.body.previewToken, ...extra }, headers);
}

const probe = (token: string) => request(app.getHttpServer()).get("/probe").set("Authorization", `Bearer ${token}`);

beforeAll(async () => {
  process.env.STAFF_ADMIN_EMAIL_CHANGE = "on"; // the switch is off by default; its own describe turns it off
  const mod = await Test.createTestingModule({ imports: [StaffTestModule] }).compile();
  app = mod.createNestApplication();
  await app.init();
  A = await makeSchool("a");
  B = await makeSchool("b");
});

afterAll(async () => {
  for (const id of schoolIds) await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
  await app.close();
  redis.disconnect();
  await basePrisma.$disconnect();
});

// ---------------------------------------------------------------------------
describe("access to the staff tools", () => {
  it("needs a session", async () => {
    expect((await api("get", "", null)).status).toBe(401);
  });
  it("is closed to teachers and bursars, even for the directory", async () => {
    expect((await api("get", "", A.teacher.token)).status).toBe(403);
    expect((await api("get", "", A.bursar.token)).status).toBe(403);
    expect((await api("get", `/${A.teacher2.id}`, A.teacher.token)).status).toBe(403);
    expect((await api("post", `/${A.teacher2.id}/suspend/preview`, A.teacher.token, {})).status).toBe(403);
  });
  it("class-teacher status grants nothing", async () => {
    const level = await withTenant(A.id, (db) => db.classLevel.create({ data: { schoolId: A.id, name: "JSS 1", code: "jss1", stage: "JSS", orderIndex: 1 } }));
    await withTenant(A.id, (db) => db.classArm.create({ data: { schoolId: A.id, classLevelId: level.id, name: "JSS 1A", code: "jss1-a", classTeacherId: A.teacher2.id } }));
    expect((await api("get", "", A.teacher2.token)).status).toBe(403);
    expect((await api("post", `/${A.teacher.id}/roles/preview`, A.teacher2.token, { addRoleKeys: ["bursar"] })).status).toBe(403);
    await withTenant(A.id, (db) => db.classArm.deleteMany({ where: { classTeacherId: A.teacher2.id } }));
  });
});

describe("directory and detail", () => {
  it("lists this school only, paginated, with the caller included", async () => {
    const r = await api("get", "?pageSize=3&page=1", A.owner.token);
    expect(r.status).toBe(200);
    expect(r.body.meta).toMatchObject({ page: 1, pageSize: 3, total: 6 });
    expect(r.body.data).toHaveLength(3);
    const all = await api("get", "?pageSize=100", A.owner.token);
    const ids = all.body.data.map((p: { id: string }) => p.id);
    expect(ids).toContain(A.owner.id);
    expect(ids).not.toContain(B.owner.id);
    expect(all.body.data.find((p: { id: string }) => p.id === A.owner.id).isCurrentUser).toBe(true);
    expect(JSON.stringify(all.body)).not.toMatch(/passwordHash|password_hash|totp/i);
  });
  it("searches and filters by role and lifecycle", async () => {
    const byName = await api("get", `?search=bursar${"a"}-${runId}`, A.owner.token);
    expect(byName.body.data.map((p: { id: string }) => p.id)).toEqual([A.bursar.id]);
    const byRole = await api("get", "?role=bursar&pageSize=100", A.owner.token);
    expect(byRole.body.data.every((p: { roles: Array<{ key: string }> }) => p.roles.some((x) => x.key === "bursar"))).toBe(true);
    expect((await api("get", "?lifecycle=SUSPENDED", A.owner.token)).body.meta.total).toBe(0);
  });
  it("rejects malformed queries", async () => {
    expect((await api("get", "?pageSize=1000", A.owner.token)).status).toBe(400);
    expect((await api("get", "?lifecycle=BOGUS", A.owner.token)).status).toBe(400);
  });
  it("returns a detail with capabilities, permissions and academic duties", async () => {
    const r = await api("get", `/${A.teacher.id}`, A.admin.token);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: A.teacher.id, lifecycleState: "ACTIVE", capabilities: { changeRoles: { allowed: true }, suspend: { allowed: true, requiresReauthentication: true } } });
    expect(r.body.effectivePermissions.length).toBeGreaterThan(5);
    expect(r.body.academic).toEqual({ classTeacherArms: [], activeTeachingAssignmentCount: 0 });
    expect(r.body.capabilities.assignableRoleKeys).not.toContain("admin");
  });
  it("shows an owner as protected to an administrator", async () => {
    const r = await api("get", `/${A.owner.id}`, A.admin.token);
    expect(r.body.capabilities.changeRoles).toMatchObject({ allowed: false, reasonCode: "PROTECTED_OWNER" });
    expect(r.body.effectivePermissions).toEqual(["*"]);
  });
  it("another school's person is simply not found", async () => {
    expect((await api("get", `/${B.teacher.id}`, A.owner.token)).status).toBe(404);
    expect((await api("get", `/${B.teacher.id}/activity`, A.owner.token)).status).toBe(404);
    expect((await api("post", `/${B.teacher.id}/suspend/preview`, A.owner.token, {})).status).toBe(404);
    expect((await api("get", "/not-a-uuid", A.owner.token)).status).toBe(404);
  });
  it("lists the roles the caller may hand out", async () => {
    const asAdmin = await api("get", "/roles", A.admin.token);
    expect(asAdmin.status).toBe(200);
    const get = (k: string) => asAdmin.body.data.find((x: { key: string }) => x.key === k);
    expect(get("owner").assignable).toBe(false);
    expect(get("admin")).toMatchObject({ assignable: false, reasonCode: "ADMIN_OWNER_ONLY" });
    expect(get("teacher").assignable).toBe(true);
    const asOwner = await api("get", "/roles", A.owner.token);
    expect(asOwner.body.data.find((x: { key: string }) => x.key === "admin").assignable).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("profile and identity edits", () => {
  it("updates identity and employment details and audits the fields, not the names", async () => {
    const r = await api("patch", `/${A.teacher.id}`, A.admin.token, {
      middleName: "Chidi",
      department: "Sciences",
      jobTitle: "Senior Teacher",
      employmentType: "FULL_TIME",
      employmentStartDate: "2024-09-01",
    });
    expect(r.status).toBe(200);
    expect(r.body.effects.fieldsChanged.sort()).toEqual(["department", "employmentStartDate", "employmentType", "jobTitle", "middleName"]);
    expect(r.body.staff).toMatchObject({ middleName: "Chidi", department: "Sciences", employment: { type: "FULL_TIME", startDate: "2024-09-01" } });
    const [row] = await auditRows(A.id, "staff.profile-update", A.teacher.id);
    expect(row.userId).toBe(A.admin.id);
    expect(JSON.stringify(row.metadata)).not.toContain("Chidi");
    expect((row.metadata as { fieldsChanged: string[] }).fieldsChanged).toContain("middleName");
  });
  it("keeps the person's id and relationships", async () => {
    const before = await roleKeys(A.teacher.id);
    await api("patch", `/${A.teacher.id}`, A.admin.token, { firstName: "Ngozi" });
    expect((await scoped.user.findUnique({ where: { id: A.teacher.id } }))?.firstName).toBe("Ngozi");
    expect(await roleKeys(A.teacher.id)).toEqual(before);
  });
  it("refuses an empty change and unknown fields", async () => {
    expect((await api("patch", `/${A.teacher.id}`, A.admin.token, {})).status).toBe(400);
    expect((await api("patch", `/${A.teacher.id}`, A.admin.token, { isActive: false })).status).toBe(400);
    expect((await api("patch", `/${A.teacher.id}`, A.admin.token, { passwordHash: "x" })).status).toBe(400);
    expect((await api("patch", `/${A.teacher.id}`, A.admin.token, { employmentStartDate: "2024-13-45" })).status).toBe(400);
  });
  it("reports a phone clash precisely", async () => {
    await api("patch", `/${A.teacher.id}`, A.admin.token, { phone: `+23480${runId.replace(/\D/g, "1").padEnd(8, "1").slice(0, 8)}` });
    const phone = (await scoped.user.findUnique({ where: { id: A.teacher.id } }))!.phone!;
    const r = await api("patch", `/${A.teacher2.id}`, A.admin.token, { phone });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("PHONE_TAKEN");
  });
  it("cannot edit a professional profile that does not exist yet", async () => {
    const r = await api("patch", `/${A.teacher.id}`, A.admin.token, { professionalProfile: { specialty: "Physics" } });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("NO_PROFESSIONAL_PROFILE");
  });
  it("edits staff number, qualifications and specialty when a profile exists", async () => {
    await withTenant(A.id, (db) => db.teacherProfile.create({ data: { schoolId: A.id, userId: A.teacher.id, staffNumber: `T-${runId}-1` } }));
    await withTenant(A.id, (db) => db.teacherProfile.create({ data: { schoolId: A.id, userId: A.teacher2.id, staffNumber: `T-${runId}-2` } }));
    const ok = await api("patch", `/${A.teacher.id}`, A.admin.token, { professionalProfile: { specialty: "Physics", qualifications: "B.Ed" } });
    expect(ok.status).toBe(200);
    expect(ok.body.staff.professionalProfile).toMatchObject({ specialty: "Physics", qualifications: "B.Ed" });
    const clash = await api("patch", `/${A.teacher.id}`, A.admin.token, { professionalProfile: { staffNumber: `T-${runId}-2` } });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("STAFF_NUMBER_TAKEN");
  });
  it("does not let an administrator edit an owner or another administrator", async () => {
    const o = await api("patch", `/${A.owner.id}`, A.admin.token, { department: "X" });
    expect(o.status).toBe(403);
    expect(o.body.error.code).toBe("PROTECTED_OWNER");
    const a = await api("patch", `/${A.admin2.id}`, A.admin.token, { department: "X" });
    expect(a.body.error.code).toBe("ADMIN_OWNER_ONLY");
  });

  describe("changing a sign-in email", () => {
    it("needs a reason and the administrator's password, and audits a failed password", async () => {
      const email = `new-${runId}-1@example.test`;
      expect((await api("patch", `/${A.teacher2.id}`, A.admin.token, { email })).body.error.code).toBe("REASON_REQUIRED");
      const noPw = await api("patch", `/${A.teacher2.id}`, A.admin.token, { email, reason: "Typo fix" });
      expect(noPw.body.error.code).toBe("REAUTHENTICATION_REQUIRED");
      const wrong = await api("patch", `/${A.teacher2.id}`, A.admin.token, { email, reason: "Typo fix", currentPassword: "nope-nope-1" });
      expect(wrong.status).toBe(403);
      expect(wrong.body.error.code).toBe("REAUTHENTICATION_FAILED");
      expect((await scoped.user.findUnique({ where: { id: A.teacher2.id } }))?.email).toBe(A.teacher2.email);
      expect((await auditRows(A.id, "staff.reauth-failed", A.admin.id)).length).toBeGreaterThanOrEqual(1);
    });
    it("ends the person's sessions, unverifies the email and tells both addresses", async () => {
      const victim = await makePerson(A.id, "emailvictim", ["teacher"]);
      // warm the cache for the old session
      await api("get", "", victim.token);
      expect(await redis.exists(`session:${hash(victim.token)}`)).toBe(1);
      sent.length = 0;
      const email = `new-${runId}-2@example.test`;
      const r = await api("patch", `/${victim.id}`, A.admin.token, { email, reason: "Staff asked to change address", currentPassword: PASSWORD });
      expect(r.status).toBe(200);
      expect(r.body.effects.sessionsEnded).toBe(1);
      const row = await scoped.user.findUnique({ where: { id: victim.id } });
      expect(row).toMatchObject({ email, emailVerified: false });
      expect(await redis.exists(`session:${hash(victim.token)}`)).toBe(0);
      expect((await api("get", "", victim.token)).status).toBe(401);
      expect(sent.map((m) => m.to).sort()).toEqual([victim.email, email].sort());
      expect(sent.every((m) => !m.html.includes(PASSWORD))).toBe(true);
      const [audit] = await auditRows(A.id, "staff.profile-update", victim.id);
      expect(audit.metadata).toMatchObject({ emailChanged: true, reason: "Staff asked to change address" });
      expect(JSON.stringify(audit.metadata)).not.toContain(email); // redacted
    });
    it("refuses an address another account already uses", async () => {
      const r = await api("patch", `/${A.teacher2.id}`, A.admin.token, { email: A.bursar.email, reason: "Duplicate check", currentPassword: PASSWORD });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("EMAIL_TAKEN");
    });
    it("is never allowed on an owner", async () => {
      const r = await api("patch", `/${A.owner.id}`, A.admin.token, { email: `x-${runId}@example.test`, reason: "Not allowed", currentPassword: PASSWORD });
      expect(r.body.error.code).toBe("PROTECTED_OWNER");
    });
  });
});

// ---------------------------------------------------------------------------
describe("role changes", () => {
  it("adds a secondary role and keeps the main one", async () => {
    const t = await makePerson(A.id, "dualrole", ["teacher"]);
    const r = await changeRoles(A.admin, t.id, { addRoleKeys: ["admission_officer"] });
    expect(r.status).toBe(200);
    expect(await roleKeys(t.id)).toEqual(["admission_officer", "teacher"]);
    expect(r.body.staff.roles.map((x: { key: string }) => x.key).sort()).toEqual(["admission_officer", "teacher"]);
    const [audit] = await auditRows(A.id, "staff.roles-change", t.id);
    expect(audit).toMatchObject({ userId: A.admin.id });
    expect(audit.metadata).toMatchObject({ rolesBefore: ["teacher"], rolesAfter: ["admission_officer", "teacher"], rolesAdded: ["admission_officer"] });
  });
  it("swaps a main role (the originally reported bug)", async () => {
    const t = await makePerson(A.id, "swapper", ["bursar"]);
    const r = await changeRoles(A.admin, t.id, { addRoleKeys: ["librarian"], removeRoleKeys: ["bursar"] }, { reason: "Moved to the library" });
    expect(r.status).toBe(200);
    expect(await roleKeys(t.id)).toEqual(["librarian"]);
  });
  it("shows impact in the preview and removes nothing by previewing", async () => {
    const t = await makePerson(A.id, "previewer", ["bursar"]);
    const p = await api("post", `/${t.id}/roles/preview`, A.admin.token, { addRoleKeys: ["teacher"], removeRoleKeys: ["bursar"] });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ operation: "CHANGE_ROLES", canConfirm: true, requiresReason: true, requiresReauthentication: false });
    expect(p.body.impact.rolesAfter).toEqual(["teacher"]);
    expect(p.body.impact.permissionsLost.length).toBeGreaterThan(0);
    expect(await roleKeys(t.id)).toEqual(["bursar"]);
  });
  it("requires a reason when removing a role", async () => {
    const t = await makePerson(A.id, "noreason", ["bursar", "teacher"]);
    const r = await changeRoles(A.admin, t.id, { removeRoleKeys: ["bursar"] });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("REASON_REQUIRED");
    expect(await roleKeys(t.id)).toEqual(["bursar", "teacher"]);
  });
  it("rejects a missing, malformed or foreign preview token", async () => {
    const t = await makePerson(A.id, "tokens", ["teacher"]);
    expect((await api("post", `/${t.id}/roles`, A.admin.token, { addRoleKeys: ["librarian"] })).status).toBe(400);
    const bad = await api("post", `/${t.id}/roles`, A.admin.token, { addRoleKeys: ["librarian"], previewToken: "a".repeat(40) });
    expect(bad.body.error.code).toBe("INVALID_PREVIEW");
    // A genuine token for a DIFFERENT request is not an authorisation for this one.
    const other = await api("post", `/${t.id}/roles/preview`, A.admin.token, { addRoleKeys: ["storekeeper"] });
    const mismatch = await api("post", `/${t.id}/roles`, A.admin.token, { addRoleKeys: ["librarian"], previewToken: other.body.previewToken });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe("STALE_PREVIEW");
    // And another administrator cannot replay it either.
    const mine = await api("post", `/${t.id}/roles/preview`, A.admin.token, { addRoleKeys: ["librarian"] });
    const replayed = await api("post", `/${t.id}/roles`, A.owner.token, { addRoleKeys: ["librarian"], previewToken: mine.body.previewToken });
    expect(replayed.body.error.code).toBe("STALE_PREVIEW");
    expect(await roleKeys(t.id)).toEqual(["teacher"]);
  });
  it("a preview goes stale once the person's access changes", async () => {
    const t = await makePerson(A.id, "stale", ["teacher"]);
    const p = await api("post", `/${t.id}/roles/preview`, A.admin.token, { addRoleKeys: ["librarian"] });
    expect((await changeRoles(A.admin2.id === "" ? A.admin : A.owner, t.id, { addRoleKeys: ["storekeeper"] })).status).toBe(200);
    const r = await api("post", `/${t.id}/roles`, A.admin.token, { addRoleKeys: ["librarian"], previewToken: p.body.previewToken });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("STALE_PREVIEW");
    expect(await roleKeys(t.id)).toEqual(["storekeeper", "teacher"]);
  });
  it("two simultaneous changes: exactly one wins, the other is told to review again", async () => {
    const t = await makePerson(A.id, "race", ["teacher"]);
    const body1 = { addRoleKeys: ["librarian"] };
    const body2 = { addRoleKeys: ["storekeeper"] };
    const [p1, p2] = await Promise.all([api("post", `/${t.id}/roles/preview`, A.admin.token, body1), api("post", `/${t.id}/roles/preview`, A.owner.token, body2)]);
    const [r1, r2] = await Promise.all([
      api("post", `/${t.id}/roles`, A.admin.token, { ...body1, previewToken: p1.body.previewToken }),
      api("post", `/${t.id}/roles`, A.owner.token, { ...body2, previewToken: p2.body.previewToken }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    expect(loser.body.error.code).toBe("STALE_PREVIEW");
    expect((await roleKeys(t.id)).length).toBe(2);
    expect((await auditRows(A.id, "staff.roles-change", t.id)).length).toBe(1);
  });
  it("a retry with the same Idempotency-Key returns the first outcome and writes nothing twice", async () => {
    const t = await makePerson(A.id, "retry", ["teacher"]);
    const key = `key-${runId}-retry-1`;
    const body = { addRoleKeys: ["librarian"] };
    const p = await api("post", `/${t.id}/roles/preview`, A.admin.token, body);
    const first = await api("post", `/${t.id}/roles`, A.admin.token, { ...body, previewToken: p.body.previewToken }, { "Idempotency-Key": key });
    const again = await api("post", `/${t.id}/roles`, A.admin.token, { ...body, previewToken: p.body.previewToken }, { "Idempotency-Key": key });
    expect(first.body.replayed).toBe(false);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.effects.rolesAdded).toEqual(["librarian"]);
    expect((await auditRows(A.id, "staff.roles-change", t.id)).length).toBe(1);
    const reused = await api("post", `/${t.id}/roles`, A.admin.token, { addRoleKeys: ["house_master"], previewToken: p.body.previewToken }, { "Idempotency-Key": key });
    expect(reused.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    // Without a key a retry fails safe: the change has already happened.
    const bare = await api("post", `/${t.id}/roles`, A.admin.token, { ...body, previewToken: p.body.previewToken });
    expect(bare.status).toBe(400);
    expect(bare.body.error.code).toBe("NO_CHANGE");
    expect((await api("post", `/${t.id}/roles`, A.admin.token, { ...body, previewToken: p.body.previewToken }, { "Idempotency-Key": "short" })).body.error.code).toBe("INVALID_IDEMPOTENCY_KEY");
  });

  describe("no privilege escalation", () => {
    it("an administrator cannot grant admin, or make themselves one", async () => {
      const r = await api("post", `/${A.teacher.id}/roles/preview`, A.admin.token, { addRoleKeys: ["admin"] });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe("ADMIN_OWNER_ONLY");
      const self = await api("post", `/${A.admin.id}/roles/preview`, A.admin.token, { addRoleKeys: ["bursar"] });
      expect(self.body.error.code).toBe("SELF");
    });
    it("nobody can grant owner, and owners cannot be changed by anyone", async () => {
      expect((await api("post", `/${A.teacher.id}/roles/preview`, A.owner.token, { addRoleKeys: ["owner"] })).body.error.code).toBe("OWNER_ROLE_NOT_ASSIGNABLE");
      expect((await api("post", `/${A.owner.id}/roles/preview`, A.admin.token, { removeRoleKeys: ["owner"] })).body.error.code).toBe("PROTECTED_OWNER");
      expect((await api("post", `/${A.owner.id}/roles/preview`, A.owner.token, { addRoleKeys: ["bursar"] })).body.error.code).toBe("SELF");
      expect(await roleKeys(A.owner.id)).toEqual(["owner"]);
    });
    it("an administrator cannot change another administrator", async () => {
      expect((await api("post", `/${A.admin2.id}/roles/preview`, A.admin.token, { addRoleKeys: ["bursar"] })).body.error.code).toBe("ADMIN_OWNER_ONLY");
    });
    it("an administrator cannot reach the owner through a person they may manage", async () => {
      const bad = await api("post", `/${A.teacher.id}/roles/preview`, A.admin.token, { addRoleKeys: ["owner", "bursar"] });
      expect(bad.status).toBe(403);
    });
    it("a person holding an appointment role alone cannot be left without a main role", async () => {
      const t = await makePerson(A.id, "appointed", ["teacher", "principal"]);
      const r = await api("post", `/${t.id}/roles/preview`, A.admin.token, { removeRoleKeys: ["teacher"] });
      expect(r.body.error.code).toBe("NO_BASE_ROLE");
    });
    it("unknown roles, no-ops and conflicting requests are rejected", async () => {
      expect((await api("post", `/${A.teacher.id}/roles/preview`, A.admin.token, { addRoleKeys: ["superuser"] })).status).toBe(400);
      expect((await api("post", `/${A.teacher.id}/roles/preview`, A.admin.token, { addRoleKeys: ["teacher"] })).body.error.code).toBe("NO_CHANGE");
      expect((await api("post", `/${A.teacher.id}/roles/preview`, A.admin.token, { addRoleKeys: ["bursar"], removeRoleKeys: ["bursar"] })).status).toBe(400);
      expect((await api("post", `/${A.teacher.id}/roles/preview`, A.admin.token, {})).status).toBe(400);
    });
    it("granting admin needs the owner's password, and an administrator can then be demoted by an owner only", async () => {
      const t = await makePerson(A.id, "promotee", ["teacher"]);
      const p = await api("post", `/${t.id}/roles/preview`, A.owner.token, { addRoleKeys: ["admin"] });
      expect(p.body).toMatchObject({ requiresReauthentication: true, requiresReason: true });
      const noPw = await api("post", `/${t.id}/roles`, A.owner.token, { addRoleKeys: ["admin"], previewToken: p.body.previewToken, reason: "Deputy head" });
      expect(noPw.body.error.code).toBe("REAUTHENTICATION_REQUIRED");
      expect(await roleKeys(t.id)).toEqual(["teacher"]);
      const ok = await api("post", `/${t.id}/roles`, A.owner.token, { addRoleKeys: ["admin"], previewToken: p.body.previewToken, reason: "Deputy head", currentPassword: PASSWORD });
      expect(ok.status).toBe(200);
      expect(await roleKeys(t.id)).toEqual(["admin", "teacher"]);
      // the new administrator can now use the tools, but still cannot touch the owner
      expect((await api("get", "", t.token)).status).toBe(200);
      expect((await api("post", `/${A.owner.id}/roles/preview`, t.token, { addRoleKeys: ["bursar"] })).body.error.code).toBe("PROTECTED_OWNER");
    });
  });

  describe("immediate enforcement, with credentials obtained before the change", () => {
    it("a demoted administrator loses the staff tools on the very next request", async () => {
      const t = await makePerson(A.id, "demoted", ["admin", "teacher"]);
      expect((await api("get", "", t.token)).status).toBe(200); // also warms the session cache
      expect(await redis.exists(`session:${hash(t.token)}`)).toBe(1);
      const r = await changeRoles(A.owner, t.id, { removeRoleKeys: ["admin"] }, { reason: "Stepped down" });
      expect(r.status).toBe(200);
      const after = await api("get", "", t.token); // same token, no logout
      expect(after.status).toBe(403);
      expect((await api("post", `/${A.teacher.id}/roles/preview`, t.token, { addRoleKeys: ["bursar"] })).status).toBe(403);
    });
    it("a newly granted role works at once on an existing session", async () => {
      const t = await makePerson(A.id, "promoted", ["teacher"]);
      expect((await api("get", "", t.token)).status).toBe(403);
      await changeRoles(A.owner, t.id, { addRoleKeys: ["admin"] }, { reason: "Acting head", currentPassword: PASSWORD });
      expect((await api("get", "", t.token)).status).toBe(200);
    });
  });

  describe("academic responsibilities", () => {
    async function dutyFixture(tag: string) {
      const t = await makePerson(A.id, tag, ["teacher", "librarian"]);
      const level = await withTenant(A.id, (db) => db.classLevel.create({ data: { schoolId: A.id, name: `L ${tag}`, code: `l-${tag}-${runId}`, stage: "JSS", orderIndex: 3 } }));
      const arm = await withTenant(A.id, (db) => db.classArm.create({ data: { schoolId: A.id, classLevelId: level.id, name: `Arm ${tag}`, code: `arm-${tag}-${runId}`, classTeacherId: t.id } }));
      const subject = await withTenant(A.id, (db) => db.subject.create({ data: { schoolId: A.id, name: `Sub ${tag}`, code: `s-${tag}-${runId}` } }));
      const year = await withTenant(A.id, (db) => db.academicYear.create({ data: { schoolId: A.id, label: `Y ${tag} ${runId}`, startDate: new Date("2026-09-01"), endDate: new Date("2027-07-31") } }));
      const assignment = await withTenant(A.id, (db) =>
        db.teacherAssignment.create({ data: { schoolId: A.id, teacherId: t.id, classArmId: arm.id, subjectId: subject.id, academicYearId: year.id } }),
      );
      return { t, arm, assignment, subject, year, level };
    }

    it("blocks removing teacher from a class teacher until the responsibilities are decided", async () => {
      const { t, arm } = await dutyFixture("dutya");
      const p = await api("post", `/${t.id}/roles/preview`, A.admin.token, { removeRoleKeys: ["teacher"] });
      expect(p.status).toBe(200);
      expect(p.body.canConfirm).toBe(false);
      expect(p.body.blockers[0].code).toBe("ACTIVE_TEACHING_RESPONSIBILITIES");
      expect(p.body.requiredDecisions[0]).toMatchObject({ key: "responsibilityDecision", options: ["RELEASE"] });
      expect(p.body.impact.classTeacherArms.map((a: { armId: string }) => a.armId)).toEqual([arm.id]);
      const c = await api("post", `/${t.id}/roles`, A.admin.token, { removeRoleKeys: ["teacher"], previewToken: p.body.previewToken, reason: "Moved" });
      expect(c.status).toBe(409);
      expect(c.body.error.code).toBe("BLOCKED");
      expect(await roleKeys(t.id)).toEqual(["librarian", "teacher"]);
    });
    it("RELEASE clears the arm and switches off assignments without deleting any record", async () => {
      const { t, arm, assignment } = await dutyFixture("dutyb");
      const r = await changeRoles(A.admin, t.id, { removeRoleKeys: ["teacher"], responsibilityDecision: "RELEASE" }, { reason: "Moved to library full-time" });
      expect(r.status).toBe(200);
      expect(r.body.effects).toMatchObject({ classTeacherArmsReleased: 1, teachingAssignmentsReleased: 1 });
      expect(await roleKeys(t.id)).toEqual(["librarian"]);
      expect((await withTenant(A.id, (db) => db.classArm.findUnique({ where: { id: arm.id } })))?.classTeacherId).toBeNull();
      const kept = await withTenant(A.id, (db) => db.teacherAssignment.findUnique({ where: { id: assignment.id } }));
      expect(kept).toMatchObject({ id: assignment.id, isActive: false });
      const [audit] = await auditRows(A.id, "staff.roles-change", t.id);
      expect(audit.metadata).toMatchObject({ releasedArmIds: [arm.id], releasedAssignmentIds: [assignment.id] });
    });
    it("RELEASE removes all authorized teacher grants and preserves unrelated roles and records", async () => {
      const { t, arm, assignment } = await dutyFixture("dupe-teacher");
      await withTenant(A.id, async (db) => {
        const scoped = await db.role.create({
          data: { schoolId: A.id, key: "teacher", name: "Scoped teacher", permissions: ["attendance.mark"] },
        });
        await db.userRole.create({ data: { userId: t.id, roleId: scoped.id } });
      });
      const body = { removeRoleKeys: ["teacher"], responsibilityDecision: "RELEASE" as const };
      const foreign = await api("post", `/${t.id}/roles/preview`, B.owner.token, body);
      expect(foreign.status).toBe(404);
      const result = await changeRoles(A.owner, t.id, body, { reason: "Moved to a non-teaching role" });
      expect(result.status).toBe(200);
      expect(await roleKeys(t.id)).toEqual(["librarian"]);
      expect(await withTenant(A.id, (db) => db.classArm.findUnique({
        where: { id: arm.id }, select: { classTeacherId: true },
      }))).toEqual({ classTeacherId: null });
      expect(await withTenant(A.id, (db) => db.teacherAssignment.findUnique({
        where: { id: assignment.id }, select: { isActive: true },
      }))).toEqual({ isActive: false });
    });
    it("a preview goes stale if the duties change before confirming", async () => {
      const { t, arm } = await dutyFixture("dutyc");
      const body = { removeRoleKeys: ["teacher"], responsibilityDecision: "RELEASE" as const };
      const p = await api("post", `/${t.id}/roles/preview`, A.admin.token, body);
      await withTenant(A.id, (db) => db.classArm.update({ where: { id: arm.id }, data: { classTeacherId: null } }));
      const c = await api("post", `/${t.id}/roles`, A.admin.token, { ...body, previewToken: p.body.previewToken, reason: "x yz" });
      expect(c.body.error.code).toBe("STALE_PREVIEW");
    });
    it("RELEASE cannot be undone by reactivating an assignment or re-setting the class teacher", async () => {
      const { t, arm, assignment, subject, year } = await dutyFixture("dutyrel");
      const r = await changeRoles(A.admin, t.id, { removeRoleKeys: ["teacher"], responsibilityDecision: "RELEASE" }, { reason: "Moved" });
      expect(r.status).toBe(200);
      const assignments = new TeacherAssignmentsService();
      const arms = new ClassArmsService();
      const adminCtx = { sessionId: "spec", schoolId: A.id, userId: A.admin.id };
      const req = { ipAddress: null, userAgent: null };
      await expect(assignments.update(adminCtx, assignment.id, { isActive: true }, req)).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
        details: { issues: [{ path: "teacherId", code: "not_a_teacher", message: "user is not a teacher" }] },
      });
      expect((await withTenant(A.id, (db) => db.teacherAssignment.findUnique({ where: { id: assignment.id } })))?.isActive).toBe(false);
      await expect(
        assignments.create(adminCtx, { teacherId: t.id, classArmId: arm.id, subjectId: subject.id, academicYearId: year.id }, req),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      await expect(arms.update(adminCtx, arm.id, { classTeacherId: t.id }, req)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      // Cleanup still works after RELEASE.
      await expect(assignments.update(adminCtx, assignment.id, { isActive: false }, req)).resolves.toMatchObject({ isActive: false });
      await expect(arms.update(adminCtx, arm.id, { classTeacherId: null }, req)).resolves.toMatchObject({ classTeacherId: null });
      // Academic audit events were written for the released duties.
      expect((await auditRows(A.id, "class-arm.update", arm.id)).some((a) => (a.metadata as { source?: string }).source === "staff.roles-change")).toBe(true);
      expect((await auditRows(A.id, "teacher-assignment.update", assignment.id)).some((a) => (a.metadata as { source?: string }).source === "staff.roles-change")).toBe(true);
    });
    it("reactivating an arm revalidates the teacher it already carries", async () => {
      const { t, arm } = await dutyFixture("dutyarm");
      await withTenant(A.id, (db) => db.classArm.update({ where: { id: arm.id }, data: { isActive: false } }));
      const r = await changeRoles(A.admin, t.id, { removeRoleKeys: ["teacher"], responsibilityDecision: "RELEASE" }, { reason: "Moved" });
      expect(r.status).toBe(200);
      // Simulate a stale row: teacher re-attached directly, bypassing services.
      await withTenant(A.id, (db) => db.classArm.update({ where: { id: arm.id }, data: { classTeacherId: t.id } }));
      const arms = new ClassArmsService();
      await expect(
        arms.update({ sessionId: "spec", schoolId: A.id, userId: A.admin.id }, arm.id, { isActive: true }, { ipAddress: null, userAgent: null }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect((await withTenant(A.id, (db) => db.classArm.findUnique({ where: { id: arm.id } })))?.isActive).toBe(false);
    });
    it("concurrent RELEASE and assignment-create never leave a non-teacher with an active duty", async () => {
      const { t, arm, year } = await dutyFixture("dutyrace");
      const body = { removeRoleKeys: ["teacher"], responsibilityDecision: "RELEASE" as const };
      const p = await api("post", `/${t.id}/roles/preview`, A.admin.token, body);
      const assignments = new TeacherAssignmentsService();
      const subject2 = await withTenant(A.id, (db) => db.subject.create({ data: { schoolId: A.id, name: `Sub race2 ${runId}`, code: `sr2-${runId}` } }));
      const [confirm, create] = await Promise.allSettled([
        api("post", `/${t.id}/roles`, A.admin.token, { ...body, previewToken: p.body.previewToken, reason: "Moved" }),
        assignments.create(
          { sessionId: "spec", schoolId: A.id, userId: A.admin.id },
          { teacherId: t.id, classArmId: arm.id, subjectId: subject2.id, academicYearId: year.id },
          { ipAddress: null, userAgent: null },
        ),
      ]);
      const roles = await roleKeys(t.id);
      const activeDuties = await withTenant(A.id, (db) =>
        db.teacherAssignment.count({ where: { teacherId: t.id, isActive: true } }),
      );
      // Exactly the invariant: never (teacher role gone AND active duty).
      expect(roles.includes("teacher") || activeDuties === 0).toBe(true);
      expect(confirm.status === "fulfilled" || create.status === "rejected").toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
describe("suspension and reactivation", () => {
  async function suspend(actor: { token: string }, targetId: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    const p = await api("post", `/${targetId}/suspend/preview`, actor.token, {});
    if (p.status !== 200) return p;
    return api("post", `/${targetId}/suspend`, actor.token, { previewToken: p.body.previewToken, reason: "Under investigation", currentPassword: PASSWORD, ...extra }, headers);
  }

  it("ends every session at once: web, mobile, cache, reset links, devices", async () => {
    const t = await makePerson(A.id, "suspendme", ["teacher"]);
    const mobile = await createSession(A.id, t.id, { ipAddress: null, userAgent: null }, { clientType: "MOBILE", deviceId: `device-${runId}-0123456789`, deviceName: "Phone" });
    await withTenant(A.id, (db) => db.deviceToken.create({ data: { schoolId: A.id, principalType: "STAFF", userId: t.id, expoPushToken: `ExponentPushToken[${runId}-${t.id}]`, platform: "ANDROID" } }));
    await withTenant(A.id, (db) => db.passwordResetToken.create({ data: { schoolId: A.id, userId: t.id, tokenHash: `reset-${runId}-${t.id}`, expiresAt: new Date(Date.now() + 3_600_000) } }));
    expect((await api("get", "", t.token)).status).toBe(403); // authenticated, just not an admin: warms the cache
    expect(await redis.exists(`session:${hash(t.token)}`)).toBe(1);

    const p = await api("post", `/${t.id}/suspend/preview`, A.admin.token, {});
    expect(p.body).toMatchObject({ operation: "SUSPEND", canConfirm: true, requiresReason: true, requiresReauthentication: true, impact: { sessionsToEnd: 2, lifecycleBefore: "ACTIVE", lifecycleAfter: "SUSPENDED" } });
    const r = await api("post", `/${t.id}/suspend`, A.admin.token, { previewToken: p.body.previewToken, reason: "Under investigation", currentPassword: PASSWORD });
    expect(r.status).toBe(200);
    expect(r.body.effects.sessionsEnded).toBe(2);
    expect(r.body.staff).toMatchObject({ lifecycleState: "SUSPENDED", access: { isActive: false, suspensionReason: "Under investigation", activeSessionCount: 0 } });

    // Tombstoned, not deleted: no live session remains, and the rows carry
    // revoked_at so the guard answers USER_INACTIVE, not "sign in again".
    expect(await scoped.session.count({ where: { userId: t.id, revokedAt: null } })).toBe(0);
    expect(await scoped.session.count({ where: { userId: t.id, revokedAt: { not: null } } })).toBe(2);
    expect(await redis.exists(`session:${hash(t.token)}`)).toBe(0);
    expect(await redis.exists(`session:${hash(mobile.rawToken)}`)).toBe(0);
    expect((await scoped.passwordResetToken.findFirst({ where: { userId: t.id } }))?.usedAt).not.toBeNull();
    expect(await scoped.deviceToken.count({ where: { userId: t.id } })).toBe(0);
    // the credentials obtained before suspension are dead, and say why
    const dead = await api("get", "", t.token);
    expect(dead.status).toBe(401);
    expect(dead.body.error.code).toBe("USER_INACTIVE");
    expect((await api("get", "", mobile.rawToken)).status).toBe(401);
    // the record is preserved and visible
    expect((await api("get", `/${t.id}`, A.admin.token)).body.lifecycleState).toBe("SUSPENDED");
    expect((await api("get", "?lifecycle=SUSPENDED&pageSize=100", A.admin.token)).body.data.map((x: { id: string }) => x.id)).toContain(t.id);
    const [audit] = await auditRows(A.id, "staff.suspend", t.id);
    expect(audit).toMatchObject({ userId: A.admin.id });
    expect(audit.metadata).toMatchObject({ reason: "Under investigation", sessionsEnded: 2 });
  });
  it("an account that is inactive is refused even if a cached copy still says active", async () => {
    // Defence for the 30-second cache: PermissionsGuard re-reads the account.
    const t = await makePerson(A.id, "cachedactive", ["admin"]);
    expect((await api("get", "", t.token)).status).toBe(200);
    await scoped.user.update({ where: { id: t.id }, data: { isActive: false } }); // no cache invalidation at all
    expect(await redis.exists(`session:${hash(t.token)}`)).toBe(1);
    const r = await api("get", "", t.token);
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("USER_INACTIVE");
  });
  it("needs a reason, the administrator's password and a valid preview", async () => {
    const t = await makePerson(A.id, "guarded", ["teacher"]);
    const p = await api("post", `/${t.id}/suspend/preview`, A.admin.token, {});
    expect((await api("post", `/${t.id}/suspend`, A.admin.token, { previewToken: p.body.previewToken, currentPassword: PASSWORD })).status).toBe(400);
    expect((await api("post", `/${t.id}/suspend`, A.admin.token, { previewToken: p.body.previewToken, reason: "A reason" })).status).toBe(400);
    expect((await api("post", `/${t.id}/suspend`, A.admin.token, { previewToken: p.body.previewToken, reason: "A reason", currentPassword: "wrong-wrong-1" })).body.error.code).toBe("REAUTHENTICATION_FAILED");
    expect((await api("post", `/${t.id}/suspend`, A.admin.token, { previewToken: "z".repeat(40), reason: "A reason", currentPassword: PASSWORD })).body.error.code).toBe("INVALID_PREVIEW");
    expect((await scoped.user.findUnique({ where: { id: t.id } }))?.isActive).toBe(true);
  });
  it("protects owners, administrators (from administrators) and yourself", async () => {
    expect((await suspend(A.admin, A.owner.id)).body.error.code).toBe("PROTECTED_OWNER");
    expect((await suspend(A.owner, A.owner.id)).body.error.code).toBe("SELF");
    expect((await suspend(A.admin, A.admin.id)).body.error.code).toBe("SELF");
    expect((await suspend(A.admin, A.admin2.id)).body.error.code).toBe("ADMIN_OWNER_ONLY");
    const second = await makePerson(A.id, "secondowner", ["owner"]);
    expect((await suspend(A.owner, second.id)).body.error.code).toBe("PROTECTED_OWNER");
    expect((await scoped.user.findMany({ where: { schoolId: A.id, isActive: false, roles: { some: { role: { key: "owner" } } } } })).length).toBe(0);
  });
  it("an owner can suspend an administrator", async () => {
    const t = await makePerson(A.id, "adminsusp", ["admin"]);
    expect((await suspend(A.owner, t.id)).status).toBe(200);
    expect((await api("get", "", t.token)).status).toBe(401);
  });
  it("rejects invalid transitions", async () => {
    const t = await makePerson(A.id, "twice", ["teacher"]);
    expect((await suspend(A.admin, t.id)).status).toBe(200);
    const again = await api("post", `/${t.id}/suspend/preview`, A.admin.token, {});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("INVALID_LIFECYCLE_TRANSITION");
    const active = await makePerson(A.id, "notsusp", ["teacher"]);
    expect((await api("post", `/${active.id}/reactivate/preview`, A.admin.token, {})).body.error.code).toBe("INVALID_LIFECYCLE_TRANSITION");
  });
  it("a retried suspension with the same key does not repeat", async () => {
    const t = await makePerson(A.id, "suspretry", ["teacher"]);
    const key = `key-${runId}-susp-1`;
    const p = await api("post", `/${t.id}/suspend/preview`, A.admin.token, {});
    const payload = { previewToken: p.body.previewToken, reason: "Policy breach", currentPassword: PASSWORD };
    const first = await api("post", `/${t.id}/suspend`, A.admin.token, payload, { "Idempotency-Key": key });
    const second = await api("post", `/${t.id}/suspend`, A.admin.token, payload, { "Idempotency-Key": key });
    expect([first.body.replayed, second.status, second.body.replayed]).toEqual([false, 200, true]);
    expect((await auditRows(A.id, "staff.suspend", t.id)).length).toBe(1);
  });
  it("reactivates without bringing sessions or released duties back", async () => {
    const t = await makePerson(A.id, "reactivated", ["teacher"]);
    await suspend(A.admin, t.id);
    const p = await api("post", `/${t.id}/reactivate/preview`, A.admin.token, {});
    expect(p.body).toMatchObject({ operation: "REACTIVATE", canConfirm: true, requiresReauthentication: false, impact: { lifecycleBefore: "SUSPENDED", lifecycleAfter: "ACTIVE" } });
    const r = await api("post", `/${t.id}/reactivate`, A.admin.token, { previewToken: p.body.previewToken, reason: "Cleared" });
    expect(r.status).toBe(200);
    expect(r.body.staff).toMatchObject({ lifecycleState: "ACTIVE", access: { isActive: true, suspendedAt: null, suspensionReason: null } });
    const old = await api("get", "", t.token);
    expect(old.status).toBe(401); // old credentials stay dead: sign in again
    expect(old.body.error.code).toBe("INVALID_SESSION"); // no longer deactivated, just revoked
    expect((await auditRows(A.id, "staff.reactivate", t.id)).length).toBe(1);
  });
  it("will not reactivate someone who has no main role", async () => {
    const t = await makePerson(A.id, "norole", ["teacher"]);
    await suspend(A.admin, t.id);
    await scoped.userRole.deleteMany({ where: { userId: t.id } });
    const p = await api("post", `/${t.id}/reactivate/preview`, A.admin.token, {});
    expect(p.body).toMatchObject({ canConfirm: false });
    expect(p.body.blockers[0].code).toBe("NO_BASE_ROLE");
    const r = await api("post", `/${t.id}/reactivate`, A.admin.token, { previewToken: p.body.previewToken });
    expect(r.body.error.code).toBe("BLOCKED");
    expect((await scoped.user.findUnique({ where: { id: t.id } }))?.isActive).toBe(false);
  });
  it("treats an account switched off the old way as suspended and reactivatable", async () => {
    const t = await makePerson(A.id, "legacyoff", ["teacher"]);
    await scoped.user.update({ where: { id: t.id }, data: { isActive: false } });
    expect((await api("get", `/${t.id}`, A.admin.token)).body.lifecycleState).toBe("SUSPENDED");
    const p = await api("post", `/${t.id}/reactivate/preview`, A.admin.token, {});
    expect((await api("post", `/${t.id}/reactivate`, A.admin.token, { previewToken: p.body.previewToken })).status).toBe(200);
  });
  it("refuses role changes while suspended is fine, but not for the wrong person: cross-tenant stays closed", async () => {
    expect((await suspend(A.owner, B.teacher.id)).status).toBe(404);
    expect((await scopedB.user.findUnique({ where: { id: B.teacher.id } }))?.isActive).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("signing a person out of every device", () => {
  it("revokes sessions with a reason, and nothing else about the account", async () => {
    const t = await makePerson(A.id, "signout", ["teacher"]);
    expect((await api("post", `/${t.id}/sessions/revoke`, A.admin.token, {})).status).toBe(400);
    const r = await api("post", `/${t.id}/sessions/revoke`, A.admin.token, { reason: "Lost phone" });
    expect(r.status).toBe(200);
    expect(r.body.effects.sessionsEnded).toBe(1);
    expect((await api("get", "", t.token)).status).toBe(401);
    expect((await scoped.user.findUnique({ where: { id: t.id } }))?.isActive).toBe(true);
    expect((await auditRows(A.id, "staff.sessions-revoke", t.id)).length).toBe(1);
  });
  it("a retry with the same Idempotency-Key does not sign out newer sessions", async () => {
    const t = await makePerson(A.id, "signoutretry", ["teacher"]);
    const key = `key-${runId}-revoke-1`;
    const first = await api("post", `/${t.id}/sessions/revoke`, A.admin.token, { reason: "Lost phone" }, { "Idempotency-Key": key });
    expect(first.body.replayed).toBe(false);
    const fresh = await createSession(A.id, t.id, { ipAddress: "127.0.0.1", userAgent: "vitest" });
    const replay = await api("post", `/${t.id}/sessions/revoke`, A.admin.token, { reason: "Lost phone" }, { "Idempotency-Key": key });
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.effects.sessionsEnded).toBe(first.body.effects.sessionsEnded);
    // The session created after the first call survives the retry
    // (403 = authenticated teacher without user.read; 401 would be dead).
    expect((await api("get", "", fresh.rawToken)).status).toBe(403);
    expect((await auditRows(A.id, "staff.sessions-revoke", t.id)).length).toBe(1);
  });
  it("cannot be used on yourself, an owner or another school's staff", async () => {
    expect((await api("post", `/${A.admin.id}/sessions/revoke`, A.admin.token, { reason: "Self" })).body.error.code).toBe("SELF");
    expect((await api("post", `/${A.owner.id}/sessions/revoke`, A.admin.token, { reason: "Owner" })).body.error.code).toBe("PROTECTED_OWNER");
    expect((await api("post", `/${B.teacher.id}/sessions/revoke`, A.owner.token, { reason: "Other" })).status).toBe(404);
    expect(await scopedB.session.count({ where: { userId: B.teacher.id } })).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe("activity history", () => {
  it("lists what happened to a person, newest first, paginated and redacted", async () => {
    const t = await makePerson(A.id, "history", ["teacher"]);
    await api("patch", `/${t.id}`, A.admin.token, { department: "Arts" });
    await changeRoles(A.admin, t.id, { addRoleKeys: ["librarian"] });
    await api("post", `/${t.id}/sessions/revoke`, A.admin.token, { reason: "Housekeeping" });
    const r = await api("get", `/${t.id}/activity?pageSize=2`, A.owner.token);
    expect(r.status).toBe(200);
    expect(r.body.meta).toMatchObject({ page: 1, pageSize: 2, total: 3 });
    expect(r.body.data.map((e: { action: string }) => e.action)).toEqual(["staff.sessions-revoke", "staff.roles-change"]);
    expect(r.body.data[0]).toMatchObject({ label: "Signed out of all devices", reason: "Housekeeping" });
    expect(r.body.data[0].actor).toMatchObject({ id: A.admin.id });
    const page2 = await api("get", `/${t.id}/activity?pageSize=2&page=2`, A.owner.token);
    expect(page2.body.data).toHaveLength(1);
    const text = JSON.stringify(r.body) + JSON.stringify(page2.body);
    expect(text).not.toMatch(/idempotency|inputDigest|ipAddress|token/i);
  });
  it("is closed to non-administrators and other schools", async () => {
    expect((await api("get", `/${A.teacher2.id}/activity`, A.teacher.token)).status).toBe(403);
    expect((await api("get", `/${B.teacher.id}/activity`, A.admin.token)).status).toBe(404);
  });
  it("shows the old teacher-profile deactivation too", async () => {
    const t = await makePerson(A.id, "oldstyle", ["teacher"]);
    await withTenant(A.id, (db) =>
      db.auditLog.create({ data: { schoolId: A.id, userId: A.admin.id, action: "teacher-profile.delete", entityType: "teacher_profile", entityId: "00000000-0000-4000-8000-000000000000", metadata: { profileUserId: t.id } } }),
    );
    const r = await api("get", `/${t.id}/activity`, A.owner.token);
    expect(r.body.data.map((e: { action: string }) => e.action)).toContain("teacher-profile.delete");
  });
});

describe("audit completeness", () => {
  it("a refused operation leaves no audit row and changes nothing", async () => {
    const t = await makePerson(A.id, "refused", ["teacher"]);
    await api("post", `/${t.id}/roles/preview`, A.admin.token, { addRoleKeys: ["admin"] });
    await api("post", `/${A.owner.id}/suspend/preview`, A.admin.token, {});
    expect((await auditRows(A.id, "staff.roles-change", t.id)).length).toBe(0);
    expect((await auditRows(A.id, "staff.suspend", A.owner.id)).length).toBe(0);
    expect(await roleKeys(t.id)).toEqual(["teacher"]);
  });
});

// ---------------------------------------------------------------------------
describe("re-authentication throttling (HTTP)", () => {
  async function throwaway(label: string) {
    const admin = await makePerson(A.id, label, ["admin"]);
    const t = await makePerson(A.id, `${label}-target`, ["teacher"]);
    const p = await api("post", `/${t.id}/suspend/preview`, admin.token, {});
    const body = { previewToken: p.body.previewToken, reason: "Under review", currentPassword: "wrong-wrong-1" };
    return { admin, t, body };
  }

  it("locks repeated wrong passwords with 429 and Retry-After, refuses the right one while locked, and leaves the target untouched", async () => {
    const { admin, t, body } = await throwaway("throttle");
    for (let i = 0; i < 6; i++) expect((await api("post", `/${t.id}/suspend`, admin.token, body)).body.error.code).toBe("REAUTHENTICATION_FAILED");
    const locked = await api("post", `/${t.id}/suspend`, admin.token, { ...body, currentPassword: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe("LOGIN_LOCKED");
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    expect((await scoped.user.findUnique({ where: { id: t.id } }))?.isActive).toBe(true);
    // The lock is per administrator: a colleague is unaffected, and the locked admin's sign-in is untouched.
    expect((await api("post", `/${t.id}/suspend/preview`, A.owner.token, {})).status).toBe(200);
    expect((await api("get", "", admin.token)).status).toBe(200);
  });

  it("recovers once the lock lapses, and a correct password then clears the count", async () => {
    const { admin, t, body } = await throwaway("recover");
    for (let i = 0; i < 6; i++) await api("post", `/${t.id}/suspend`, admin.token, body);
    const id = `staff-reauth:${A.id}:${admin.id}`.toLowerCase();
    await redis.del(`login-lockout:lock:${id}`);
    const ok = await api("post", `/${t.id}/suspend`, admin.token, { ...body, currentPassword: PASSWORD });
    expect(ok.status).toBe(200);
    expect(await redis.get(`login-lockout:fail:${id}`)).toBeNull();
  });

  it("a burst of concurrent wrong passwords cannot exceed the budget", async () => {
    const { admin, t, body } = await throwaway("burst");
    const rs = await Promise.all(Array.from({ length: 25 }, () => api("post", `/${t.id}/suspend`, admin.token, body)));
    const codes = rs.map((r) => r.body.error?.code);
    expect(codes.filter((c) => c === "REAUTHENTICATION_FAILED").length).toBeLessThanOrEqual(3);
    expect(codes.every((c) => ["REAUTHENTICATION_FAILED", "REAUTH_BUSY", "LOGIN_LOCKED"].includes(c))).toBe(true);
    expect((await scoped.user.findUnique({ where: { id: t.id } }))?.isActive).toBe(true);
  });

  it("applies to the email-change path as well as suspension", async () => {
    const admin = await makePerson(A.id, "pathcheck", ["admin"]);
    const t = await makePerson(A.id, "pathcheck-target", ["teacher"]);
    for (let i = 0; i < 6; i++) await api("patch", `/${t.id}`, admin.token, { email: `n${i}-${runId}@example.test`, reason: "Typo fix", currentPassword: "wrong-wrong-1" });
    const r = await api("patch", `/${t.id}`, admin.token, { email: `z-${runId}@example.test`, reason: "Typo fix", currentPassword: PASSWORD });
    expect(r.status).toBe(429);
  });
});

// ---------------------------------------------------------------------------
describe("session revocation reaches AuthGuard-only routes (stale cache, races)", () => {
  async function suspendOnce(targetId: string, actor: { token: string } = A.admin) {
    const p = await api("post", `/${targetId}/suspend/preview`, actor.token, {});
    return api("post", `/${targetId}/suspend`, actor.token, { previewToken: p.body.previewToken, reason: "Under investigation", currentPassword: PASSWORD });
  }
  const injectEntry = (token: string, row: Record<string, unknown>) => redis.set(`session:${hash(token)}`, JSON.stringify(row), "EX", 30);

  it("a cached entry written by a read that began before the revocation is discarded", async () => {
    const t = await makePerson(A.id, "racer", ["teacher"]);
    expect((await probe(t.token)).status).toBe(200);
    const cachedBefore = JSON.parse((await redis.get(`session:${hash(t.token)}`))!);
    expect(typeof cachedBefore.resolved_at).toBe("number");
    expect((await suspendOnce(t.id)).status).toBe(200);
    // The race: a slow request that read the database before the commit now writes its stale row.
    await injectEntry(t.token, cachedBefore);
    const r = await probe(t.token);
    expect(r.status).toBe(401);
    // Tombstoned session + deactivated account: USER_INACTIVE, never a
    // false "sign in again" promise.
    expect(r.body.error.code).toBe("USER_INACTIVE");
  });

  it("an entry from the previous release (no resolved_at) is not trusted while a revocation marker exists", async () => {
    const t = await makePerson(A.id, "legacyentry", ["teacher"]);
    expect((await probe(t.token)).status).toBe(200);
    const { resolved_at: _drop, ...legacy } = JSON.parse((await redis.get(`session:${hash(t.token)}`))!);
    void _drop;
    await suspendOnce(t.id);
    await injectEntry(t.token, legacy);
    expect((await probe(t.token)).status).toBe(401);
  });

  it("the marker does not make the cache useless: a person who signs in again is cached normally", async () => {
    const t = await makePerson(A.id, "resignin", ["teacher"]);
    const revoke = await api("post", `/${t.id}/sessions/revoke`, A.admin.token, { reason: "Lost phone" });
    expect(revoke.status).toBe(200);
    expect((await probe(t.token)).status).toBe(401);
    const { rawToken } = await createSession(A.id, t.id, { ipAddress: "127.0.0.1", userAgent: "vitest" });
    await new Promise((r) => setTimeout(r, 2_100)); // past the skew margin, so the new entry is trusted
    expect((await probe(rawToken)).status).toBe(200);
    const entry = JSON.parse((await redis.get(`session:${hash(rawToken)}`))!);
    const marker = Number(await redis.get(`session-revoked:${t.id}`));
    expect(entry.resolved_at).toBeGreaterThan(marker + 2_000);
    expect((await probe(rawToken)).status).toBe(200); // served from the cache
  });

  it("concurrent requests during a suspension: none succeeds once it has returned", async () => {
    const t = await makePerson(A.id, "hammered", ["teacher"]);
    expect((await probe(t.token)).status).toBe(200);
    let stop = false;
    const hammer = (async () => {
      while (!stop) await Promise.all(Array.from({ length: 6 }, () => probe(t.token)));
    })();
    const r = await suspendOnce(t.id);
    expect(r.status).toBe(200);
    const after = await Promise.all(Array.from({ length: 30 }, () => probe(t.token)));
    stop = true;
    await hammer;
    expect(after.map((x) => x.status)).toEqual(Array(30).fill(401));
  });

  it("mobile credentials are cut the same way", async () => {
    const t = await makePerson(A.id, "mobileprobe", ["teacher"]);
    const mobile = await createSession(A.id, t.id, { ipAddress: null, userAgent: null }, { clientType: "MOBILE", deviceId: `device-${runId}-probe-0123456789`, deviceName: "Phone" });
    expect((await probe(mobile.rawToken)).status).toBe(200);
    await suspendOnce(t.id);
    expect((await probe(mobile.rawToken)).status).toBe(401);
  });

  it("rapid suspend → reactivate cycles never revive an old credential", async () => {
    const t = await makePerson(A.id, "cycler", ["teacher"]);
    const dead: string[] = [];
    let live = t.token;
    for (let i = 0; i < 3; i++) {
      expect((await probe(live)).status).toBe(200); // warms the cache for this credential
      expect((await suspendOnce(t.id)).status).toBe(200);
      const p = await api("post", `/${t.id}/reactivate/preview`, A.admin.token, {});
      expect((await api("post", `/${t.id}/reactivate`, A.admin.token, { previewToken: p.body.previewToken })).status).toBe(200);
      dead.push(live);
      for (const tok of dead) expect((await probe(tok)).status).toBe(401);
      // a read that began before the suspension writing its entry late stays dead
      await injectEntry(live, { session_id: "x", user_id: t.id, school_id: A.id, expires_at: new Date(Date.now() + 3_600_000).toISOString(), user_is_active: true, resolved_at: Date.now() - 60_000 });
      expect((await probe(live)).status).toBe(401);
      live = (await createSession(A.id, t.id, { ipAddress: "127.0.0.1", userAgent: "vitest" })).rawToken;
    }
    expect((await probe(live)).status).toBe(200);
  });

  it("a Redis failure while clearing is reported as a warning, not as a clean success", async () => {
    const t = await makePerson(A.id, "cachefail", ["teacher"]);
    const actor = await makePerson(A.id, "cachefail-admin", ["admin"]); // a failed del also strands this admin's re-auth slot for a few seconds
    const spy = vi.spyOn(redis, "del").mockRejectedValue(new Error("redis down"));
    try {
      const r = await suspendOnce(t.id, actor);
      expect(r.status).toBe(200); // the committed change is not undone
      expect(r.body.warnings).toEqual(["SESSION_CACHE_NOT_CLEARED"]);
    } finally {
      spy.mockRestore();
    }
    expect((await probe(t.token)).status).toBe(401); // sessions were deleted in the transaction regardless
    const clean = await makePerson(A.id, "cacheok", ["teacher"]);
    expect((await suspendOnce(clean.id)).body.warnings).toEqual([]);
    await redis.del(`staff-reauth:slot:staff-reauth:${A.id}:${actor.id}`.toLowerCase());
  });
});

// ---------------------------------------------------------------------------
describe("idempotent replays are re-authorised", () => {
  const key = (n: string) => `key-${runId}-${n}`;
  async function suspendWithKey(actor: { token: string }, targetId: string, k: string) {
    const p = await api("post", `/${targetId}/suspend/preview`, actor.token, {});
    const payload = { previewToken: p.body.previewToken, reason: "Policy breach", currentPassword: PASSWORD };
    return { payload, first: await api("post", `/${targetId}/suspend`, actor.token, payload, { "Idempotency-Key": k }) };
  }

  it("returns the recorded effects with the target's CURRENT state, flagged as replayed", async () => {
    const t = await makePerson(A.id, "replaysem", ["teacher"]);
    const k = key("sem");
    const { payload, first } = await suspendWithKey(A.admin, t.id, k);
    expect(first.body.error).toBeUndefined();
    expect(first.status).toBe(200);
    const p = await api("post", `/${t.id}/reactivate/preview`, A.admin.token, {});
    await api("post", `/${t.id}/reactivate`, A.admin.token, { previewToken: p.body.previewToken });
    const replay = await api("post", `/${t.id}/suspend`, A.admin.token, payload, { "Idempotency-Key": k });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.effects.sessionsEnded).toBe(first.body.effects.sessionsEnded); // what the operation did
    expect(replay.body.staff.lifecycleState).toBe("ACTIVE"); // what is true now
    expect((await auditRows(A.id, "staff.suspend", t.id)).length).toBe(1); // nothing was repeated
  });

  it("is refused when the caller no longer has authority over the target", async () => {
    const t = await makePerson(A.id, "replaypromoted", ["teacher"]);
    const k = key("promoted");
    const { payload, first } = await suspendWithKey(A.admin, t.id, k);
    expect(first.status).toBe(200);
    const adminRole = await basePrisma.role.findFirstOrThrow({ where: { schoolId: null, key: "admin" }, select: { id: true } });
    await scoped.userRole.create({ data: { userId: t.id, roleId: adminRole.id } });
    const replay = await api("post", `/${t.id}/suspend`, A.admin.token, payload, { "Idempotency-Key": k });
    expect(replay.status).toBe(403);
    expect(replay.body.error.code).toBe("ADMIN_OWNER_ONLY");
    expect(JSON.stringify(replay.body)).not.toContain("sessionsEnded"); // nothing of the original outcome leaks
  });

  it("is refused when the caller has lost the permission, and still needs the password", async () => {
    const actor = await makePerson(A.id, "replayactor", ["admin"]);
    const t = await makePerson(A.id, "replaylost", ["teacher"]);
    const k = key("lost");
    const { payload, first } = await suspendWithKey(actor, t.id, k);
    expect(first.status).toBe(200);
    expect((await api("post", `/${t.id}/suspend`, actor.token, { ...payload, currentPassword: "wrong-wrong-1" }, { "Idempotency-Key": k })).body.error.code).toBe("REAUTHENTICATION_FAILED");
    await scoped.userRole.deleteMany({ where: { userId: actor.id } });
    const teacherRole = await basePrisma.role.findFirstOrThrow({ where: { schoolId: null, key: "teacher" }, select: { id: true } });
    await scoped.userRole.create({ data: { userId: actor.id, roleId: teacherRole.id } });
    const replay = await api("post", `/${t.id}/suspend`, actor.token, payload, { "Idempotency-Key": k });
    expect(replay.status).toBe(403);
    expect(replay.body.replayed).toBeUndefined();
  });

  it("a role-change replay is re-authorised too", async () => {
    const t = await makePerson(A.id, "replayroles", ["teacher"]);
    const k = key("roles");
    const prev = await api("post", `/${t.id}/roles/preview`, A.admin.token, { addRoleKeys: ["bursar"] });
    const body = { addRoleKeys: ["bursar"], previewToken: prev.body.previewToken, reason: "Also bursar" };
    expect((await api("post", `/${t.id}/roles`, A.admin.token, body, { "Idempotency-Key": k })).status).toBe(200);
    // another caller cannot ride on the first caller's key: the lookup is per caller
    const other = await api("post", `/${t.id}/roles`, A.admin2.token, body, { "Idempotency-Key": k });
    expect(other.body.replayed).toBeUndefined();
    const adminRole = await basePrisma.role.findFirstOrThrow({ where: { schoolId: null, key: "admin" }, select: { id: true } });
    await scoped.userRole.create({ data: { userId: t.id, roleId: adminRole.id } });
    const replay = await api("post", `/${t.id}/roles`, A.admin.token, body, { "Idempotency-Key": k });
    expect(replay.status).toBe(403);
    expect(replay.body.error.code).toBe("ADMIN_OWNER_ONLY");
  });
});

// ---------------------------------------------------------------------------
describe("administrative email change is off by default", () => {
  it("refuses the change, reports the capability as unavailable and changes nothing", async () => {
    const saved = process.env.STAFF_ADMIN_EMAIL_CHANGE;
    delete process.env.STAFF_ADMIN_EMAIL_CHANGE;
    try {
      const t = await makePerson(A.id, "noemailchange", ["teacher"]);
      const r = await api("patch", `/${t.id}`, A.admin.token, { email: `nope-${runId}@example.test`, reason: "Typo fix", currentPassword: PASSWORD });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe("EMAIL_CHANGE_DISABLED");
      expect((await scoped.user.findUnique({ where: { id: t.id } }))?.email).toBe(t.email);
      const d = await api("get", `/${t.id}`, A.admin.token);
      expect(d.body.capabilities.updateEmail).toMatchObject({ allowed: false, reasonCode: "EMAIL_CHANGE_DISABLED" });
      // other profile edits still work
      expect((await api("patch", `/${t.id}`, A.admin.token, { jobTitle: "Maths teacher" })).status).toBe(200);
      // Only the exact value "on" enables it; near-misses stay off.
      for (const value of ["off", "true", "ON", "1", "yes"]) {
        process.env.STAFF_ADMIN_EMAIL_CHANGE = value;
        const r = await api("patch", `/${t.id}`, A.admin.token, { email: `nope2-${runId}@example.test`, reason: "Typo fix", currentPassword: PASSWORD });
        expect(r.body.error.code).toBe("EMAIL_CHANGE_DISABLED");
      }
      delete process.env.STAFF_ADMIN_EMAIL_CHANGE;
    } finally {
      if (saved !== undefined) process.env.STAFF_ADMIN_EMAIL_CHANGE = saved;
      else process.env.STAFF_ADMIN_EMAIL_CHANGE = "on";
    }
  });
});

// ---------------------------------------------------------------------------
describe("notification failures are never reported as success", () => {
  it("a failed email-change notice is a warning on a committed change", async () => {
    const t = await makePerson(A.id, "noticefail", ["teacher"]);
    failSends = true;
    try {
      const r = await api("patch", `/${t.id}`, A.admin.token, { email: `nf-${runId}@example.test`, reason: "Staff asked to change address", currentPassword: PASSWORD });
      expect(r.status).toBe(200);
      expect(r.body.warnings).toEqual(["NOTIFICATION_NOT_SENT"]);
      expect(JSON.stringify(r.body)).not.toContain("provider down");
    } finally {
      failSends = false;
    }
  });
});

// ---------------------------------------------------------------------------
describe("legacy DELETE /teacher-profiles/:id is the secure suspension", () => {
  const del = (id: string, token: string, body?: unknown) => {
    const r = request(app.getHttpServer()).delete(`/teacher-profiles/${id}`).set("Authorization", `Bearer ${token}`);
    return body === undefined ? r : r.send(body as object);
  };
  async function withProfile(label: string, roleKeysFor: string[] = ["teacher"]) {
    const t = await makePerson(A.id, label, roleKeysFor);
    const profile = await withTenant(A.id, (db) => db.teacherProfile.create({ data: { schoolId: A.id, userId: t.id, staffNumber: `LD/${label}/${runId}` }, select: { id: true } }));
    return { ...t, profileId: profile.id };
  }

  it("suspends exactly like the lifecycle route: sessions, mobile, devices, fields, both audit rows, profile kept", async () => {
    const t = await withProfile("legacyok");
    const mobile = await createSession(A.id, t.id, { ipAddress: null, userAgent: null }, { clientType: "MOBILE", deviceId: `device-${runId}-legacy-0123456789`, deviceName: "Phone" });
    await withTenant(A.id, (db) => db.deviceToken.create({ data: { schoolId: A.id, principalType: "STAFF", userId: t.id, expoPushToken: `ExponentPushToken[${runId}-legacy]`, platform: "ANDROID" } }));
    expect((await probe(t.token)).status).toBe(200);
    const r = await del(t.profileId, A.admin.token, { reason: "Left the school", currentPassword: PASSWORD });
    expect(r.status).toBe(204);
    expect((await probe(t.token)).status).toBe(401);
    expect((await probe(mobile.rawToken)).status).toBe(401);
    expect(await scoped.deviceToken.count({ where: { userId: t.id } })).toBe(0);
    expect(await scoped.session.count({ where: { userId: t.id, revokedAt: null } })).toBe(0);
    expect(await scoped.user.findUnique({ where: { id: t.id } })).toMatchObject({ isActive: false, suspensionReason: "Left the school" });
    expect(await scoped.teacherProfile.findUnique({ where: { id: t.profileId } })).not.toBeNull();
    const [s] = await auditRows(A.id, "staff.suspend", t.id);
    expect(s.metadata).toMatchObject({ source: "teacher-profile-delete" });
    expect((await auditRows(A.id, "teacher-profile.delete", t.profileId)).length).toBe(1);
    expect((await api("get", `/${t.id}`, A.admin.token)).body.lifecycleState).toBe("SUSPENDED");
    expect((await del(t.profileId, A.admin.token, { reason: "Again", currentPassword: PASSWORD })).status).toBe(204); // idempotent like before
  });

  it("needs a reason and the administrator's password", async () => {
    const t = await withProfile("legacyneeds");
    expect((await del(t.profileId, A.admin.token)).body.error.code).toBe("REASON_REQUIRED");
    expect((await del(t.profileId, A.admin.token, { reason: "Left" })).body.error.code).toBe("REAUTHENTICATION_REQUIRED");
    expect((await del(t.profileId, A.admin.token, { reason: "Left", currentPassword: "wrong-wrong-1" })).body.error.code).toBe("REAUTHENTICATION_FAILED");
    expect((await scoped.user.findUnique({ where: { id: t.id } }))?.isActive).toBe(true);
  });

  it("enforces the authority model it used to skip: owners, yourself, administrators", async () => {
    const owner = await withProfile("legacyowner", ["owner"]);
    const adm = await withProfile("legacyadm", ["admin"]);
    const body = { reason: "Not allowed", currentPassword: PASSWORD };
    expect((await del(owner.profileId, A.admin.token, body)).body.error.code).toBe("PROTECTED_OWNER");
    expect((await del(adm.profileId, A.admin2.token, body)).body.error.code).toBe("ADMIN_OWNER_ONLY");
    expect((await del(adm.profileId, adm.token, body)).body.error.code).toBe("SELF");
    for (const p of [owner, adm]) expect((await scoped.user.findUnique({ where: { id: p.id } }))?.isActive).toBe(true);
  });

  it("is throttled with the same limiter", async () => {
    const actor = await makePerson(A.id, "legacythrottle", ["admin"]);
    const t = await withProfile("legacythrottled");
    for (let i = 0; i < 6; i++) await del(t.profileId, actor.token, { reason: "Left", currentPassword: "wrong-wrong-1" });
    expect((await del(t.profileId, actor.token, { reason: "Left", currentPassword: PASSWORD })).status).toBe(429);
  });

  it("stays closed to people without the permission", async () => {
    const t = await withProfile("legacyforbidden");
    expect((await del(t.profileId, A.teacher.token, { reason: "Left", currentPassword: PASSWORD })).status).toBe(403);
  });

  it("is school-scoped: another school's profile is not found", async () => {
    const t = await withProfile("legacyscope");
    expect((await del(t.profileId, B.admin.token, { reason: "Left", currentPassword: PASSWORD })).status).toBe(404);
  });
});
