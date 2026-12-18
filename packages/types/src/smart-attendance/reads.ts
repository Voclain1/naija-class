import { z } from "zod";

import { presenceReportFields, validPresenceReportScope } from "./extensions.js";
import { presenceEventsQuery, type PresenceDayDto, type PresenceEventDto } from "./index.js";

const uuid = z.string().uuid().transform((value) => value.toLowerCase());

export const presenceDashboardQuery = z.object({ day: z.string().date() }).strict();
export const presenceOperatorQuery = z.object({
  search: z.string().trim().max(100).default(""),
  offset: z.coerce.number().int().min(0).max(10000).default(0),
}).strict();

export const presenceDayCsvQuery = presenceReportFields.omit({ limit: true, offset: true }).refine(validPresenceReportScope);
export const presenceEventCsvQuery = presenceEventsQuery.omit({ day: true, limit: true, offset: true }).extend({
  from: z.string().date(), to: z.string().date(),
}).refine(({ from, to }) => {
  const range = +new Date(to) - +new Date(from);
  return range >= 0 && range <= 30 * 86_400_000;
});
export const presenceReviewQuery = z.object({
  offset: z.coerce.number().int().min(0).max(10000).default(0),
  id: uuid.optional(),
}).strict();

export type PresenceDayCsvQuery = z.infer<typeof presenceDayCsvQuery>;
export type PresenceEventCsvQuery = z.infer<typeof presenceEventCsvQuery>;
export type PresenceOperatorQuery = z.infer<typeof presenceOperatorQuery>;
export type PresenceReviewQuery = z.infer<typeof presenceReviewQuery>;

interface PresenceNamedRef {
  id: string;
  name: string;
}

export interface PresenceReadIdentity {
  displayName: string | null;
  classLevel: PresenceNamedRef | null;
  classArm: PresenceNamedRef | null;
  staffRoles: PresenceNamedRef[];
}

export interface NamedPresenceDay extends PresenceDayDto {
  person: PresenceReadIdentity;
}

export interface NamedPresenceEvent extends PresenceEventDto {
  person: PresenceReadIdentity;
  actorDisplayName: string | null;
}

export interface PresenceDashboardGroup {
  kind: "STUDENT" | "STAFF";
  checkedIn: number;
  inside: number;
  late: number;
  completedMinutes: number;
  missingCheckout: number;
  reviewRequired: number;
}

export interface PresenceDashboardDto {
  day: string;
  groups: PresenceDashboardGroup[];
  sequenceExceptions: number;
}

export interface PresenceOperatorDto {
  id: string;
  displayName: string;
}
