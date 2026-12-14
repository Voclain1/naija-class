// Typed wrappers for Smart Attendance contract 1.0 + extensions 1.1/1.2
// (docs/modules/smart-attendance.md, issue #618 / PR #619; read endpoints
// adopted from contract 1.2 @ 507cbe1a).
// Authorization is server-side; station assignment earns scanner access,
// presence.read/review/export are independent. Credentials are never stored
// or logged by this client.
import type {
  NamedPresenceDay,
  NamedPresenceEvent,
  PresenceCalendarInput,
  PresenceCorrectionInput,
  PresenceDashboardDto,
  PresenceDayCsvQuery,
  PresenceEventCsvQuery,
  PresenceEventDto,
  PresenceFeaturesInput,
  PresenceIdentityDto,
  PresenceOfflineAck,
  PresenceOperatorDto,
  PresencePolicyDto,
  PresencePolicyInput,
  PresenceReadIdentity,
  PresenceReportInput,
  PresenceScheduleInput,
  PresenceStationDto,
} from "@school-kit/types";

import { ApiError, apiFetch, apiFetchResponse } from "../api-client";
import { saveResponseAsFile } from "../file-download";

const BASE = "/smart-attendance";
const EXT = "/smart-attendance/extensions";
const READ = "/smart-attendance/read";

export interface PresencePage<T> { data: T[]; hasMore: boolean }
export interface PresenceScanResult { event: PresenceEventDto; replayed: boolean }
export interface PresenceFeaturesDto extends PresenceFeaturesInput {
  platform: PresenceFeaturesInput;
}
export interface PresenceDeviceDto {
  id: string; stationId: string; operatorId: string; label: string;
  revokedAt: string | null; createdAt: string;
}
/** Offline review row as served by the v1.2 read endpoint (named). */
export interface NamedPresenceOfflineReviewDto extends PresenceOfflineReviewDto {
  person: PresenceReadIdentity;
  operatorDisplayName: string | null;
  reviewerDisplayName: string | null;
}
export interface PresenceOfflineReviewDto {
  id: string; grantId: string; cardId: string; direction: "IN" | "OUT";
  status: string; reason: string; decisionReason: string | null;
  capturedAt: string; receivedAt: string; reviewedAt: string | null;
  reviewerId: string | null;
  grant: { device: { label: string; stationId: string; operatorId: string } };
}
export interface PresenceReportDto {
  data: Array<NamedPresenceDay & { earlyDepartureMinutes: number | null }>;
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
export const getDashboard = (day: string) =>
  apiFetch<PresenceDashboardDto>(`${READ}/dashboard${qs({ day })}`);

export const listDays = (query: DayQuery) =>
  apiFetch<PresencePage<NamedPresenceDay>>(`${READ}/days${qs({ ...query })}`);

export interface EventQuery extends DayQuery {
  stationId?: string; outcome?: string;
}
export const listEvents = (query: EventQuery) =>
  apiFetch<PresencePage<NamedPresenceEvent>>(`${READ}/events${qs({ ...query })}`);

export const correctEvent = (eventId: string, input: PresenceCorrectionInput) =>
  apiFetch<PresenceScanResult>(`${BASE}/events/${eventId}/corrections`, {
    method: "POST", body: input,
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

export const listOfflineReviews = (offset = 0, id?: string) =>
  apiFetch<
    NamedPresenceOfflineReviewDto[] | PresencePage<NamedPresenceOfflineReviewDto>
  >(`${READ}/offline-reviews${qs({ offset, id })}`).then((result) =>
    Array.isArray(result) ? { data: result, hasMore: false } : result,
  );

export const listOperators = (search = "", offset = 0) =>
  apiFetch<PresenceOperatorDto[] | PresencePage<PresenceOperatorDto>>(
    `${READ}/operators${qs({ search, offset })}`,
  ).then((result) =>
    Array.isArray(result) ? { data: result, hasMore: false } : result,
  );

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
  apiFetch<PresenceReportDto>(`${READ}/reports`, { method: "POST", body: input });

/**
 * Complete-range CSV downloads (contract 1.2). The server renders the file
 * (names escaped, spreadsheet formulas neutralised) and refuses ranges over
 * 10,000 rows with 413 PRESENCE_EXPORT_TOO_LARGE before any download starts;
 * surface that as an instruction to narrow the scope, not a raw status.
 * House download pattern: apiFetchResponse + saveResponseAsFile
 * (lib/file-download.ts), filename from Content-Disposition.
 */
async function downloadCsv(
  path: string,
  query: PresenceDayCsvQuery | PresenceEventCsvQuery,
  fallbackFilename: string,
): Promise<void> {
  try {
    const response = await apiFetchResponse(path, { method: "POST", body: query });
    await saveResponseAsFile(response, fallbackFilename);
  } catch (err) {
    if (
      err instanceof ApiError &&
      (err.status === 413 || err.code === "PRESENCE_EXPORT_TOO_LARGE")
    ) {
      throw new Error(
        "This export matches more than 10,000 rows, so nothing was downloaded. Narrow the date range or filters and export again.",
      );
    }
    throw err;
  }
}

export const downloadDaysCsv = (query: PresenceDayCsvQuery) =>
  downloadCsv(
    `${READ}/exports/days.csv`,
    query,
    `smart-attendance-days-${query.from}-to-${query.to}.csv`,
  );
export const downloadEventsCsv = (query: PresenceEventCsvQuery) =>
  downloadCsv(
    `${READ}/exports/events.csv`,
    query,
    `smart-attendance-events-${query.from}-to-${query.to}.csv`,
  );
