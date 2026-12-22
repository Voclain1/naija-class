import { z } from "zod";
import { presenceDirection, presenceEventsQuery, presenceScanSchema } from "./index.js";

const id = z.string().uuid().transform((value) => value.toLowerCase());
const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const reason = z.enum(["SUPERVISOR_REGISTER", "VERIFIED_STATION_LOG", "INSUFFICIENT_EVIDENCE", "INCORRECT_CAPTURE"]);
export const presenceFeaturesInput = z.object({
  offline: z.boolean(), mobile: z.boolean(), schedules: z.boolean(), notifications: z.boolean(),
}).strict();
export const presenceEnrollDevice = z.object({
  stationId: id, label: z.string().trim().min(1).max(80),
}).strict();
export const presenceDeviceProof = z.object({ deviceId: id, deviceKey: key }).strict();
export const presenceSyncInput = presenceDeviceProof.extend({
  grantId: id,
  events: z.array(z.object({
    id, direction: presenceDirection, credential: z.string().min(1).max(512),
    elapsedMs: z.number().int().min(0).max(48 * 3600_000),
    deviceCapturedAt: z.string().datetime(), identityConfirmed: z.literal(true),
  }).strict()).min(1).max(25).refine((items) => new Set(items.map((item) => item.id)).size === items.length),
}).strict();
export const presenceOfflineDecision = z.object({
  accept: z.boolean(), reason,
}).strict().refine((input) => input.accept === ["SUPERVISOR_REGISTER", "VERIFIED_STATION_LOG"].includes(input.reason));
export const presenceMobileScan = presenceScanSchema.extend({
  credential: z.string().regex(/^sk-presence:v1:[A-Za-z0-9_-]{43}$/),
}).strict();
export const presenceMobileLookup = presenceMobileScan.pick({ stationId: true, credential: true });
export const presenceScheduleInput = z.object({
  id, staffId: id.nullable(), roleId: id.nullable(), priority: z.number().int().min(0).max(1000),
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).refine((days) => new Set(days).size === days.length),
  startMinute: z.number().int().min(0).max(1439), durationMinutes: z.number().int().min(30).max(960),
  graceMinutes: z.number().int().min(0).max(120), departureGraceMinutes: z.number().int().min(0).max(120),
  enabled: z.boolean(),
}).strict().refine((rule) => !rule.staffId || !rule.roleId).refine((rule) => rule.graceMinutes < rule.durationMinutes);
export const presenceCalendarInput = z.object({ day: z.string().date(), working: z.boolean(), reason }).strict();
export const presenceReportFields = presenceEventsQuery.pick({ limit: true, offset: true, kind: true, holderId: true }).extend({
  from: z.string().date(), to: z.string().date(),
  classArmId: id.optional(), classLevelId: id.optional(), roleId: id.optional(),
  department: z.string().trim().min(1).max(100).optional(), exceptionsOnly: z.boolean().optional(),
}).strict();

export function validPresenceReportScope(q: Omit<z.infer<typeof presenceReportFields>, "limit" | "offset">) {
  const range = +new Date(q.to) - +new Date(q.from);
  return range >= 0 && range <= 30 * 86_400_000 &&
    (!(q.classArmId || q.classLevelId) || (!(q.roleId || q.department) && q.kind !== "STAFF")) &&
    (!(q.roleId || q.department) || q.kind !== "STUDENT");
}

export const presenceReportInput = presenceReportFields.refine(validPresenceReportScope);

export type PresenceFeaturesInput = z.infer<typeof presenceFeaturesInput>;
export type PresenceEnrollDevice = z.infer<typeof presenceEnrollDevice>;
export type PresenceDeviceProof = z.infer<typeof presenceDeviceProof>;
export type PresenceSyncInput = z.infer<typeof presenceSyncInput>;
export type PresenceOfflineDecision = z.infer<typeof presenceOfflineDecision>;
export type PresenceScheduleInput = z.infer<typeof presenceScheduleInput>;
export type PresenceCalendarInput = z.infer<typeof presenceCalendarInput>;
export type PresenceReportInput = z.infer<typeof presenceReportInput>;
export interface PresenceOfflineAck {
  id: string;
  status: "REVIEW" | "REJECTED" | "ACCEPTED" | "RETRY";
  reason: string;
  replayed: boolean;
}
