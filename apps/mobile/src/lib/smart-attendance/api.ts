// Smart Attendance (gate presence) — native mobile API bindings.
//
// Contract: /tmp/sa-contract.md (API 1.0 + Extension 1.1, backend @8913cfb).
// apiFetch's base URL already ends in /api/v1, so every path here omits it.
//
// TYPES: packages/types in this snapshot has no smart-attendance module yet
// (no src/smart-attendance/, nothing presence-shaped exported), so the DTOs
// below are local mirrors of the contract. When @school-kit/types gains the
// shared presence* schemas, replace these with imports — the field names are
// already the contract's, so call sites should not move.
//
// Nothing here caches. Credentials (physical card codes and the 45-second
// mobile credential) must never land in the React Query cache or any
// persisted store; callers hold them in component state only, and the
// offline queue (offline-queue.ts) is the single, segregated exception for
// physical credentials captured under an offline grant.

import { apiFetch } from "../api/client";

export type PresenceDirection = "IN" | "OUT";
export type PresenceStationDirection = PresenceDirection | "BOTH";
export type PresenceHolderKind = "STUDENT" | "STAFF";

export interface PresenceStation {
  id: string;
  name: string;
  operatorId?: string;
  direction: PresenceStationDirection;
  enabled?: boolean;
}

export interface PresenceLookupResult {
  displayName: string;
  holderKind: PresenceHolderKind;
}

export interface PresenceScanInput {
  stationId: string;
  /** Client UUID. Retry the exact same id + parameters; a new operator
   *  action always gets a new id. */
  id: string;
  direction: PresenceDirection;
  credential: string;
  identityConfirmed: true;
}

export interface PresenceEvent {
  id: string;
  direction?: PresenceDirection;
  holderKind?: PresenceHolderKind;
  /** e.g. RECORDED, ALREADY_IN, NO_OPEN_VISIT — server-defined, render
   *  defensively and never invent a friendlier meaning than the server's. */
  outcome?: string;
  capturedAt?: string;
  [key: string]: unknown;
}

export interface PresenceScanResult {
  event: PresenceEvent;
  replayed: boolean;
}

/** One holder's projected day. Every field beyond holderId is optional:
 *  the screen must stay honest when the server sends a holderId-only row. */
export interface PresenceDay {
  holderId: string;
  holderKind?: PresenceHolderKind;
  displayName?: string;
  day?: string;
  firstArrival?: string | null;
  lastDeparture?: string | null;
  completedMinutes?: number | null;
  lateMinutes?: number | null;
  openSince?: string | null;
  missingCheckout?: boolean;
  reviewRequired?: boolean;
  [key: string]: unknown;
}

export interface PresencePage<T> {
  data: T[];
  hasMore: boolean;
}

/** 45-second rotating staff credential. Bound to the staff session and the
 *  holder's active physical card server-side; issuing another rotates it. */
export interface MobileCredential {
  credential: string;
  expiresAt: string;
}

export interface OfflineGrant {
  id: string;
  stationId: string;
  direction: PresenceStationDirection;
  startsAt: string;
  expiresAt: string;
  provisional: true;
}

export type OfflineAckStatus = "ACCEPTED" | "REVIEW" | "REJECTED" | "RETRY";

export interface OfflineAck {
  id: string;
  status: OfflineAckStatus;
  reason?: string | null;
  replayed?: boolean;
}

export interface OfflineSyncItem {
  id: string;
  direction: PresenceDirection;
  credential: string;
  elapsedMs: number;
  deviceCapturedAt: string;
  identityConfirmed: true;
}

const BASE = "/smart-attendance";
const EXT = `${BASE}/extensions`;

/** Stations assigned to the signed-in operator. */
export function listMyStations(): Promise<PresenceStation[] | PresencePage<PresenceStation>> {
  return apiFetch(`${BASE}/stations?mine=true`);
}

/** Visual-comparison lookup: displayName + holderKind only, by design. */
export function lookupCredential(stationId: string, credential: string): Promise<PresenceLookupResult> {
  return apiFetch(`${BASE}/lookup`, { method: "POST", body: { stationId, credential } });
}

