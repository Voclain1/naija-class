import type Redis from "ioredis";

// Redis-backed cache in front of auth_resolve_session — closes the #4
// production stall investigation (docs/deferred.md, 2026-07-31): every
// authenticated request was paying a live Postgres round-trip with no
// caching, a consistent 150-350ms tax measured on every single call. Neon's
// 5-minute autosuspend (school-kit-prod is on the Free tier — no dashboard
// control over that, confirmed 2026-07-31) compounds this further but is a
// separate, unfixable-today constraint; this cache only addresses the first,
// larger cause.
//
// 30s TTL: short enough that any revocation path this module doesn't know
// about self-heals within half a minute; long enough to absorb the several
// requests a single page load/navigation typically fires. TTL is a safety
// net, NOT the primary revocation mechanism — every revocation path
// (logout, self-revoke, password reset, suspension, sign-out-everywhere,
// email change) calls revokeUserSessionCache, which sets the per-user
// marker below and deletes the known entries, so a revoked session stops
// working immediately, not up to 30s later. Deleting keys alone is NOT
// enough: a request that resolved the session just before the revocation
// can re-write its stale row after the delete (see the marker).
export const SESSION_CACHE_TTL_SECONDS = 30;

function sessionCacheKey(tokenHash: string): string {
  return `session:${tokenHash}`;
}

// Mirrors ResolveSessionRow in auth.guard.ts exactly — kept as a plain
// interface here (not imported from the guard) to avoid a circular import;
// the two are structurally identical by contract, not by shared type.
export interface CachedSessionRow {
  session_id: string;
  user_id: string;
  school_id: string;
  expires_at: string; // ISO string over the wire; guard revives to Date
  user_is_active: boolean;
  // Added 2026-10-07. Optional so an entry cached by the previous release
  // (no field) reads as not suspended for its remaining seconds.
  school_suspended?: boolean;
  // Suspension tombstone (sessions.revoked_at). The guard never caches a
  // revoked/inactive/suspended row, so this is present only on entries a
  // future writer might add; the guard still honours it if seen.
  session_revoked_at?: string | null;
  // Added 2026-12-10 (staff management hardening). The API clock, in ms, taken
  // BEFORE the database read that produced this entry. An entry resolved at or
  // before a user's revocation marker (below) is never trusted. Older entries
  // without this timestamp are cache misses.
  resolved_at?: number;
}

// A per-user revocation marker closes the cache-repopulation race that deleting
// keys cannot: a request that read the database BEFORE a revocation committed
// can write its (now wrong) row into the cache AFTER the revocation deleted the
// keys, and would be served for up to 30s. The marker carries the revocation's
// time; the guard discards any entry resolved at or before it. It outlives
// the longest an entry can survive, so it need not outlive anything else.
export const REVOCATION_MARKER_TTL_SECONDS = 120;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [50, 150];

function revocationKey(userId: string): string {
  return `session-revoked:${userId}`;
}

/**
 * Both the entry's `resolved_at` and the marker come from the API's own clock,
 * so an entry resolved within this margin AFTER a revocation is also discarded:
 * it costs one extra database read and covers clock skew between API instances.
 */
export const REVOCATION_SKEW_MARGIN_MS = 2_000;

/** True when a cached entry must not be trusted because the user was revoked after it was resolved. */
export async function isCacheEntryRevoked(redis: Redis, row: CachedSessionRow): Promise<boolean> {
  const resolvedAt = row.resolved_at;
  if (!isFreshResolution(resolvedAt)) return true;
  const marker = await redis.get(revocationKey(row.user_id));
  if (marker === null) return false;
  const revokedAt = Number(marker);
  return !Number.isSafeInteger(revokedAt) || revokedAt <= 0
    || resolvedAt <= revokedAt + REVOCATION_SKEW_MARGIN_MS;
}

function isFreshResolution(resolvedAt: unknown): resolvedAt is number {
  if (typeof resolvedAt !== "number" || !Number.isSafeInteger(resolvedAt)) return false;
  const age = Date.now() - resolvedAt;
  return age >= -REVOCATION_SKEW_MARGIN_MS && age < SESSION_CACHE_TTL_SECONDS * 1000;
}

/**
 * Called AFTER a revocation has committed: marks the user and deletes the known
 * entries. Retries briefly; returns false (and never throws) when Redis stayed
 * unreachable, so the caller can say so instead of reporting a clean success.
 * The 30s entry TTL is then the only bound, and only for routes guarded by
 * AuthGuard alone (permission-guarded routes re-read the database every time).
 */
export async function revokeUserSessionCache(redis: Redis, userId: string, tokenHashes: string[]): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      await redis.set(revocationKey(userId), String(Date.now()), "EX", REVOCATION_MARKER_TTL_SECONDS);
      await invalidateSessionCache(redis, tokenHashes);
      return true;
    } catch {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay !== undefined) await new Promise((r) => setTimeout(r, delay));
    }
  }
  return false;
}

export async function getCachedSession(
  redis: Redis,
  tokenHash: string,
): Promise<CachedSessionRow | null> {
  const raw = await redis.get(sessionCacheKey(tokenHash));
  if (!raw) return null;
  try {
    const row = JSON.parse(raw) as CachedSessionRow | null;
    return row && isFreshResolution(row.resolved_at) ? row : null;
  } catch {
    // Corrupt entry (shouldn't happen — we control every writer) — treat as
    // a miss rather than throw; the DB fallback is always correct.
    return null;
  }
}

export async function setCachedSession(
  redis: Redis,
  tokenHash: string,
  row: CachedSessionRow,
): Promise<void> {
  const resolvedAt = row.resolved_at;
  if (!isFreshResolution(resolvedAt)) return;
  // An old in-flight read cannot reset the lifetime of the row when it finally
  // writes, including after the revocation marker itself has expired.
  const ttl = SESSION_CACHE_TTL_SECONDS * 1000 - Math.max(0, Date.now() - resolvedAt);
  if (ttl <= 0) return;
  await redis.set(sessionCacheKey(tokenHash), JSON.stringify(row), "PX", ttl);
}

// The delete half of revokeUserSessionCache. Do NOT call this alone from a
// revocation path: without the marker, a concurrent request can repopulate
// the entry it resolved before the revocation committed and resurrect the
// session for up to 30s. Empty array is a safe no-op.
export async function invalidateSessionCache(
  redis: Redis,
  tokenHashes: string[],
): Promise<void> {
  if (tokenHashes.length === 0) return;
  await redis.del(...tokenHashes.map(sessionCacheKey));
}
