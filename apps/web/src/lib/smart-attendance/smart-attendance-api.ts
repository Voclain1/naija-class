// Typed wrappers for Smart Attendance contract 1.0 + extension 1.1
// (docs/modules/smart-attendance.md @ 8913cfb, issue #618 / PR #619).
// Authorization is server-side; station assignment earns scanner access,
// presence.read/review/export are independent. Credentials are never stored
// or logged by this client.
import type {
  PresenceCalendarInput,
  PresenceCorrectionInput,
  PresenceDayDto,
  PresenceEventDto,
  PresenceFeaturesInput,
  PresenceIdentityDto,
  PresenceOfflineAck,
  PresencePolicyDto,
  PresencePolicyInput,
  PresenceReportInput,
  PresenceScheduleInput,
  PresenceStationDto,
} from "@school-kit/types";

import { apiFetch } from "../api-client";

const BASE = "/smart-attendance";
const EXT = "/smart-attendance/extensions";

export interface PresencePage<T> { data: T[]; hasMore: boolean }
export interface PresenceScanResult { event: PresenceEventDto; replayed: boolean }
export interface PresenceFeaturesDto extends PresenceFeaturesInput {
  platform: PresenceFeaturesInput;
}
export interface PresenceDeviceDto {
  id: string; stationId: string; operatorId: string; label: string;
  revokedAt: string | null; createdAt: string;
}
export interface PresenceOfflineReviewDto {
  id: string; grantId: string; cardId: string; direction: "IN" | "OUT";
  status: string; reason: string; decisionReason: string | null;
  capturedAt: string; receivedAt: string; reviewedAt: string | null;
  reviewerId: string | null;
  grant: { device: { label: string; stationId: string; operatorId: string } };
}
export interface PresenceReportDto {
  data: Array<PresenceDayDto & { earlyDepartureMinutes: number | null }>;
  trends: Array<{ schoolDay: string; present: number; late: number; missingCheckout: number }>;
  hasMore: boolean;
  pageTotals: { completedMinutes: number; lateVisits: number; missingCheckouts: number };
}
export type { PresenceOfflineAck };

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

export const getPolicy = () => apiFetch<PresencePolicyDto>(`${BASE}/policy`);
export const putPolicy = (input: PresencePolicyInput) =>
  apiFetch<PresencePolicyDto>(`${BASE}/policy`, { method: "PUT", body: input });

export const listStations = (mine = true, limit = 100, offset = 0) =>
  apiFetch<PresenceStationDto[] | PresencePage<PresenceStationDto>>(
    `${BASE}/stations${qs({ mine, limit, offset })}`,
  ).then((result) => (Array.isArray(result) ? result : result.data));
export const putStation = (input: PresenceStationDto) =>
  apiFetch<PresenceStationDto>(`${BASE}/stations`, { method: "PUT", body: input });

export const lookup = (stationId: string, credential: string) =>
  apiFetch<PresenceIdentityDto>(`${BASE}/lookup`, {
    method: "POST", body: { stationId, credential }, notifyOnUnauthorized: false,
  });
export const scan = (input: {
  stationId: string; id: string; direction: "IN" | "OUT";
  credential: string; identityConfirmed: true;
}) => apiFetch<PresenceScanResult>(`${BASE}/scans`, { method: "POST", body: input, notifyOnUnauthorized: false });

export const mobileLookup = (stationId: string, credential: string) =>
  apiFetch<PresenceIdentityDto>(`${EXT}/mobile/lookup`, {
    method: "POST", body: { stationId, credential }, notifyOnUnauthorized: false,
  });
export const mobileScan = (input: {
  stationId: string; id: string; direction: "IN" | "OUT";
  credential: string; identityConfirmed: true;
}) => apiFetch<PresenceScanResult>(`${EXT}/mobile/scans`, { method: "POST", body: input, notifyOnUnauthorized: false });

export interface DayQuery {
  day: string; kind?: "STUDENT" | "STAFF"; holderId?: string;
  limit?: number; offset?: number;
}
export const listDays = (query: DayQuery) =>
  apiFetch<PresencePage<PresenceDayDto>>(`${BASE}/days${qs({ ...query })}`);

export interface EventQuery extends DayQuery {
  stationId?: string; outcome?: string;
}
export const listEvents = (query: EventQuery) =>
  apiFetch<PresencePage<PresenceEventDto>>(`${BASE}/events${qs({ ...query })}`);

export const correctEvent = (eventId: string, input: PresenceCorrectionInput) =>
  apiFetch<PresenceScanResult>(`${BASE}/events/${eventId}/corrections`, {
    method: "POST", body: input,
  });

export const exportEvents = (query: Omit<EventQuery, "limit" | "offset"> & {
  limit?: number; offset?: number;
}) => apiFetch<PresencePage<PresenceEventDto>>(`${BASE}/exports/events`, {
  method: "POST", body: { limit: 100, offset: 0, ...query },
});

export const getFeatures = () => apiFetch<PresenceFeaturesDto>(`${EXT}/features`);
export const putFeatures = (input: PresenceFeaturesInput) =>
  apiFetch<PresenceFeaturesDto>(`${EXT}/features`, { method: "PUT", body: input });

export const listDevices = (offset = 0) =>
  apiFetch<PresenceDeviceDto[]>(`${EXT}/devices${qs({ offset })}`);
export const enrollDevice = (stationId: string, label: string) =>
  apiFetch<{ deviceId: string; deviceKey: string }>(`${EXT}/devices`, {
    method: "POST", body: { stationId, label },
  });
export const revokeDevice = (id: string) =>
  apiFetch<{ revoked: boolean }>(`${EXT}/devices/${id}/revoke`, { method: "POST" });

export const listOfflineReviews = (offset = 0) =>
  apiFetch<PresenceOfflineReviewDto[]>(`${EXT}/offline/reviews${qs({ offset })}`);
export const decideOfflineReview = (
  id: string,
  input: { accept: boolean; reason: string },
) => apiFetch<PresenceOfflineAck>(`${EXT}/offline/reviews/${id}`, {
  method: "POST", body: input,
});

export const listSchedules = (offset = 0) =>
  apiFetch<Array<PresenceScheduleInput & { schoolId?: string }>>(
    `${EXT}/schedules${qs({ offset })}`,
  );
export const putSchedule = (input: PresenceScheduleInput) =>
  apiFetch<PresenceScheduleInput>(`${EXT}/schedules`, { method: "PUT", body: input });
export const putCalendar = (input: PresenceCalendarInput) =>
  apiFetch<unknown>(`${EXT}/calendar`, { method: "PUT", body: input });

export const queryReport = (input: PresenceReportInput) =>
  apiFetch<PresenceReportDto>(`${EXT}/reports/query`, { method: "POST", body: input });
export const exportReport = (input: PresenceReportInput) =>
  apiFetch<PresenceReportDto>(`${EXT}/reports/export`, { method: "POST", body: input });