export function submitScan(input: PresenceScanInput): Promise<PresenceScanResult> {
  return apiFetch(`${BASE}/scans`, { method: "POST", body: input });
}

/**
 * Issue/rotate the caller's mobile QR credential.
 *
 * NO request body (verified against the backend controller @8913cfb): the
 * staff session identifies the holder and the server checks for an active
 * physical card itself. Never persist the response.
 */
export function requestMobileCredential(): Promise<MobileCredential> {
  return apiFetch(`${EXT}/mobile/credential`, { method: "POST" });
}

/** Mobile-credential twins of lookup/scan. A scanner cannot redeem their
 *  own credential; the server enforces that, the client just surfaces it. */
export function lookupMobileCredential(stationId: string, credential: string): Promise<PresenceLookupResult> {
  return apiFetch(`${EXT}/mobile/lookup`, { method: "POST", body: { stationId, credential } });
}

export function submitMobileScan(input: PresenceScanInput): Promise<PresenceScanResult> {
  return apiFetch(`${EXT}/mobile/scans`, { method: "POST", body: input });
}

/**
 * Open an 8-hour offline grant for an enrolled device. The deviceId/deviceKey
 * pair is issued once by an owner/admin (POST /extensions/devices) and the
 * key lives in platform secure storage — never in AsyncStorage or the query
 * cache. Grants cannot be silently reissued while an equivalent one is live.
 */
export function requestOfflineGrant(deviceId: string, deviceKey: string): Promise<OfflineGrant> {
  return apiFetch(`${EXT}/offline/grants`, { method: "POST", body: { deviceId, deviceKey } });
}

/** Sync 1–25 provisional captures. Per-item acks: REVIEW/REJECTED/ACCEPTED
 *  are durable server records; RETRY has none and must stay queued. */
export function syncOfflineCaptures(input: {
  deviceId: string;
  deviceKey: string;
  grantId: string;
  events: OfflineSyncItem[];
}): Promise<{ acks?: OfflineAck[] } | OfflineAck[]> {
  return apiFetch(`${EXT}/offline/sync`, { method: "POST", body: input });
}

export function listPresenceDays(params: {
  day: string;
  kind?: PresenceHolderKind;
  holderId?: string;
  limit?: number;
  offset?: number;
}): Promise<PresencePage<PresenceDay>> {
  const query = new URLSearchParams({ day: params.day });
  if (params.kind) query.set("kind", params.kind);
  if (params.holderId) query.set("holderId", params.holderId);
  if (params.limit != null) query.set("limit", String(params.limit));
  if (params.offset != null) query.set("offset", String(params.offset));
  return apiFetch(`${BASE}/days?${query.toString()}`);
}

// --- extension list routes (owner/admin or presence.review; offset-paged) ---
// Shapes are server-defined beyond the page envelope; typed loosely on
// purpose so no screen invents fields the contract does not promise.

export function listPresenceDevices(offset = 0): Promise<PresencePage<Record<string, unknown>>> {
  return apiFetch(`${EXT}/devices?offset=${offset}`);
}

export function listOfflineReviews(offset = 0): Promise<PresencePage<Record<string, unknown>>> {
  return apiFetch(`${EXT}/offline/reviews?offset=${offset}`);
}

export function listPresenceSchedules(offset = 0): Promise<PresencePage<Record<string, unknown>>> {
  return apiFetch(`${EXT}/schedules?offset=${offset}`);
}

/** Normalise the two shapes list endpoints may take into a plain array. */
export function pageRows<T>(page: T[] | PresencePage<T> | null | undefined): T[] {
  if (!page) return [];
  return Array.isArray(page) ? page : page.data ?? [];
}

export function ackRows(result: { acks?: OfflineAck[] } | OfflineAck[]): OfflineAck[] {
  return Array.isArray(result) ? result : result.acks ?? [];
}

// --- Phase 1 access discovery + classroom confirmation ---------------------
//
// The server decides what this person may open; the client renders exactly
// that. Gate scanning follows the station assignment alone, classroom
// confirmation follows the form-teacher assignment, and the overview follows
// owner/admin or presence.read. Mirrors PresenceAccessDto /
// PresenceClassroomDto in @school-kit/types.

