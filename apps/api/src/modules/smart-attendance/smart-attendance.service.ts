import { createHash } from "node:crypto";

import { Injectable } from "@nestjs/common";
import { withTenant, type PresenceDay, type PresenceEvent, type Prisma, type PrismaClient } from "@school-kit/db";
import {
  BaseError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError,
  type PresenceAccessDto, type PresenceClassroomArmDto, type PresenceClassroomDto,
  type PresenceCorrectionInput, type PresenceDayDto, type PresenceDayQuery,
  type PresenceEventDto, type PresenceEventQuery, type PresenceIdentityDto, type PresenceLookupInput,
  type PresencePolicyDto, type PresencePolicyInput, type PresenceScanInput, type PresenceStationDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { portalBaseUrl } from "../../common/portal-url.js";
import { resolveSchoolCode } from "../../common/slug/school-code.js";
import {
  fullName, loadRoster, parseIsoDate, resolveTermForDate,
} from "../attendance/shared/attendance-shared.util.js";
import { readIdCardToken } from "../id-cards/id-card-token.js";
import { lagosToday } from "../id-cards/id-cards.service.js";
import { getTeacherScope } from "../teacher-scope/teacher-scope.helper.js";
import { attendanceIdentities, eventActors } from "./presence-read-identity.js";
import { foldVisits, lateMinutes } from "./presence-engine.js";
import { scheduledDay } from "./presence-schedule.js";

const MAX_VISIT_EVENTS = 1000;
const defaults = {
  enabled: false, version: 0, weekdays: [1, 2, 3, 4, 5], studentArrival: 480, staffArrival: 450, graceMinutes: 0,
};

const platformEnabled = () => process.env.SMART_ATTENDANCE_ENABLED === "true";
class InvalidPresenceCardError extends BaseError {
  readonly code = "PRESENCE_CARD_INVALID";
  readonly httpStatus = 404;

  constructor() {
    super("This card is not valid for gate attendance.");
  }
}
export const eventDto = ({ id, holderKind, holderId, actorId, stationId, referenceId, action, outcome, reason, schoolDay, capturedAt, receivedAt, policyVersion }: PresenceEvent): PresenceEventDto => ({
  id, holderKind: holderKind as PresenceEventDto["holderKind"], holderId, actorId, stationId, referenceId,
  action: action as PresenceEventDto["action"], outcome: outcome as PresenceEventDto["outcome"],
  reason: reason as PresenceEventDto["reason"], schoolDay: schoolDay.toISOString().slice(0, 10),
  capturedAt: capturedAt.toISOString(), receivedAt: receivedAt.toISOString(), policyVersion,
});

/** Parse a physical card credential (raw signed code or its portal /id URL)
 *  without judging it. Null means malformed or forged; lifecycle and school
 *  checks are the caller's, so classroom confirmation can name the exact
 *  failure while the gate keeps its deliberately opaque answer. */
export function parseCardCredential(credential: string) {
  const prefix = `${portalBaseUrl().replace(/\/$/, "")}/id/`;
  const raw = credential.startsWith(prefix) ? credential.slice(prefix.length) : credential;
  if (!/^[a-z0-9-]{1,80}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{22}$/.test(raw)) return null;
  return readIdCardToken(raw);
}

function taggedCard(credential: string) {
  const card = parseCardCredential(credential);
  if (!card) throw new InvalidPresenceCardError();
  return card;
}

export async function lock(db: PrismaClient, schoolId: string, resource: string) {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`presence:${schoolId}:${resource}`}, 0))`;
}

export async function actor(db: PrismaClient, ctx: AuthContext) {
  const [school] = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM schools WHERE id = ${ctx.schoolId} AND status = 'ACTIVE'
      AND suspended_at IS NULL AND deletion_started_at IS NULL FOR SHARE`;
  if (!school) throw new ForbiddenError("PRESENCE_SCHOOL_UNAVAILABLE", "Gate attendance is unavailable for this school.");
  const [user] = await db.$queryRaw<{ is_active: boolean }[]>`
    SELECT is_active FROM users WHERE school_id = ${ctx.schoolId} AND id = ${ctx.userId} FOR SHARE`;
  if (!user?.is_active) throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
  const [session] = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM sessions WHERE id = ${ctx.sessionId} AND user_id = ${ctx.userId}
      AND revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP FOR SHARE`;
  if (!session) throw new UnauthorizedError("INVALID_SESSION", "Session is invalid or has been revoked.");
}

export async function authorize(db: PrismaClient, ctx: AuthContext, permission?: "presence.read" | "presence.review" | "presence.export") {
  await actor(db, ctx);
  const grants = await db.userRole.findMany({
    where: { userId: ctx.userId, role: { OR: [{ schoolId: ctx.schoolId }, { schoolId: null }] } },
    select: { role: { select: { key: true, isSystem: true, permissions: true } } },
  });
  if (!grants.some(({ role }) => (role.isSystem && (role.key === "owner" || role.key === "admin")) ||
    (permission && Array.isArray(role.permissions) && role.permissions.includes(permission)))) {
    throw new ForbiddenError("You do not have access to this gate attendance operation.");
  }
}

/** The caller's presence capabilities, resolved server-side. Owner/admin is
 *  the system role, exactly as authorize() treats it; a custom role that
 *  merely shares the name earns nothing here either. */
export async function presenceGrants(db: PrismaClient, ctx: AuthContext) {
  const grants = await db.userRole.findMany({
    where: { userId: ctx.userId, role: { OR: [{ schoolId: ctx.schoolId }, { schoolId: null }] } },
    select: { role: { select: { key: true, isSystem: true, permissions: true } } },
  });
  const administer = grants.some(({ role }) => role.isSystem && (role.key === "owner" || role.key === "admin"));
  const can = (permission: string) => administer ||
    grants.some(({ role }) => Array.isArray(role.permissions) && role.permissions.includes(permission));
  return {
    administer,
    overview: can("presence.read"),
    review: can("presence.review"),
    export: can("presence.export"),
  };
}

export async function policyForScan(db: PrismaClient, schoolId: string) {
  if (!platformEnabled()) throw new ForbiddenError("PRESENCE_DISABLED", "Smart Attendance is disabled.");
  const locked = await db.$queryRaw<{ enabled: boolean }[]>`
    SELECT enabled FROM presence_policies WHERE school_id = ${schoolId} FOR SHARE`;
  if (!locked[0]?.enabled) throw new ForbiddenError("PRESENCE_DISABLED", "Smart Attendance is disabled.");
  return db.presencePolicy.findUniqueOrThrow({ where: { schoolId } });
}

export async function stationForScan(db: PrismaClient, ctx: AuthContext, id: string, direction?: string) {
  const [station] = await db.$queryRaw<{ direction: string }[]>`
    SELECT direction FROM presence_stations WHERE school_id = ${ctx.schoolId} AND id = ${id}
      AND operator_id = ${ctx.userId} AND enabled FOR SHARE`;
  if (!station) throw new ForbiddenError("PRESENCE_STATION_UNAVAILABLE", "This scanner station is unavailable to you.");
  if (direction && station.direction !== "BOTH" && station.direction !== direction) {
    throw new ConflictError("PRESENCE_DIRECTION", "This scanner station does not accept that direction.");
  }
}

export async function identify(db: PrismaClient, schoolId: string, cardId: string, day: string) {
  // Hold a shared lock while accepting a scan, so cancellation or holder
  // deactivation serializes with it. The authenticated school remains fixed.
  const [card] = await db.$queryRaw<{
    student_id: string | null; user_id: string | null; holder_kind: "STUDENT" | "STAFF";
  }[]>`
    SELECT c.student_id, c.user_id, c.holder_kind FROM id_cards c
    JOIN academic_years y ON y.school_id = c.school_id AND y.id = c.academic_year_id
    WHERE c.school_id = ${schoolId} AND c.id = ${cardId} AND c.status = 'ACTIVE'
      AND CAST(${day} AS date) BETWEEN y.start_date AND y.end_date
    FOR SHARE OF c, y`;
  if (!card) throw new InvalidPresenceCardError();
  if (card.student_id) {
    const [holder] = await db.$queryRaw<{ first_name: string; last_name: string }[]>`
      SELECT first_name, last_name FROM students WHERE school_id = ${schoolId} AND id = ${card.student_id}
      AND status = 'ACTIVE' FOR SHARE`;
    if (!holder) throw new InvalidPresenceCardError();
    return { holderKind: card.holder_kind, holderId: card.student_id, displayName: `${holder.first_name} ${holder.last_name}` };
  }
  const [holder] = await db.$queryRaw<{ first_name: string; last_name: string }[]>`
    SELECT first_name, last_name FROM users WHERE school_id = ${schoolId} AND id = ${card.user_id}
    AND is_active FOR SHARE`;
  if (!card.user_id || !holder) throw new InvalidPresenceCardError();
  return { holderKind: card.holder_kind, holderId: card.user_id, displayName: `${holder.first_name} ${holder.last_name}` };
}

export async function audit(db: PrismaClient, ctx: AuthContext, action: string, entityId: string, entityType: string, metadata?: Prisma.InputJsonObject) {
  await db.auditLog.create({ data: {
    schoolId: ctx.schoolId, userId: ctx.userId, action, entityId, entityType, metadata,
  } });
}

export const stream = (db: PrismaClient, where: Pick<PresenceDay, "schoolId" | "holderId" | "holderKind" | "schoolDay">) =>
  db.presenceEvent.findMany({
    where: { ...where, outcome: { in: ["RECORDED", "CORRECTED"] } },
    orderBy: [{ capturedAt: "asc" }, { ordinal: "asc" }], take: MAX_VISIT_EVENTS + 1,
  });

export function ensureCapacity(events: PresenceEvent[]) {
  if (events.length >= MAX_VISIT_EVENTS) throw new ConflictError("PRESENCE_DAY_LIMIT", "This gate history has reached its daily event limit.");
}

@Injectable()
export class SmartAttendanceService {
  async policy(ctx: AuthContext): Promise<PresencePolicyDto> {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, "presence.read");
      const row = await db.presencePolicy.findUnique({ where: { schoolId: ctx.schoolId } });
      return this.policyDto(row ?? defaults);
    });
  }

  async configure(ctx: AuthContext, input: PresencePolicyInput): Promise<PresencePolicyDto> {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      await lock(db, ctx.schoolId, "policy");
      const { expectedVersion, ...fields } = input;
      const where = { schoolId: ctx.schoolId };
      const existing = await db.presencePolicy.findUnique({ where });
      if ((existing?.version ?? 0) !== expectedVersion) {
        throw new ConflictError("PRESENCE_POLICY_CHANGED", "Reload the school policy before saving.");
      }
      const data = { ...fields, version: expectedVersion + 1 };
      const row = await db.presencePolicy.upsert({ where, create: { ...where, ...data }, update: data });
      await audit(db, ctx, "presence.policy.updated", ctx.schoolId, "presence_policy", data);
      return this.policyDto(row);
    });
  }

  private policyDto(row: Omit<PresencePolicyDto, "timezone" | "platformEnabled" | "offlineEnabled">): PresencePolicyDto {
    const { enabled, version, weekdays, studentArrival, staffArrival, graceMinutes } = row;
    return { enabled, version, weekdays, studentArrival, staffArrival, graceMinutes, platformEnabled: platformEnabled(),
      timezone: "Africa/Lagos", offlineEnabled: false };
  }

  async stations(ctx: AuthContext, mine: boolean, limit: number, offset: number): Promise<PresenceStationDto[]> {
    return withTenant(ctx.schoolId, async (db) => {
      if (mine) await actor(db, ctx);
      else await authorize(db, ctx);
      const stations = await db.presenceStation.findMany({
        where: { schoolId: ctx.schoolId, ...(mine ? { operatorId: ctx.userId, enabled: true } : {}) },
        select: { id: true, name: true, enabled: true, operatorId: true, direction: true },
        orderBy: [{ name: "asc" }, { id: "asc" }], skip: offset, take: limit,
      });
      return stations.map((row) => ({ ...row, direction: row.direction as PresenceStationDto["direction"] }));
    });
  }

  /** Phase 1 access discovery: what this person may open, decided here and
   *  nowhere else. Gate scanning follows the station assignment alone — a
   *  teacher or admin without one gets an empty gateStations list. Classroom
   *  arms are the form teacher's assigned arms; owner/admin get every active
   *  arm for school-wide oversight. */
  async access(ctx: AuthContext): Promise<PresenceAccessDto> {
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      const grants = await presenceGrants(db, ctx);
      const [stations, arms, policy] = await Promise.all([
        db.presenceStation.findMany({
          where: { schoolId: ctx.schoolId, operatorId: ctx.userId, enabled: true },
          select: { id: true, name: true, enabled: true, operatorId: true, direction: true },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        }),
        db.classArm.findMany({
          where: {
            schoolId: ctx.schoolId, isActive: true,
            ...(grants.administer ? {} : { classTeacherId: ctx.userId }),
          },
          select: { id: true, name: true, classLevel: { select: { name: true } } },
          orderBy: [{ classLevel: { name: "asc" } }, { name: "asc" }, { id: "asc" }],
          take: 500,
        }),
        db.presencePolicy.findUnique({ where: { schoolId: ctx.schoolId }, select: { enabled: true } }),
      ]);
      return {
        ...grants,
        gateStations: stations.map((row) => ({ ...row, direction: row.direction as PresenceStationDto["direction"] })),
        classroomArms: arms.map((arm): PresenceClassroomArmDto => ({
          id: arm.id, name: arm.name, classLevelName: arm.classLevel.name,
        })),
        enabled: policy?.enabled ?? false,
        platformEnabled: platformEnabled(),
      };
    });
  }

  /** One arm's classroom confirmation view for a day: the register mark and
   *  the gate record side by side, never merged into one another. Only the
   *  arm's form teacher (or owner/admin) may open it — mirroring the daily
   *  register gate: a subject teacher of the arm gets 403, anyone else 404
   *  so the arm stays invisible to them. presence.read alone earns nothing
   *  here; gate oversight and classroom confirmation are separate grants. */
  async classroom(ctx: AuthContext, classArmId: string, day?: string): Promise<PresenceClassroomDto> {
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      const arm = await db.classArm.findFirst({
        where: { id: classArmId, schoolId: ctx.schoolId, isActive: true },
        select: { id: true, name: true, classTeacherId: true, classLevel: { select: { name: true } } },
      });
      if (!arm) throw new NotFoundError("Class arm not found.");
      const grants = await presenceGrants(db, ctx);
      if (!grants.administer && arm.classTeacherId !== ctx.userId) {
        const scope = await getTeacherScope(db, ctx.userId);
        if (scope.classArms.some((a) => a.id === classArmId)) {
          throw new ForbiddenError("Only the form teacher can open classroom confirmation for this class.");
        }
        throw new NotFoundError("Class arm not found.");
      }

      const date = day ?? lagosToday();
      const dateObj = parseIsoDate(date);
      const term = await resolveTermForDate(db, dateObj);
      const roster = await loadRoster(db, classArmId, term.id, dateObj);
      const studentIds = roster.map((s) => s.id);
      const [marks, gateDays, policy] = await Promise.all([
        db.attendanceRecord.findMany({
          where: { schoolId: ctx.schoolId, classArmId, date: dateObj },
          select: { studentId: true, status: true, source: true, markedBy: true, markedAt: true },
        }),
        db.presenceDay.findMany({
          where: { schoolId: ctx.schoolId, holderKind: "STUDENT", holderId: { in: studentIds }, schoolDay: dateObj },
        }),
        db.presencePolicy.findUnique({ where: { schoolId: ctx.schoolId }, select: { enabled: true } }),
      ]);
      const markerIds = [...new Set(marks.map((m) => m.markedBy))];
      const markers = markerIds.length === 0 ? [] : await db.user.findMany({
        where: { schoolId: ctx.schoolId, id: { in: markerIds } },
        select: { id: true, firstName: true, lastName: true },
      });
      const markerName = new Map(markers.map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
      const markByStudent = new Map(marks.map((m) => [m.studentId, m]));
      const gateByStudent = new Map(gateDays.map((g) => [g.holderId, g]));

      return {
        day: date,
        termId: term.id,
        enabled: policy?.enabled ?? false,
        platformEnabled: platformEnabled(),
        classArm: { id: arm.id, name: arm.name, classLevelName: arm.classLevel.name },
        students: roster.map((s) => {
          const mark = markByStudent.get(s.id);
          const gate = gateByStudent.get(s.id);
          return {
            studentId: s.id,
            displayName: fullName(s),
            admissionNumber: s.admissionNumber,
            classroomStatus: mark?.status ?? null,
            confirmationSource: mark?.source ?? null,
            confirmedByName: mark ? markerName.get(mark.markedBy) ?? null : null,
            confirmedAt: mark?.markedAt.toISOString() ?? null,
            gateArrivedAt: gate?.firstIn?.toISOString() ?? null,
            gateLateMinutes: gate ? lateMinutes(gate) : null,
          };
        }),
      };
    });
  }

  async saveStation(ctx: AuthContext, input: PresenceStationDto): Promise<PresenceStationDto> {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      const { id, ...data } = input;
      const operator = await db.user.findFirst({ where: { id: data.operatorId, schoolId: ctx.schoolId }, select: { isActive: true } });
      if (!operator || (data.enabled && !operator.isActive)) throw new NotFoundError("Station operator not found.");
      const key = { schoolId: ctx.schoolId, id };
      await db.presenceStation.upsert({ where: { schoolId_id: key }, create: { ...key, ...data }, update: data });
      await audit(db, ctx, "presence.station.updated", id, "presence_station", { enabled: data.enabled, operatorId: data.operatorId, direction: data.direction });
      return input;
    });
  }

  async schoolCard(ctx: AuthContext, credential: string) {
    const card = taggedCard(credential);
    if ((await resolveSchoolCode(card.slug))?.schoolId !== ctx.schoolId) throw new InvalidPresenceCardError();
    return card.cardId;
  }

  async lookup(ctx: AuthContext, input: PresenceLookupInput): Promise<PresenceIdentityDto> {
    const cardId = await this.schoolCard(ctx, input.credential);
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      await policyForScan(db, ctx.schoolId);
      await stationForScan(db, ctx, input.stationId);
      const { displayName, holderKind } = await identify(db, ctx.schoolId, cardId, lagosToday());
      await audit(db, ctx, "presence.card.looked_up", input.stationId, "presence_station");
      return { displayName, holderKind };
    });
  }

  async scan(ctx: AuthContext, input: PresenceScanInput, mobile = false): Promise<{ event: PresenceEventDto; replayed: boolean }> {
    const physicalCardId = mobile ? null : await this.schoolCard(ctx, input.credential);
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      const policy = await policyForScan(db, ctx.schoolId);
      await stationForScan(db, ctx, input.stationId, input.direction);
      const key = { schoolId: ctx.schoolId, id: input.id };
      await lock(db, ctx.schoolId, `event:${input.id}`);
      const mobileCard = mobile ? await loadMobileCredential(db, ctx, input.credential, input.id) : null;
      const cardId = mobileCard?.cardId ?? physicalCardId!;
      const prior = await db.presenceEvent.findUnique({ where: { schoolId_id: key } });
      if (prior) {
        if ((mobileCard && mobileCard.consumedBy !== input.id) || prior.actorId !== ctx.userId || prior.cardId !== cardId || prior.stationId !== input.stationId || prior.action !== input.direction) {
          throw new ConflictError("PRESENCE_IDEMPOTENCY_CONFLICT", "This request ID belongs to another gate operation.");
        }
        return { event: eventDto(prior), replayed: true };
      }
      const day = lagosToday();
      const { holderId, holderKind } = await identify(db, ctx.schoolId, cardId, day);
      await lock(db, ctx.schoolId, `holder:${holderKind}:${holderId}`);
      const now = new Date();
      if (lagosToday(now) !== day) throw new ConflictError("PRESENCE_DAY_CHANGED", "Scan the card again for the new school day.");
      let schoolDay = new Date(day);
      const extended = holderKind === "STAFF" && await extensionEnabled(db, ctx.schoolId, "schedules");
      let shift: Awaited<ReturnType<typeof scheduledDay>> = null;
      if (extended) {
        const openShift = await db.presenceDay.findFirst({
          where: { schoolId: ctx.schoolId, holderId, holderKind, openSince: { not: null }, shiftCloseUntil: { gte: now } },
          orderBy: { schoolDay: "desc" },
        });
        if (openShift) schoolDay = openShift.schoolDay;
        else if (input.direction === "IN") {
          shift = await scheduledDay(db, ctx.schoolId, holderId, now);
          if (shift) schoolDay = shift.day;
        }
      }
      const scope = { schoolId: ctx.schoolId, holderId, holderKind, schoolDay };
      const projection = await db.presenceDay.findUnique({ where: { schoolId_holderKind_holderId_schoolDay: scope } });
      const open = !!projection?.openSince;
      const action = input.direction;
      const outcome = action === "IN" && open ? "ALREADY_IN" : action === "OUT" && !open ? "NO_OPEN_VISIT" : "RECORDED";
      const events = outcome === "RECORDED" ? await stream(db, scope) : [];
      if (outcome === "RECORDED") {
        ensureCapacity(events);
        const last = events.at(-1);
        if (last && last.capturedAt > now) {
          throw new ConflictError("PRESENCE_CLOCK_REGRESSION", "The gate clock moved backwards. Contact your administrator before retrying.");
        }
      }
      const version = projection?.policyVersion ?? policy.version;
      const row = await db.presenceEvent.create({
        data: { ...scope, id: input.id, actorId: ctx.userId, stationId: input.stationId, cardId,
          action, outcome, capturedAt: now, receivedAt: now, policyVersion: version },
      });
      if (mobileCard) {
        const claim = await db.presenceMobileCredential.updateMany({
          where: { schoolId: ctx.schoolId, tokenHash: mobileCard.tokenHash, consumedBy: null, expiresAt: { gt: new Date() } },
          data: { consumedBy: input.id },
        });
        if (claim.count !== 1) throw new InvalidPresenceCardError();
      }
      if (outcome === "RECORDED") {
        const weekday = scope.schoolDay.getUTCDay() || 7;
        const holiday = !projection && policy.weekdays.includes(weekday) && await db.schoolEvent.findFirst({
          where: { schoolId: ctx.schoolId, category: { in: ["HOLIDAY", "BREAK"] },
            startDate: { lte: scope.schoolDay }, endDate: { gte: scope.schoolDay } }, select: { id: true },
        });
        const cutoff = projection ? projection.arrivalCutoff
          : shift ? shift.arrivalCutoff : policy.weekdays.includes(weekday) && !holiday
            ? (holderKind === "STAFF" ? policy.staffArrival : policy.studentArrival) + policy.graceMinutes : null;
        await this.project(db, scope, [...events, row], version, cutoff, shift ? {
          shiftEnd: shift.shiftEnd, shiftCloseUntil: shift.shiftCloseUntil, departureGraceMinutes: shift.departureGraceMinutes,
        } : undefined);
      }
      return { event: eventDto(row), replayed: false };
    });
  }

  async correct(ctx: AuthContext, referenceId: string, input: PresenceCorrectionInput): Promise<{ event: PresenceEventDto; replayed: boolean }> {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, "presence.review");
      await policyForScan(db, ctx.schoolId);
      await lock(db, ctx.schoolId, `event:${input.id}`);
      const key = { schoolId: ctx.schoolId, id: input.id };
      const prior = await db.presenceEvent.findUnique({ where: { schoolId_id: key } });
      if (prior) {
        if (prior.actorId !== ctx.userId || prior.referenceId !== referenceId || prior.action !== input.action ||
            prior.reason !== input.reason || (input.capturedAt && +prior.capturedAt !== +new Date(input.capturedAt))) {
          throw new ConflictError("PRESENCE_IDEMPOTENCY_CONFLICT", "This request ID belongs to another gate operation.");
        }
        return { event: eventDto(prior), replayed: true };
      }
      const reference = await db.presenceEvent.findUnique({ where: { schoolId_id: { schoolId: ctx.schoolId, id: referenceId } } });
      if (!reference || reference.action === "VOID") throw new NotFoundError("Gate event not found.");
      const { holderId, holderKind, schoolDay } = reference;
      await lock(db, ctx.schoolId, `holder:${holderKind}:${holderId}`);
      const scope = { schoolId: ctx.schoolId, holderId, holderKind, schoolDay };
      const events = await stream(db, scope);
      ensureCapacity(events);
      if (input.action === "VOID" && (!events.some((e) => e.id === referenceId) || events.some((e) => e.action === "VOID" && e.referenceId === referenceId))) {
        throw new ConflictError("PRESENCE_VOID_UNAVAILABLE", "This event cannot be voided.");
      }
      const now = new Date();
      const capturedAt = input.capturedAt ? new Date(input.capturedAt) : reference.capturedAt;
      const day = await db.presenceDay.findUnique({ where: { schoolId_holderKind_holderId_schoolDay: scope } });
      const scheduledTime = day?.shiftCloseUntil && capturedAt <= day.shiftCloseUntil &&
        +capturedAt >= +schoolDay - 3 * 3600_000;
      if (capturedAt > now || (!scheduledTime && lagosToday(capturedAt) !== schoolDay.toISOString().slice(0, 10))) {
        throw new ValidationError("PRESENCE_CORRECTION_TIME", "The correction must be within the original school day and cannot be in the future.");
      }
      const version = day?.policyVersion ?? reference.policyVersion;
      const row = await db.presenceEvent.create({
        data: { ...scope, id: input.id, actorId: ctx.userId, referenceId,
          action: input.action, outcome: "CORRECTED", reason: input.reason, capturedAt, receivedAt: now, policyVersion: version },
      });
      const updated = [...events, row].sort((a, b) => +a.capturedAt - +b.capturedAt || (a.ordinal < b.ordinal ? -1 : 1));
      await this.project(db, scope, updated, version, day?.arrivalCutoff ?? null);
      await audit(db, ctx, "presence.event.corrected", row.id, "presence_event");
      return { event: eventDto(row), replayed: false };
    });
  }

  async project(db: PrismaClient, scope: Pick<PresenceDay, "schoolId" | "holderId" | "holderKind" | "schoolDay">,
    events: PresenceEvent[], policyVersion: number, arrivalCutoff: number | null,
    shift?: Pick<PresenceDay, "shiftEnd" | "shiftCloseUntil" | "departureGraceMinutes">) {
    const facts = foldVisits(events);
    await db.presenceDay.upsert({
      where: { schoolId_holderKind_holderId_schoolDay: scope },
      create: { ...scope, ...facts, policyVersion, arrivalCutoff, ...shift }, update: facts,
    });
  }

  async days(ctx: AuthContext, query: PresenceDayQuery, named = false) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, "presence.read");
      const rows = await db.presenceDay.findMany({
        where: { schoolId: ctx.schoolId, schoolDay: new Date(query.day), holderId: query.holderId, holderKind: query.kind },
        orderBy: [{ holderKind: "asc" }, { holderId: "asc" }], skip: query.offset, take: query.limit + 1,
      });
      const data = rows.slice(0, query.limit).map(dayDto);
      const identify = named ? await attendanceIdentities(db, ctx.schoolId, data) : null;
      return { hasMore: rows.length > query.limit, data: identify ? data.map((row) => ({ ...row, person: identify(row) })) : data };
    });
  }

  async events(ctx: AuthContext, query: PresenceEventQuery, exportPage = false, named = false) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, exportPage ? "presence.export" : "presence.read");
      const rows = await db.presenceEvent.findMany({
        where: { schoolId: ctx.schoolId, schoolDay: new Date(query.day), holderId: query.holderId,
          holderKind: query.kind, stationId: query.stationId, outcome: query.outcome },
        orderBy: { ordinal: "asc" }, skip: query.offset, take: query.limit + 1,
      });
      if (exportPage) await audit(db, ctx, "presence.events.exported", ctx.schoolId, "presence_event");
      const data = rows.slice(0, query.limit).map(eventDto);
      if (!named) return { hasMore: rows.length > query.limit, data };
      const identify = await attendanceIdentities(db, ctx.schoolId, data);
      const actors = await eventActors(db, ctx.schoolId, data.map((row) => row.actorId));
      return { hasMore: rows.length > query.limit,
        data: data.map((row) => ({ ...row, person: identify(row), actorDisplayName: actors.get(row.actorId) ?? null })) };

    });
  }
}

export const credentialHash = (value: string) => createHash("sha256").update(value).digest("hex");
export type ExtensionFeature = "mobile" | "offline" | "schedules" | "notifications";

export async function extensionEnabled(db: PrismaClient, schoolId: string, feature: ExtensionFeature) {
  if (process.env[`SMART_ATTENDANCE_${feature.toUpperCase()}`] !== "true") return false;
  const [settings] = await db.$queryRaw<{ mobile: boolean; offline: boolean; schedules: boolean; notifications: boolean }[]>`
    SELECT mobile, offline, schedules, notifications FROM presence_extensions WHERE school_id = ${schoolId} FOR SHARE`;
  return settings?.[feature] === true;
}

export async function requireExtension(db: PrismaClient, schoolId: string, feature: ExtensionFeature) {
  if (!(await extensionEnabled(db, schoolId, feature))) {
    throw new ForbiddenError("PRESENCE_EXTENSION_DISABLED", "This gate capability is disabled.");
  }
}

export async function loadMobileCredential(db: PrismaClient, ctx: AuthContext, credential: string, replayId?: string) {
  await requireExtension(db, ctx.schoolId, "mobile");
  const tokenHash = credentialHash(credential);
  await lock(db, ctx.schoolId, `mobile:${tokenHash}`);
  const row = await db.presenceMobileCredential.findUnique({
    where: { schoolId_tokenHash: { schoolId: ctx.schoolId, tokenHash } },
  });
  if (!row || row.userId === ctx.userId ||
      (row.consumedBy ? row.consumedBy !== replayId : row.expiresAt <= new Date())) {
    throw new InvalidPresenceCardError();
  }
  if (!row.consumedBy) {
    const session = await db.session.findFirst({
      where: { id: row.sessionId, userId: row.userId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (!session) throw new InvalidPresenceCardError();
  }
  return row;
}

export function dayDto(row: PresenceDay): PresenceDayDto {
  const schoolDay = row.schoolDay.toISOString().slice(0, 10);
  return {
    holderId: row.holderId, holderKind: row.holderKind as PresenceDayDto["holderKind"], schoolDay,
    firstIn: row.firstIn?.toISOString() ?? null, lastOut: row.lastOut?.toISOString() ?? null,
    openSince: row.openSince?.toISOString() ?? null, completedMinutes: row.completedMinutes,
    lateMinutes: lateMinutes(row), missingCheckout: !!row.openSince &&
      (row.shiftCloseUntil ? row.shiftCloseUntil < new Date() : schoolDay < lagosToday()),
    reviewRequired: row.reviewRequired, policyVersion: row.policyVersion,
  };
}
