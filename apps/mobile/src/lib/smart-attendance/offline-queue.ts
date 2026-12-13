// Smart Attendance offline queue — pure logic, no React Native imports.
//
// The contract's hard rules, encoded here so no screen can soften them:
//
//   * A queued capture is PROVISIONAL. Nothing in this module can mark an
//     item confirmed, present, or accepted — only a server ack can retire
//     an item, and even then the ack record says what the server decided
//     (ACCEPTED / REVIEW / REJECTED), never a local opinion.
//   * REVIEW and REJECTED acks are durable server records; RETRY has no
//     server record and the item MUST stay queued.
//   * The ack is persisted per UUID before/with clearing the item: callers
//     persist the state applyAcks returns as ONE write, so the ack record
//     and the item's removal land atomically. A crash between the server's
//     ack and that write replays the same UUIDs on next sync, which the
//     server deduplicates (replayed=true).
//   * The queue is bound to one tenant + operator + device + station.
//     Any mismatch (sign-out, another user, another school) QUARANTINES
//     it: nothing captures, nothing syncs, nothing is handed to the next
//     user. Supervisor recovery is a server-side process, not a button.
//   * Elapsed time is monotonic, anchored when the grant was issued. If
//     the monotonic clock appears to have reset (device reboot), the
//     anchor is NOT reset — the queue quarantines for supervision.
//
// Storage is an injected adapter (see QueueStorage) so this file unit-tests
// under Vitest's node environment. The screen supplies an expo-secure-store
// adapter: platform keychain/keystore encryption, chunked, keyed per
// tenant/device/operator. The device key itself also lives in secure
// storage and is never part of queue state.

import type {
  OfflineAck,
  OfflineAckStatus,
  OfflineGrant,
  OfflineSyncItem,
  PresenceDirection,
  PresenceStationDirection,
} from "./api";

export const MAX_SYNC_BATCH = 25;
/** Ack records are kept locally for operator visibility, then pruned. */
export const ACK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Captures older than this are flagged stale for supervision. They are
 *  never silently deleted — deleting evidence is not the client's call. */
export const CAPTURE_STALE_MS = 48 * 60 * 60 * 1000;

export interface QueueScope {
  /** School/tenant id from the staff session. */
  tenantId: string;
  /** Operator (staff user) id the grant was issued to. */
  operatorId: string;
  deviceId: string;
  stationId: string;
}

export interface MonotonicAnchor {
  /** Server grant start (ISO). The server projects elapsed from this. */
  serverStartsAt: string;
  /** Monotonic clock reading (performance.now()) when the grant arrived. */
  monoAtGrantMs: number;
  /** Wall clock (Date.now()) at the same moment, for drift display only. */
  wallAtGrantMs: number;
}

export interface QueuedCapture {
  id: string;
  direction: PresenceDirection;
  /** Signed physical-card credential. Encrypted at rest by the storage
   *  adapter; never logged, never put in the query cache. */
  credential: string;
  deviceCapturedAt: string;
  elapsedMs: number;
  /** Always PROVISIONAL. There is deliberately no other local status. */
  status: "PROVISIONAL";
  attempts: number;
  lastRetryReason?: string | null;
}

export interface AckRecord {
  id: string;
  status: Exclude<OfflineAckStatus, "RETRY">;
  reason?: string | null;
  replayed: boolean;
  ackedAt: string;
}

export interface QueueState {
  version: 1;
  scope: QueueScope;
  grant: OfflineGrant;
  anchor: MonotonicAnchor;
  items: QueuedCapture[];
  acks: AckRecord[];
  quarantine: { reason: string; at: string } | null;
}

/** Persistence seam. Implementations must encrypt at rest (secure store)
 *  and write a whole state atomically enough that ack+removal land together. */
export interface QueueStorage {
  load(key: string): Promise<QueueState | null>;
  save(key: string, state: QueueState): Promise<void>;
  clear(key: string): Promise<void>;
}

/** Storage key segregates queues per tenant/device/operator. */
export function queueStorageKey(scope: Pick<QueueScope, "tenantId" | "operatorId" | "deviceId">): string {
  return `sk_sa_queue_${scope.tenantId}_${scope.operatorId}_${scope.deviceId}`;
}

export function createQueue(input: {
  scope: QueueScope;
  grant: OfflineGrant;
  monoNowMs: number;
  wallNowMs: number;
}): QueueState {
  return {
    version: 1,
    scope: input.scope,
    grant: input.grant,
    anchor: {
      serverStartsAt: input.grant.startsAt,
      monoAtGrantMs: input.monoNowMs,
      wallAtGrantMs: input.wallNowMs,
    },
    items: [],
    acks: [],
    quarantine: null,
  };
}

