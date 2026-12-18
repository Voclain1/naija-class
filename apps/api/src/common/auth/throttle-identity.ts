import type Redis from "ioredis";

// Who a session token belongs to, remembered for RATE-LIMIT BUCKETING ONLY
// (Sprint A slice 1: a big school's 150 staff share one NAT address, so
// per-address limits throttled the whole staff room as one person).
//
// Why this exists: the global throttler is an APP_GUARD, and Nest runs global
// guards BEFORE controller/route guards — so when ClientIpThrottlerGuard
// keys a request, AuthGuard has not run yet and req.user does not exist.
// Session tokens here are opaque (sha256 lookup, sessions.ts), not JWTs, so
// there is no claim to decode either — and an unverified claim would be the
// wrong thing to trust anyway.
//
// Instead, each auth guard, AFTER it has verified the session against the
// database/cache exactly as before, records tokenHash -> identity here. The
// throttler reads it on later requests and keys the per-identity limit on
// user+school. Properties that make this safe:
//
//   - Only a VERIFIED session ever writes an entry. A forged or rotated
//     bearer token finds nothing and is keyed on its address, exactly as
//     before — it cannot mint itself a fresh bucket per request.
//   - The value is used ONLY to choose a rate-limit bucket. It is never
//     authorization: AuthGuard still resolves and checks the session on
//     every request, and a stale entry (revoked session, deactivated user)
//     at worst keeps that token in its own bucket until the TTL lapses
//     while AuthGuard refuses it.
//   - Keyed by the token's sha256, the same hash the session tables store;
//     the raw token is never written to Redis by this module.
//   - Fire-and-forget writes and fail-open reads: Redis trouble degrades to
//     per-address keying (today's behaviour), never to a refused request
//     from this module. (The throttler storage itself still fails as it
//     did before; that is unchanged.)
//
// First request of a session (just signed in, or idle past the TTL) has no
// entry yet and is keyed on the address; the auth guard writes the entry on
// that same request, so the rest of the session is keyed per identity. One
// address-keyed hit per person per idle period is sized into the limits
// (150 staff returning at once is under the 200/min default).
export const THROTTLE_IDENTITY_TTL_SECONDS = 600;

function throttleIdentityKey(tokenHash: string): string {
  return `thr-id:${tokenHash}`;
}

// Identity strings are namespaced by principal so a staff user, a guardian
// and a student can never share a bucket even if ids collided across tables.
export function staffThrottleIdentity(schoolId: string, userId: string): string {
  return `u:${schoolId}:${userId}`;
}

export function guardianThrottleIdentity(schoolId: string, guardianId: string): string {
  return `g:${schoolId}:${guardianId}`;
}

export function studentThrottleIdentity(schoolId: string, studentId: string): string {
  return `s:${schoolId}:${studentId}`;
}

const IDENTITY_SHAPE = /^[ugs]:[^:\s]{1,64}:[^:\s]{1,64}$/;

/** Record a verified session's bucketing identity. Never throws. */
export async function rememberThrottleIdentity(
  redis: Redis | undefined,
  tokenHash: string,
  identity: string,
): Promise<void> {
  if (!redis || !IDENTITY_SHAPE.test(identity)) return;
  try {
    await redis.set(throttleIdentityKey(tokenHash), identity, "EX", THROTTLE_IDENTITY_TTL_SECONDS);
  } catch {
    // Bucketing is an optimisation; losing the write costs one
    // address-keyed window, not the request.
  }
}

/** The bucketing identity for a token hash, or null. Never throws. */
export async function readThrottleIdentity(
  redis: Redis | undefined,
  tokenHash: string,
): Promise<string | null> {
  if (!redis) return null;
  try {
    const value = await redis.get(throttleIdentityKey(tokenHash));
    // Validate the shape on read too: only our own writers should produce
    // these, and anything else in Redis must not become a bucket key.
    return value && IDENTITY_SHAPE.test(value) ? value : null;
  } catch {
    return null;
  }
}
