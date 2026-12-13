import { z } from "zod";

const uuid = z.string().uuid().transform((value) => value.toLowerCase());
const minute = z.number().int().min(0).max(1439);
const day = z.string().date();
export const presenceDirection = z.enum(["IN", "OUT"]);
export const presenceHolderKind = z.enum(["STUDENT", "STAFF"]);
export const presenceOutcome = z.enum(["RECORDED", "ALREADY_IN", "NO_OPEN_VISIT", "CORRECTED"]);
const correctionReason = z.enum(["MISSED_SCAN", "WRONG_DIRECTION", "WRONG_HOLDER", "DUPLICATE", "VERIFIED_REGISTER"]);

export const presencePolicySchema = z.object({
  expectedVersion: z.number().int().min(0).max(2147483646),
  enabled: z.boolean(),
  weekdays: z.array(z.number().int().min(1).max(7)).max(7).refine((days) => new Set(days).size === days.length),
  studentArrival: minute,
  staffArrival: minute,
  graceMinutes: z.number().int().min(0).max(120),
}).strict();

export const presenceStationSchema = z.object({
  id: uuid,
  name: z.string().trim().min(1).max(80),
  operatorId: uuid,
  direction: z.enum(["IN", "OUT", "BOTH"]),
  enabled: z.boolean(),
}).strict();

export const presenceLookupSchema = z.object({
  stationId: uuid,
  credential: z.string().min(1).max(512),
}).strict();

export const presenceScanSchema = presenceLookupSchema.extend({
  id: uuid,
  direction: presenceDirection,
  identityConfirmed: z.literal(true),
}).strict();

export const presenceCorrectionSchema = z.object({
  id: uuid,
  action: z.enum(["VOID", "IN", "OUT"]),
  reason: correctionReason,
  capturedAt: z.string().datetime().optional(),
}).strict().refine((body) => (body.action === "VOID") === (body.capturedAt === undefined), {
  message: "Supply a UTC timestamp for a replacement check-in or checkout only.",
  path: ["capturedAt"],
});

const page = {
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(10000).default(0),
};
export const presenceDaysQuery = z.object({
  day,
  kind: presenceHolderKind.optional(),
  holderId: uuid.optional(),
  ...page,
}).strict();
export const presenceEventsQuery = presenceDaysQuery.extend({
  stationId: uuid.optional(),
  outcome: presenceOutcome.optional(),
}).strict();

export type PresencePolicyInput = z.infer<typeof presencePolicySchema>;
export type PresenceStationDto = z.infer<typeof presenceStationSchema>;
export type PresenceScanInput = z.infer<typeof presenceScanSchema>;
export type PresenceLookupInput = z.infer<typeof presenceLookupSchema>;
export type PresenceCorrectionInput = z.infer<typeof presenceCorrectionSchema>;
export type PresenceDayQuery = z.infer<typeof presenceDaysQuery>;
export type PresenceEventQuery = z.infer<typeof presenceEventsQuery>;

export type PresencePolicyDto = Omit<PresencePolicyInput, "expectedVersion"> & {
  version: number;
  platformEnabled: boolean;
  timezone: "Africa/Lagos";
  offlineEnabled: false;
};

export interface PresenceIdentityDto {
  holderKind: z.infer<typeof presenceHolderKind>;
  displayName: string;
}

export interface PresenceEventDto {
  id: string;
  holderKind: z.infer<typeof presenceHolderKind>;
  holderId: string;
  actorId: string;
  stationId: string | null;
  referenceId: string | null;
  action: "IN" | "OUT" | "VOID";
  outcome: z.infer<typeof presenceOutcome>;
  reason: z.infer<typeof correctionReason> | null;
  schoolDay: string;
  capturedAt: string;
  receivedAt: string;
  policyVersion: number;
}

export interface PresenceDayDto {
  holderKind: z.infer<typeof presenceHolderKind>;
  holderId: string;
  schoolDay: string;
  firstIn: string | null;
  lastOut: string | null;
  openSince: string | null;
  completedMinutes: number;
  lateMinutes: number | null;
  missingCheckout: boolean;
  reviewRequired: boolean;
  policyVersion: number;
}