export function grantExpired(state: QueueState, wallNowMs: number): boolean {
  return wallNowMs >= Date.parse(state.grant.expiresAt);
}

/**
 * Detect a monotonic-clock reset (reboot). performance.now() going
 * backwards relative to the anchor means elapsed time can no longer be
 * projected honestly. Per contract: do not re-anchor — quarantine.
 */
export function anchorResetDetected(state: QueueState, monoNowMs: number): boolean {
  return monoNowMs < state.anchor.monoAtGrantMs;
}

export function elapsedSinceGrantMs(state: QueueState, monoNowMs: number): number {
  return Math.max(0, Math.round(monoNowMs - state.anchor.monoAtGrantMs));
}

export type CaptureRefusal =
  | "QUARANTINED"
  | "GRANT_EXPIRED"
  | "ANCHOR_RESET"
  | "DIRECTION_NOT_GRANTED"
  | "DUPLICATE_UUID";

export function captureRefusal(
  state: QueueState,
  direction: PresenceDirection,
  monoNowMs: number,
  wallNowMs: number,
): CaptureRefusal | null {
  if (state.quarantine) return "QUARANTINED";
  if (anchorResetDetected(state, monoNowMs)) return "ANCHOR_RESET";
  if (grantExpired(state, wallNowMs)) return "GRANT_EXPIRED";
  if (!directionAllowed(state.grant.direction, direction)) return "DIRECTION_NOT_GRANTED";
  return null;
}

export function directionAllowed(granted: PresenceStationDirection, direction: PresenceDirection): boolean {
  return granted === "BOTH" || granted === direction;
}

export interface EnqueueResult {
  state: QueueState;
  item: QueuedCapture;
  /** True when this UUID was already queued — the existing item is kept
   *  untouched (stable UUID = same operator action, never a second one). */
  duplicate: boolean;
}

export function enqueue(
  state: QueueState,
  input: { id: string; direction: PresenceDirection; credential: string },
  monoNowMs: number,
  wallNowMs: number,
): EnqueueResult {
  const existing = state.items.find((item) => item.id === input.id);
  if (existing) return { state, item: existing, duplicate: true };

  const refusal = captureRefusal(state, input.direction, monoNowMs, wallNowMs);
  if (refusal) {
    // ANCHOR_RESET quarantines as a side effect the caller must persist.
    if (refusal === "ANCHOR_RESET") {
      throw new QueueRefusalError(refusal, quarantine(state, "Monotonic clock reset (device reboot?)", wallNowMs));
    }
    throw new QueueRefusalError(refusal, state);
  }

  const item: QueuedCapture = {
    id: input.id,
    direction: input.direction,
    credential: input.credential,
    deviceCapturedAt: new Date(wallNowMs).toISOString(),
    elapsedMs: elapsedSinceGrantMs(state, monoNowMs),
    status: "PROVISIONAL",
    attempts: 0,
  };
  return { state: { ...state, items: [...state.items, item] }, item, duplicate: false };
}

export class QueueRefusalError extends Error {
  readonly refusal: CaptureRefusal;
  /** State the caller should persist (carries quarantine when relevant). */
  readonly state: QueueState;
  constructor(refusal: CaptureRefusal, state: QueueState) {
    super(`Offline capture refused: ${refusal}`);
    this.name = "QueueRefusalError";
    this.refusal = refusal;
    this.state = state;
  }
}

/** The only words a queued item may wear. Never "confirmed"/"present". */
export function provisionalLabel(item: QueuedCapture): string {
  return item.attempts > 0
    ? "Provisional — waiting to sync (server asked to retry)"
    : "Provisional — not yet confirmed by the server";
}

export function nextBatch(state: QueueState, max: number = MAX_SYNC_BATCH): QueuedCapture[] {
  if (state.quarantine) return [];
  return state.items.slice(0, Math.min(max, MAX_SYNC_BATCH));
}

export function buildSyncPayload(state: QueueState, batch: QueuedCapture[]): OfflineSyncItem[] {
  const ids = new Set(batch.map((item) => item.id));
  if (ids.size !== batch.length) throw new Error("Sync batch contains duplicate UUIDs");
  if (batch.length === 0 || batch.length > MAX_SYNC_BATCH) {
    throw new Error(`Sync batch must hold 1–${MAX_SYNC_BATCH} items`);
  }
  return batch.map((item) => ({
    id: item.id,
    direction: item.direction,
    credential: item.credential,
    elapsedMs: item.elapsedMs,
    deviceCapturedAt: item.deviceCapturedAt,
    identityConfirmed: true as const,
  }));
}

