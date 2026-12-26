import * as crypto from "node:crypto";
import { CanActivate, ExecutionContext, Inject, Injectable } from "@nestjs/common";
import type { Request } from "express";
import type Redis from "ioredis";

import { basePrisma } from "@school-kit/db";
import { UnauthorizedError } from "@school-kit/types";

import type { AuthContext } from "./auth-context";
import { REDIS_AUTH_CLIENT } from "./redis-auth.provider.js";
import { schoolSuspendedError } from "./school-suspension";
import { getCachedSession, isCacheEntryRevoked, setCachedSession } from "./session-cache.js";
import { resolveSchoolCode } from "../slug/school-code.js";
import { staffSessionToken } from "./staff-session-token.js";
import { rememberThrottleIdentity, staffThrottleIdentity } from "./throttle-identity.js";

// Staff AuthGuard. The token comes from `Authorization: Bearer` or, for the
// staff web app only, the sk_session HttpOnly cookie — see
// staff-session-token.ts for why the cookie is tied to the web app's Origin.
// Strictly case-sensitive `Bearer ` prefix.
//
// Why strict casing: HTTP says auth schemes are case-insensitive, but every
// production HTTP client we control sends "Bearer". Accepting `bearer` or
// `BEARER` would let lazy clients ship and create a moving target for any
// future swap to Better Auth's exact behaviour. Test coverage pins this.
//
// Why the SECURITY DEFINER function: `sessions` is under FORCE RLS and its
// policy joins through users.school_id. We cannot scope to a tenant before
// we know which tenant the token belongs to. `auth_resolve_session` is
// the single, audited escape hatch — see migration
// 20260516000000_add_auth_lookup_functions.
//
// What we DO attach to req.user: { sessionId, userId, schoolId }.
// What we DELIBERATELY DON'T: roles, permissions, email, name. Handlers
// that need permissions re-fetch via withTenant, which means a role
// revocation takes effect on the next request, not after the token expires.
//
// Redis session cache (2026-07-31, closing the #4 production-stall
// investigation in docs/deferred.md): every request used to pay a live
// Postgres round-trip here — measured as a consistent 150-350ms tax on
// EVERY call, not occasionally. Now checks the cache first; on a miss it
// falls back to the exact same DB path and populates the cache before
// returning. 30s TTL (session-cache.ts) is a safety net, not the primary
// revocation mechanism — every revocation path sets the per-user marker in
// session-cache.ts so a revoked session stops working immediately and a
// concurrent stale write cannot resurrect it. See session-cache.ts.
//
// A suspension TOMBSTONES the session rows (sessions.revoked_at) instead of
// deleting them, so this guard can still answer USER_INACTIVE ("your
// account is no longer active") rather than INVALID_SESSION ("sign in
// again") for a person the server will refuse at login. A tombstoned row
// never authenticates: after reactivation it answers INVALID_SESSION.
interface ResolveSessionRow {
  session_id: string;
  user_id: string;
  school_id: string;
  expires_at: Date;
  user_is_active: boolean;
  school_suspended: boolean;
  session_revoked_at: Date | null;
}

// A school address's code → its school id, for the check in canActivate. Remembered
// for a minute, so a busy staff area does not read `schools` per request; a
// changed address keeps resolving (old codes are never given to another
// school), so staleness is harmless. Unknown codes are not remembered, so a
// school created a moment ago is found at once.
const ADDRESS_CACHE_MS = 60_000;
const addressCache = new Map<string, { schoolId: string; at: number }>();

