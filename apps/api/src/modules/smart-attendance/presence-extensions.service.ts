import { randomBytes } from "node:crypto";

import { Injectable } from "@nestjs/common";
import { withTenant, type PresenceOfflineItem, type PrismaClient } from "@school-kit/db";
import {
  BaseError, ConflictError, ForbiddenError, NotFoundError,
  type PresenceDeviceProof, type PresenceEnrollDevice, type PresenceFeaturesInput, type PresenceLookupInput,
  type PresenceOfflineAck, type PresenceOfflineDecision, type PresenceSyncInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { lagosToday } from "../id-cards/id-cards.service.js";
import { attendanceIdentities, eventActors, noIdentity } from "./presence-read-identity.js";
import { foldVisits } from "./presence-engine.js";
import {
  SmartAttendanceService, actor, audit, authorize, credentialHash, ensureCapacity, identify,
  loadMobileCredential, lock, policyForScan, requireExtension, stationForScan, stream,
} from "./smart-attendance.service.js";

const HOUR = 3600_000;
const key = () => randomBytes(32).toString("base64url");

function acknowledge(item: Pick<PresenceOfflineItem, "id" | "status" | "reason">, replayed: boolean): PresenceOfflineAck {
  return { id: item.id, status: item.status as PresenceOfflineAck["status"], reason: item.reason, replayed };
}

async function deviceProof(db: PrismaClient, ctx: AuthContext, input: PresenceDeviceProof) {
  const device = await db.presenceDevice.findFirst({
    where: { schoolId: ctx.schoolId, id: input.deviceId, operatorId: ctx.userId, keyHash: credentialHash(input.deviceKey) },
  });
  if (!device) throw new ForbiddenError("PRESENCE_DEVICE_UNAVAILABLE", "This gate device is unavailable to you.");
  return device;
}

@Injectable()
export class PresenceExtensionsService {
  constructor(private readonly presence: SmartAttendanceService) {}

  async features(ctx: AuthContext, input?: PresenceFeaturesInput) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      const where = { schoolId: ctx.schoolId };
      if (input) {
        await db.presenceExtensions.upsert({ where, create: { ...where, ...input }, update: input });
        await audit(db, ctx, "presence.extensions.updated", ctx.schoolId, "presence_extensions", input);
      }
      const settings = (await db.presenceExtensions.findUnique({ where })) ?? { offline: false, mobile: false, schedules: false, notifications: false };
      return {
        offline: settings.offline, mobile: settings.mobile, schedules: settings.schedules, notifications: settings.notifications,
        platform: {
          offline: process.env.SMART_ATTENDANCE_OFFLINE === "true", mobile: process.env.SMART_ATTENDANCE_MOBILE === "true",
          schedules: process.env.SMART_ATTENDANCE_SCHEDULES === "true", notifications: process.env.SMART_ATTENDANCE_NOTIFICATIONS === "true",
        },
      };
    });
  }

  async devices(ctx: AuthContext, offset: number) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      return db.presenceDevice.findMany({ where: { schoolId: ctx.schoolId }, skip: offset, take: 50, orderBy: { id: "asc" },
        select: { id: true, stationId: true, operatorId: true, label: true, revokedAt: true, createdAt: true } });
    });
  }

  async enroll(ctx: AuthContext, input: PresenceEnrollDevice) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      await policyForScan(db, ctx.schoolId);
      await requireExtension(db, ctx.schoolId, "offline");
      const station = await db.presenceStation.findFirst({ where: { schoolId: ctx.schoolId, id: input.stationId, enabled: true } });
      if (!station) throw new NotFoundError("Enabled gate station not found.");
      const deviceKey = key();
      const device = await db.presenceDevice.create({ data: {
        schoolId: ctx.schoolId, stationId: input.stationId, operatorId: station.operatorId,
        label: input.label, keyHash: credentialHash(deviceKey),
      }, select: { id: true } });
      await audit(db, ctx, "presence.device.enrolled", device.id, "presence_device");
      return { deviceId: device.id, deviceKey };
    });
  }

  async revoke(ctx: AuthContext, id: string) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      await lock(db, ctx.schoolId, `device:${id}`);
      const result = await db.presenceDevice.updateMany({
        where: { schoolId: ctx.schoolId, id, revokedAt: null }, data: { revokedAt: new Date() },
      });
      if (result.count) await audit(db, ctx, "presence.device.revoked", id, "presence_device");
      return { revoked: result.count > 0 };
    });
  }

  async grant(ctx: AuthContext, input: PresenceDeviceProof) {
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      await policyForScan(db, ctx.schoolId);
      await requireExtension(db, ctx.schoolId, "offline");
      await lock(db, ctx.schoolId, `device:${input.deviceId}`);
      const device = await deviceProof(db, ctx, input);
      if (device.revokedAt) throw new ForbiddenError("PRESENCE_DEVICE_UNAVAILABLE", "This gate device was revoked.");
      await stationForScan(db, ctx, device.stationId);
      const station = await db.presenceStation.findUniqueOrThrow({
        where: { schoolId_id: { schoolId: ctx.schoolId, id: device.stationId } },
      });
      const startsAt = new Date();
      const active = await db.presenceDeviceGrant.findFirst({ where: {
        schoolId: ctx.schoolId, deviceId: device.id, sessionId: ctx.sessionId, direction: station.direction,
        expiresAt: { gt: startsAt },
      }, select: { id: true, startsAt: true, expiresAt: true } });
      // Do not re-anchor a monotonic clock to an older grant. The client can
      // continue using its existing grant until expiry.
      if (active) throw new ConflictError("PRESENCE_GRANT_ACTIVE", "Use the current device grant until it expires.");
      const grant = await db.presenceDeviceGrant.create({ data: {
        schoolId: ctx.schoolId, deviceId: device.id, sessionId: ctx.sessionId, direction: station.direction,
        startsAt, expiresAt: new Date(+startsAt + 8 * HOUR),
      }, select: { id: true, startsAt: true, expiresAt: true, direction: true } });
      return { ...grant, stationId: station.id, provisional: true as const };
    });
  }

  async sync(ctx: AuthContext, input: PresenceSyncInput): Promise<{ items: PresenceOfflineAck[] }> {
    // The preflight refuses a batch without proof or a grant belonging to the
    // operator's session. Per-item commits survive interruption and retries.
    await withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      const device = await deviceProof(db, ctx, input);
      const grant = await db.presenceDeviceGrant.findFirst({ where: {
        schoolId: ctx.schoolId, id: input.grantId, deviceId: device.id, sessionId: ctx.sessionId,
      } });
      if (!grant) throw new NotFoundError("Gate offline grant not found.");
    });
    const items: PresenceOfflineAck[] = [];
    for (const item of input.events) {
      const ack = await this.ingest(ctx, input, item).catch((error: unknown): PresenceOfflineAck => ({
        id: item.id, status: "RETRY", reason: error instanceof BaseError ? error.code : "SYNC_RETRY_REQUIRED", replayed: false,
      }));
      items.push(ack);
    }
    return { items };
  }

  private async ingest(ctx: AuthContext, input: PresenceSyncInput, item: PresenceSyncInput["events"][number]) {
    let cardId: string | null;
    try { cardId = await this.presence.schoolCard(ctx, item.credential); } catch (error) {
      if (!(error instanceof BaseError && error.code === "PRESENCE_CARD_INVALID")) throw error;
      cardId = null;
    }
    const fingerprint = credentialHash(JSON.stringify([input.grantId, item.direction, item.elapsedMs, item.deviceCapturedAt, item.credential]));
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      const policy = await db.presencePolicy.findUnique({ where: { schoolId: ctx.schoolId } });
      const offline = await requireExtension(db, ctx.schoolId, "offline").then(() => true, (error: unknown) => {
        if (error instanceof ForbiddenError) return false;
        throw error;
      });
      await lock(db, ctx.schoolId, `device:${input.deviceId}`);
      const device = await deviceProof(db, ctx, input);
      const grant = await db.presenceDeviceGrant.findFirstOrThrow({ where: {
        schoolId: ctx.schoolId, id: input.grantId, deviceId: device.id, sessionId: ctx.sessionId,
      } });
      const identity = { schoolId: ctx.schoolId, id: item.id };
      await lock(db, ctx.schoolId, `event:${item.id}`);
      const prior = await db.presenceOfflineItem.findUnique({ where: { schoolId_id: identity } });
      if (prior) return prior.fingerprint === fingerprint ? acknowledge(prior, true)
        : { id: item.id, status: "REJECTED" as const, reason: "EVENT_ID_CONFLICT", replayed: true };
      const station = await db.presenceStation.findFirst({ where: {
        schoolId: ctx.schoolId, id: device.stationId, operatorId: ctx.userId, enabled: true,
      } });
      const now = new Date();
      const capturedAt = new Date(+grant.startsAt + item.elapsedMs);
      let reason = "SUPERVISOR_REVIEW_REQUIRED";
      if (device.revokedAt) reason = "DEVICE_REVOKED";
      else if (!offline || !policy?.enabled || process.env.SMART_ATTENDANCE_ENABLED !== "true") reason = "CAPTURE_DISABLED";
      else if (!station || ![item.direction, "BOTH"].includes(station.direction) ||
               ![item.direction, "BOTH"].includes(grant.direction)) reason = "STATION_OR_DIRECTION_REVOKED";
      else if (capturedAt >= grant.expiresAt || +now - +grant.expiresAt > 48 * HOUR) reason = "GRANT_WINDOW";
      else if (capturedAt > now || Math.abs(+capturedAt - +new Date(item.deviceCapturedAt)) > 120_000) reason = "CLOCK_MISMATCH";
      else if (!cardId) reason = "CARD_INVALID";
      else {
        try {
          await identify(db, ctx.schoolId, cardId, lagosToday(capturedAt));
          await identify(db, ctx.schoolId, cardId, lagosToday(now));
        } catch (error) {
          if (!(error instanceof BaseError && error.code === "PRESENCE_CARD_INVALID")) throw error;
          reason = "CARD_INVALID";
        }
      }
      const status = reason === "SUPERVISOR_REVIEW_REQUIRED" ? "REVIEW" : "REJECTED";
      const row = await db.presenceOfflineItem.create({ data: {
        ...identity, grantId: grant.id, fingerprint, cardId, direction: item.direction,
        capturedAt, receivedAt: now, status, reason,
      } });
      return acknowledge(row, false);
    });
  }

  async reviews(ctx: AuthContext, offset: number, named = false, id?: string) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, "presence.review");
      const rows = await db.presenceOfflineItem.findMany({
        where: { schoolId: ctx.schoolId, id }, take: 50, skip: offset, orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        select: { id: true, grantId: true, cardId: true, direction: true, status: true, reason: true, decisionReason: true,
          capturedAt: true, receivedAt: true, reviewedAt: true, reviewerId: true,
          grant: { select: { device: { select: { label: true, stationId: true, operatorId: true } } } } },
      });
      if (!named) return rows;
      const cardIds = rows.flatMap((row) => row.cardId ? [row.cardId] : []);
      const cards = await db.idCard.findMany({
        where: { schoolId: ctx.schoolId, id: { in: cardIds } },
        select: { id: true, holderKind: true, studentId: true, userId: true },
      });
      const byId = new Map(cards.map((card) => [card.id, card]));
      const queries = rows.map((row) => {
        const card = row.cardId ? byId.get(row.cardId) : null;
        const holderId = card?.studentId ?? card?.userId;
        return card && holderId ? { holderId, holderKind: card.holderKind, schoolDay: lagosToday(row.capturedAt) } : null;
      });
      const identify = await attendanceIdentities(db, ctx.schoolId, queries.filter((holder) => holder !== null));
      const actors = await eventActors(db, ctx.schoolId, rows.flatMap((row) =>
        [row.grant.device.operatorId, ...(row.reviewerId ? [row.reviewerId] : [])]));
      return rows.map((row, i) => {
        const holder = queries[i];
        return { ...row, person: holder ? identify(holder) : noIdentity(),
          operatorDisplayName: actors.get(row.grant.device.operatorId) ?? null,
          reviewerDisplayName: row.reviewerId ? actors.get(row.reviewerId) ?? null : null };
      });
    });
  }

  async review(ctx: AuthContext, id: string, input: PresenceOfflineDecision) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, "presence.review");
      const policy = input.accept ? await policyForScan(db, ctx.schoolId) : null;
      if (policy) await requireExtension(db, ctx.schoolId, "offline");
      const identity = { schoolId: ctx.schoolId, id };
      const locator = await db.presenceOfflineItem.findUnique({
        where: { schoolId_id: identity }, select: { grant: { select: { deviceId: true } } },
      });
      if (!locator) throw new NotFoundError("Captured gate event not found.");
      // Keep the same device-before-event lock ordering as ingestion.
      await lock(db, ctx.schoolId, `device:${locator.grant.deviceId}`);
      await lock(db, ctx.schoolId, `event:${id}`);
      const item = await db.presenceOfflineItem.findUnique({ where: { schoolId_id: identity }, include: { grant: { include: { device: true } } } });
      if (!item) throw new NotFoundError("Captured gate event not found.");
      if (item.grant.device.operatorId === ctx.userId) throw new ForbiddenError("Another supervisor must review this capture.");
      if (item.status !== "REVIEW") {
        if (item.decisionReason === input.reason && item.reviewerId === ctx.userId &&
            item.status === (input.accept ? "ACCEPTED" : "REJECTED")) return acknowledge(item, true);
        throw new ConflictError("PRESENCE_REVIEW_FINAL", "This capture already has a final disposition.");
      }
      if (policy) {
        const { device } = item.grant;
        const [station] = await db.$queryRaw<{ direction: string }[]>`
          SELECT direction FROM presence_stations WHERE id = ${device.stationId} AND school_id = ${ctx.schoolId}
            AND operator_id = ${device.operatorId} AND enabled FOR SHARE`;
        if (device.revokedAt || !station || ![item.direction, "BOTH"].includes(station.direction)) {
          throw new ConflictError("PRESENCE_DEVICE_UNAVAILABLE", "Reject this capture because its device or station was revoked.");
        }
        const capturedDay = lagosToday(item.capturedAt);
        const { holderId, holderKind } = await identify(db, ctx.schoolId, item.cardId!, capturedDay);
        await identify(db, ctx.schoolId, item.cardId!, lagosToday());
        await lock(db, ctx.schoolId, `holder:${holderKind}:${holderId}`);
        const scope = { schoolId: ctx.schoolId, holderId, holderKind, schoolDay: new Date(capturedDay) };
        const events = await stream(db, scope);
        ensureCapacity(events);
        if (await db.presenceEvent.findUnique({ where: { schoolId_id: identity }, select: { id: true } })) {
          throw new ConflictError("PRESENCE_IDEMPOTENCY_CONFLICT", "This ID is already used by a gate event.");
        }
        const day = await db.presenceDay.findUnique({ where: { schoolId_holderKind_holderId_schoolDay: scope } });
        const version = day?.policyVersion ?? policy.version;
        const row = await db.presenceEvent.create({ data: {
          ...scope, id, actorId: device.operatorId, stationId: device.stationId, cardId: item.cardId,
          action: item.direction, outcome: "RECORDED", capturedAt: item.capturedAt, receivedAt: item.receivedAt, policyVersion: version,
        } });
        const replay = [...events, row].sort((a, b) => +a.capturedAt - +b.capturedAt || (a.ordinal < b.ordinal ? -1 : 1));
        if (foldVisits(replay).reviewRequired) {
          throw new ConflictError("PRESENCE_REVIEW_SEQUENCE", "Resolve the earlier capture or correct the conflicting gate history first.");
        }
        await this.presence.project(db, scope, replay, version, day?.arrivalCutoff ?? null);
      }
      const result = await db.presenceOfflineItem.update({ where: { schoolId_id: identity }, data: {
        status: input.accept ? "ACCEPTED" : "REJECTED", reviewerId: ctx.userId, reviewedAt: new Date(), decisionReason: input.reason,
      } });
      await audit(db, ctx, "presence.offline.decided", id, "presence_offline_item", input);
      return acknowledge(result, false);
    });
  }

  async mobileCredential(ctx: AuthContext) {
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      await policyForScan(db, ctx.schoolId);
      await requireExtension(db, ctx.schoolId, "mobile");
      const card = await db.idCard.findFirst({
        where: { schoolId: ctx.schoolId, userId: ctx.userId, status: "ACTIVE" },
        orderBy: [{ issuedAt: "desc" }, { id: "asc" }], select: { id: true },
      });
      if (!card) throw new NotFoundError("Active physical staff card required.");
      await identify(db, ctx.schoolId, card.id, lagosToday());
      await lock(db, ctx.schoolId, `mobile-issue:${ctx.userId}`);
      const now = new Date();
      await db.presenceMobileCredential.deleteMany({
        where: { schoolId: ctx.schoolId, userId: ctx.userId, expiresAt: { lt: new Date(+now - 48 * HOUR) } },
      });
      await db.presenceMobileCredential.updateMany({
        where: { schoolId: ctx.schoolId, userId: ctx.userId, expiresAt: { gt: now }, consumedBy: null },
        data: { expiresAt: now },
      });
      const credential = `sk-presence:v1:${key()}`;
      const expiresAt = new Date(+now + 45_000);
      await db.presenceMobileCredential.create({ data: {
        schoolId: ctx.schoolId, tokenHash: credentialHash(credential), cardId: card.id,
        userId: ctx.userId, sessionId: ctx.sessionId, expiresAt,
      } });
      return { credential, expiresAt };
    });
  }

  async mobileLookup(ctx: AuthContext, input: PresenceLookupInput) {
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      await policyForScan(db, ctx.schoolId);
      await stationForScan(db, ctx, input.stationId);
      const card = await loadMobileCredential(db, ctx, input.credential);
      const { displayName, holderKind } = await identify(db, ctx.schoolId, card.cardId, lagosToday());
      await audit(db, ctx, "presence.mobile.looked_up", input.stationId, "presence_station");
      return { displayName, holderKind };
    });
  }
}