export interface ApplyAcksResult {
  state: QueueState;
  /** Items retired by a durable ack (ACCEPTED/REVIEW/REJECTED). */
  retired: AckRecord[];
  /** Items the server told us to retry — still queued, still provisional. */
  retainedForRetry: string[];
  /** Acks for UUIDs we do not hold (already retired / foreign). Ignored. */
  ignoredAckIds: string[];
}

/**
 * Fold one sync response into the queue.
 *
 * Durable acks (ACCEPTED/REVIEW/REJECTED) append an AckRecord AND remove
 * the item in the returned state; the caller persists that state in one
 * write, so the ack is durable before/with the clearing — never after.
 * RETRY keeps the item, bumps attempts, and records the reason. Items
 * with no ack at all (partial response) stay queued untouched.
 */
export function applyAcks(state: QueueState, acks: OfflineAck[], wallNowMs: number): ApplyAcksResult {
  const byId = new Map(state.items.map((item) => [item.id, item]));
  const retired: AckRecord[] = [];
  const retainedForRetry: string[] = [];
  const ignoredAckIds: string[] = [];
  const remove = new Set<string>();
  const retryReasons = new Map<string, string | null>();

  for (const ack of acks) {
    if (!byId.has(ack.id) || remove.has(ack.id)) {
      ignoredAckIds.push(ack.id);
      continue;
    }
    if (ack.status === "RETRY") {
      retainedForRetry.push(ack.id);
      retryReasons.set(ack.id, ack.reason ?? null);
      continue;
    }
    remove.add(ack.id);
    retired.push({
      id: ack.id,
      status: ack.status,
      reason: ack.reason ?? null,
      replayed: ack.replayed ?? false,
      ackedAt: new Date(wallNowMs).toISOString(),
    });
  }

  const items = state.items
    .filter((item) => !remove.has(item.id))
    .map((item) =>
      retryReasons.has(item.id)
        ? { ...item, attempts: item.attempts + 1, lastRetryReason: retryReasons.get(item.id) }
        : item,
    );

  // Merge ack records by UUID: a replayed ack replaces, never duplicates.
  const ackById = new Map(state.acks.map((ack) => [ack.id, ack]));
  for (const ack of retired) ackById.set(ack.id, ack);

  return {
    state: { ...state, items, acks: [...ackById.values()] },
    retired,
    retainedForRetry,
    ignoredAckIds,
  };
}

export function quarantine(state: QueueState, reason: string, wallNowMs: number): QueueState {
  if (state.quarantine) return state;
  return { ...state, quarantine: { reason, at: new Date(wallNowMs).toISOString() } };
}

/**
 * The sign-out / tenant / user boundary. If the live session no longer
 * matches the scope the queue was captured under, the queue quarantines:
 * it is never synced by, shown to, or reassigned to another operator.
 */
export function quarantineOnScopeMismatch(
  state: QueueState,
  live: { tenantId: string; operatorId: string } | null,
  wallNowMs: number,
): QueueState {
  if (!live) return quarantine(state, "Signed out with captures still queued", wallNowMs);
  if (live.tenantId !== state.scope.tenantId) {
    return quarantine(state, "School changed since these captures were queued", wallNowMs);
  }
  if (live.operatorId !== state.scope.operatorId) {
    return quarantine(state, "A different operator is signed in", wallNowMs);
  }
  return state;
}

/** Prune old ack records; flag (never delete) stale captures. */
export function applyRetention(state: QueueState, wallNowMs: number): QueueState {
  const acks = state.acks.filter((ack) => wallNowMs - Date.parse(ack.ackedAt) < ACK_RETENTION_MS);
  const hasStale = state.items.some(
    (item) => wallNowMs - Date.parse(item.deviceCapturedAt) > CAPTURE_STALE_MS,
  );
  const next = acks.length === state.acks.length ? state : { ...state, acks };
  return hasStale && !next.quarantine
    ? quarantine(next, "Captures older than 48 hours need supervisor review", wallNowMs)
    : next;
}

export function queueSummary(state: QueueState | null): {
  pending: number;
  quarantined: boolean;
  grantExpiresAt: string | null;
} {
  if (!state) return { pending: 0, quarantined: false, grantExpiresAt: null };
  return {
    pending: state.items.length,
    quarantined: state.quarantine != null,
    grantExpiresAt: state.grant.expiresAt,
  };
}