export interface PresenceClassroomArm {
  id: string;
  name: string;
  classLevelName: string;
}

export interface PresenceAccess {
  administer: boolean;
  overview: boolean;
  review: boolean;
  export: boolean;
  gateStations: PresenceStation[];
  classroomArms: PresenceClassroomArm[];
  enabled: boolean;
  platformEnabled: boolean;
}

export interface PresenceClassroomStudent {
  studentId: string;
  displayName: string;
  admissionNumber: string;
  classroomStatus: "PRESENT" | "ABSENT" | "LATE" | "EXCUSED" | null;
  confirmationSource: "MANUAL_REGISTER" | "STUDENT_QR" | "QUICK_ROSTER" | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
  gateArrivedAt: string | null;
  gateLateMinutes: number | null;
}

export interface PresenceClassroom {
  day: string;
  termId: string;
  enabled: boolean;
  platformEnabled: boolean;
  classArm: PresenceClassroomArm;
  students: PresenceClassroomStudent[];
}

export function getSmartAttendanceAccess(): Promise<PresenceAccess> {
  return apiFetch(`${BASE}/access`);
}

export function getClassroomConfirmation(classArmId: string, day?: string): Promise<PresenceClassroom> {
  const query = day ? `?day=${encodeURIComponent(day)}` : "";
  return apiFetch(`${BASE}/classroom/${encodeURIComponent(classArmId)}${query}`);
}

/** Whether the Smart Attendance entry belongs in this person's menu at all.
 *  Any one server-granted capability earns it; none means no entry. */
export function hasSmartAttendanceAccess(access: PresenceAccess | null | undefined): boolean {
  if (!access) return false;
  return access.administer || access.overview || access.review || access.export ||
    access.gateStations.length > 0 || access.classroomArms.length > 0;
}

// --- Phase 2 classroom confirmation writes ----------------------------------
//
// Same physical student ID card as the gate. The client UUID is the
// idempotency key: retry the exact same id after a network failure and the
// server replays the stored outcome instead of confirming twice. A new
// scan or batch always gets a new id. Credentials are never cached.

export type ClassroomConfirmOutcome =
  | "CONFIRMED"
  | "ALREADY_CONFIRMED"
  | "CONFLICT"
  | "REJECTED";

export type ClassroomConfirmReason =
  | "CARD_REVOKED"
  | "CARD_REPLACED"
  | "CARD_EXPIRED"
  | "CARD_NOT_STUDENT"
  | "STUDENT_INACTIVE"
  | "WRONG_CLASS"
  | "NOT_ON_ROSTER";

export interface ClassroomConfirmResult {
  outcome: ClassroomConfirmOutcome;
  reason: ClassroomConfirmReason | null;
  replayed: boolean;
  day: string;
  classArmId: string;
  source: "STUDENT_QR" | "QUICK_ROSTER";
  student: {
    studentId: string;
    displayName: string;
    admissionNumber: string;
  } | null;
  classroomStatus: "PRESENT" | "ABSENT" | "LATE" | "EXCUSED" | null;
  confirmationSource: "MANUAL_REGISTER" | "STUDENT_QR" | "QUICK_ROSTER" | null;
  confirmedAt: string | null;
}

export interface ClassroomQuickRosterResult {
  day: string;
  classArmId: string;
  replayed: boolean;
  results: ClassroomConfirmResult[];
  counts: Record<ClassroomConfirmOutcome, number>;
}

export function confirmClassroomQr(
  classArmId: string,
  input: { id: string; credential: string },
): Promise<ClassroomConfirmResult> {
  return apiFetch(`${BASE}/classroom/${encodeURIComponent(classArmId)}/confirm-qr`, {
    method: "POST",
    body: input,
  });
}

export function confirmClassroomRoster(
  classArmId: string,
  input: { id: string; studentIds: string[] },
): Promise<ClassroomQuickRosterResult> {
  return apiFetch(`${BASE}/classroom/${encodeURIComponent(classArmId)}/confirm-roster`, {
    method: "POST",
    body: input,
  });
}