async function schoolIdForAddress(code: string): Promise<string | null> {
  const hit = addressCache.get(code);
  if (hit && Date.now() - hit.at < ADDRESS_CACHE_MS) return hit.schoolId;
  const schoolId = (await resolveSchoolCode(code))?.schoolId ?? null;
  if (schoolId === null) return null;
  if (addressCache.size > 5000) addressCache.clear();
  addressCache.set(code, { schoolId, at: Date.now() });
  return schoolId;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(REDIS_AUTH_CLIENT) private readonly redis: Redis) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthContext }>();

    // The code stays MISSING_BEARER_TOKEN for a missing cookie too: clients
    // already map it to "sign in", and it names no token kind they must learn.
    const found = staffSessionToken(req);
    if (found.kind === "missing") {
      throw new UnauthorizedError("MISSING_BEARER_TOKEN", "Authentication required.");
    }
    const rawToken = found.token;

    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    let row: ResolveSessionRow | null = null;

    // The cache is an optimisation, never a dependency: if Redis cannot be
    // read, fall back to the database, which is the truth. (Serving a stale
    // entry is impossible in that state — the read itself failed.)
    let cached = await getCachedSession(this.redis, tokenHash).catch(() => null);
    // A user revoked after this entry was resolved (suspension, sign-out
    // everywhere): ignore it and read the database, which is the truth.
    if (cached && (await isCacheEntryRevoked(this.redis, cached).catch(() => true))) cached = null;
    if (cached) {
      row = {
        session_id: cached.session_id,
        user_id: cached.user_id,
        school_id: cached.school_id,
        expires_at: new Date(cached.expires_at),
        user_is_active: cached.user_is_active,
        school_suspended: cached.school_suspended ?? false,
        session_revoked_at: cached.session_revoked_at ? new Date(cached.session_revoked_at) : null,
      };
    } else {
      // SECURITY DEFINER function — bypasses RLS for this lookup ONLY.
      // Returns at most one row.
      // Taken BEFORE the read, so a revocation that commits after it always
      // carries a later marker than this entry.
      const resolvedAt = Date.now();
      const rows = await basePrisma.$queryRaw<ResolveSessionRow[]>`
        SELECT * FROM auth_resolve_session(${tokenHash})
      `;
      row = rows[0] ?? null;
      if (row && !row.session_revoked_at && row.user_is_active && !row.school_suspended) {
        // Only live, active, unsuspended results are cached — an invalid,
        // revoked or deactivated token always re-checks the DB, so the
        // session-end reason can never be a stale cached one.
        await setCachedSession(this.redis, tokenHash, {
          session_id: row.session_id,
          user_id: row.user_id,
          school_id: row.school_id,
          expires_at: row.expires_at.toISOString(),
          user_is_active: row.user_is_active,
          school_suspended: row.school_suspended,
          session_revoked_at: null,
          resolved_at: resolvedAt,
        }).catch(() => undefined);
      }
    }

    if (!row) {
      // Platform support session fallback (setup-only, 60 minutes). Resolved
      // fresh every request -- never cached -- so revocation/expiry and the
      // is_platform_admin flag take effect immediately.
      const supportRows = await basePrisma.$queryRaw<Array<{
        support_session_id: string; school_id: string; platform_admin_user_id: string;
        scope: string; reason: string; expires_at: Date; revoked_at: Date | null;
        is_platform_admin: boolean; user_is_active: boolean; school_suspended: boolean;
      }>>`SELECT * FROM platform_support_resolve_session(${tokenHash})`;
      const s = supportRows[0];
      if (!s || s.revoked_at || s.scope !== "SETUP" || !s.is_platform_admin) {
        throw new UnauthorizedError("INVALID_SESSION", "Session is invalid or has been revoked.");
      }
      if (s.expires_at.getTime() <= Date.now()) throw new UnauthorizedError("SESSION_EXPIRED", "Support access has expired. Please enter again from Platform admin.");
      if (!s.user_is_active) throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
      if (s.school_suspended) throw schoolSuspendedError();
      if (found.schoolCode !== undefined && (await schoolIdForAddress(found.schoolCode)) !== s.school_id) {
        throw new UnauthorizedError("INVALID_SESSION", "Session is invalid or has been revoked.");
      }
      req.user = {
        sessionId: s.support_session_id, userId: s.platform_admin_user_id, schoolId: s.school_id,
        support: { supportSessionId: s.support_session_id, scope: "SETUP", reason: s.reason, expiresAt: s.expires_at.toISOString() },
      };
      return true;
    }

    if (row.session_revoked_at) {
      // Ended by a suspension. While the account is still deactivated, say
      // so — never promise that signing in again will help. After
      // reactivation the old credential stays dead as an ordinary revoked
      // session; only a fresh sign-in works.
      if (!row.user_is_active) {
        throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
      }
      throw new UnauthorizedError("INVALID_SESSION", "Session is invalid or has been revoked.");
    }

    if (row.expires_at.getTime() <= Date.now()) {
      // We do NOT delete the row here — keeps the guard hot path read-only.
      // A daily sweeper (see docs/deferred.md) will clean up.
      throw new UnauthorizedError("SESSION_EXPIRED", "Session has expired. Please sign in again.");
    }

    if (!row.user_is_active) {
      throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
    }

    // Platform-admin suspension of the whole school (2026-10-07). Within the
    // 30-second session cache, like user_is_active above.
    if (row.school_suspended) {
      throw schoolSuspendedError();
    }

    // The cookie sent from a school's own address (staff-session-token.ts):
    // only a session of that school. Any other is refused as if signed out,
    // so the staff area there asks for that school's sign-in.
    if (found.schoolCode !== undefined && (await schoolIdForAddress(found.schoolCode)) !== row.school_id) {
      throw new UnauthorizedError("INVALID_SESSION", "Session is invalid or has been revoked.");
    }

    req.user = {
      sessionId: row.session_id,
      userId: row.user_id,
      schoolId: row.school_id,
    };
    // Rate-limit bucketing only (throttle-identity.ts): the global throttler
    // runs before this guard, so it keys later requests on the identity
    // recorded here instead of the school's shared NAT address. Fire and
    // forget — never delay or fail a verified request for it.
    void rememberThrottleIdentity(this.redis, tokenHash, staffThrottleIdentity(row.school_id, row.user_id));
    return true;
  }
}
