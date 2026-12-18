import { createHash } from "node:crypto";

import { ExecutionContext, Inject, Injectable, Optional } from "@nestjs/common";
import { ThrottlerGuard, type ThrottlerStorage } from "@nestjs/throttler";
import type Redis from "ioredis";

import { verifiedForwardedIp } from "./forwarded-client-ip.js";
import { REDIS_AUTH_CLIENT } from "./redis-auth.provider.js";
import { staffSessionToken } from "./staff-session-token.js";
import { readThrottleIdentity } from "./throttle-identity.js";

// Per-CLIENT throttling on Fly (2026-10-03, found while building the public
// Result Checker, docs/modules/phase-8.md §21.8).
//
// @nestjs/throttler keys each limit on `req.ip`. This API never sets Express
// `trust proxy` and runs behind Fly's proxy, so `req.ip` is the address the
// connection came from — Fly's proxy — rather than the family on the other
// end. Read that way, every per-IP limit (200/min globally, 5/min on student
// sign-in, 5/min on the checker) is shared by everyone at once: a busy
// results morning would start refusing the whole country after five checks a
// minute.
//
// Fly's proxy sets `Fly-Client-IP` to the address it accepted the connection
// from, on every request it forwards. That is the client this guard keys on.
// Where the header is absent — local dev, CI, tests — the socket address is
// the client, as before. If Fly were already presenting real client addresses
// as the socket address, the two are equal and this changes nothing.
//
// Self-hosted (docs/runbooks/vps-migration.md), there is no Fly proxy, and a
// `Fly-Client-IP` sent by a caller would be believed. CLIENT_IP_HEADER names
// the header to read instead (`x-real-ip`), which Caddy OVERWRITES on every
// request with the address it trusts (infra/vps/Caddyfile). Only ever name a
// header the proxy in front of the API sets itself; a header a caller can
// send is a header a caller can use to dodge every limit here.
//
// Not used for anything security-bearing beyond rate limiting: the per-identity
// lockouts (login-lockout.ts) key on what was typed, not on any address.
//
// ---------------------------------------------------------------------------
// Rekeying for a big school behind one NAT (Sprint A slice 1).
//
// A 150-staff school reaches us from ONE address (the school router). Keyed
// on address alone, the 200/min default was shared by the whole staff room
// and login's 10/min locked out the eleventh teacher to sign in that minute.
// Two named throttlers now run on every route (schoolKitThrottlers below,
// shared by app.module.ts and cbt-delivery-app.module.ts so the exam-day
// service cannot drift from the full API):
//
//   default  The limit every @Throttle override already names. Its key is
//            now, in order:
//              1. a verified session's identity (user+school, guardian+
//                 school, student+school — throttle-identity.ts), so each
//                 signed-in person has their own bucket wherever they are;
//              2. on the pre-auth credential routes, address+account, so
//                 150 staff signing in at once do not share one 10/min
//                 bucket, while guessing one account's password is still
//                 capped at 10/min from one address (and by the per-email
//                 guard / login lockout across addresses);
//              3. the client address, as before, for everything anonymous.
//   ip       A high per-address ceiling on top, whatever the identity: the
//            backstop that bounds a flood from one address (a lab, a NAT,
//            a bot) even when it presents many identities or accounts.
//            Sized for the largest legitimate shared address we qualify:
//            a 500-machine CBT lab syncing ~2/min each plus the final
//            burst, or 150 staff each loading pages — a few thousand a
//            minute. 12,000/min is ~200/s from one address on one route;
//            overridable without a rebuild. Credential routes override it
//            far lower (600/min) so cross-account password guessing from
//            one address stays bounded even though each account has its
//            own default bucket.
//
// Keys are per route as well as per tracker: @nestjs/throttler's generateKey
// includes the controller and handler names, so "200/min" was always
// 200/min on one endpoint, not across the API. That is unchanged.
//
// @SkipThrottle() with no argument skips only `default` in @nestjs/throttler
// v6, so routes exempt from throttling entirely (health, the Resend
// webhook) name both throttlers explicitly.
export const FLY_CLIENT_IP_HEADER = "fly-client-ip";

export function clientIpHeader(env: { CLIENT_IP_HEADER?: string } = process.env): string {
  return env.CLIENT_IP_HEADER?.trim().toLowerCase() || FLY_CLIENT_IP_HEADER;
}

export function clientIp(
  req: {
    headers?: Record<string, string | string[] | undefined>;
    ip?: string;
    socket?: { remoteAddress?: string };
  },
  // The guardian portal's server forwards the family's address, signed
  // (forwarded-client-ip.ts). Honoured only when it verifies; otherwise the
  // request is keyed as below, exactly as before.
  portal: { secret?: string; nowSeconds?: number } = {},
  header: string = FLY_CLIENT_IP_HEADER,
): string {
  const forwarded = verifiedForwardedIp(req.headers, portal.secret, portal.nowSeconds ?? Math.floor(Date.now() / 1000));
  if (forwarded) return forwarded;
  const raw = req.headers?.[header];
  const proxied = Array.isArray(raw) ? raw[0] : raw;
  if (typeof proxied === "string" && proxied.trim()) return proxied.trim();
  return req.ip ?? req.socket?.remoteAddress ?? "unknown";
}

/** The per-address ceiling throttler's name, for @Throttle/@SkipThrottle. */
export const IP_THROTTLER_NAME = "ip";

function ipCeilingPerMinute(env: { THROTTLE_IP_CEILING_PER_MINUTE?: string } = process.env): number {
  const n = Number(env.THROTTLE_IP_CEILING_PER_MINUTE);
  return Number.isInteger(n) && n >= 1 ? n : 12_000;
}

/**
 * The one throttler configuration, used by BOTH the full API and the
 * CBT-delivery service. Per-route @Throttle({ default: ... }) overrides keep
 * working unchanged; a route may also override `ip` (credential routes do).
 */
export function schoolKitThrottlers(storage: ThrottlerStorage) {
  return {
    throttlers: [
      { name: "default", ttl: 60_000, limit: 200 },
      { name: IP_THROTTLER_NAME, ttl: 60_000, limit: ipCeilingPerMinute() },
    ],
    storage,
  };
}

// Pre-auth routes keyed address+account. Matched on the path suffix so the
// api/v1 global prefix (and any future prefix) does not matter. Only routes
// whose body names the account being guessed at belong here; anything else
// anonymous stays keyed on address alone, so a tight public limit (the
// Result Checker's 5/min) cannot be dodged by inventing account names.
const ACCOUNT_KEYED_ROUTES: ReadonlyArray<{
  suffix: string;
  account: (body: Record<string, unknown>) => string | null;
}> = [
  // Staff + guardian sign-in and password-reset requests: the email, plus
  // the school code when the sign-in came through a school's own address —
  // the same email can be an account at two schools, and those are two
  // different people sharing a NAT. (Alternating with/without the code
  // reaches two buckets; the per-email guard's 20/15min still caps the
  // account across both.)
  ...["/auth/login", "/auth/mobile/login", "/auth/forgot-password", "/portal/login", "/portal/forgot-password"].map(
    (suffix) => ({
      suffix,
      account: (body: Record<string, unknown>) => {
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        if (!email) return null;
        const school = typeof body.schoolCode === "string" ? body.schoolCode.trim().toLowerCase() : "";
        return `email:${email}|${school}`;
      },
    }),
  ),
  // Student sign-in: school slug + admission number. Admission-number case
  // is NOT folded — a school may issue both "abc/1" and "ABC/1"
  // (student-portal.dto.ts) — so the bucket must not merge them either.
  {
    suffix: "/student-portal/login",
    account: (body) => {
      const slug = typeof body.schoolSlug === "string" ? body.schoolSlug.trim().toLowerCase() : "";
      const admission = typeof body.admissionNumber === "string" ? body.admissionNumber.trim() : "";
      return slug && admission ? `student:${slug}|${admission}` : null;
    },
  },
  // 2FA challenges: the challenge token already names one account's
  // half-finished sign-in, so the 5-per-5-minutes cap belongs on
  // address+token — 150 staff completing 2FA in the same five minutes are
  // 150 tokens, not one shared bucket. Invented tokens still meet the
  // route's `ip` override.
  ...["/auth/2fa/challenge", "/auth/mobile/2fa/challenge"].map((suffix) => ({
    suffix,
    account: (body: Record<string, unknown>) =>
      typeof body.challengeToken === "string" && body.challengeToken
        ? `challenge:${body.challengeToken}`
        : null,
  })),
];

function accountTracker(req: Record<string, unknown>, ip: string): string | null {
  const rawPath = typeof req.path === "string" ? req.path : typeof req.url === "string" ? req.url : "";
  const path = rawPath.split("?")[0] ?? "";
  const route = ACCOUNT_KEYED_ROUTES.find((r) => path.endsWith(r.suffix));
  if (!route) return null;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const account = route.account(body);
  if (!account) return null;
  // Hashed: the tracker is hashed again by generateKey before it reaches
  // Redis, but an email or admission number should not sit in any
  // intermediate string that could be logged.
  return `acct:${ip}:${createHash("sha256").update(account).digest("hex")}`;
}

// The session token exactly as the auth guards read it: bearer for every
// principal, plus the staff cookie under its Origin rule
// (staff-session-token.ts). Reusing that reader means a token the throttler
// can see is a token AuthGuard would consider, and vice versa.
function presentedToken(req: Record<string, unknown>): string | null {
  const headers = (req.headers ?? {}) as Record<string, string | string[] | undefined>;
  const found = staffSessionToken({
    header: (name: string) => {
      const raw = headers[name.toLowerCase()];
      return Array.isArray(raw) ? raw[0] : raw;
    },
  } as Parameters<typeof staffSessionToken>[0]);
  return found.kind === "token" ? found.token : null;
}

// getTracker cannot tell which named throttler is asking, so it returns both
// keys and generateKey (which is told the throttler's name) picks. The
// separator cannot appear in either part: identities and account trackers
// are built above, and an address contains no NUL.
const TRACKER_SEPARATOR = "\u0000";

@Injectable()
export class ClientIpThrottlerGuard extends ThrottlerGuard {
  // Property injection because ThrottlerGuard's own constructor arguments
  // (options, storage, reflector) are wired by ThrottlerModule; a subclass
  // constructor would have to redeclare their tokens. Optional so test
  // modules without RedisAuthModule still boot — identity keying then
  // degrades to address keying, as it does on any Redis failure.
  @Optional()
  @Inject(REDIS_AUTH_CLIENT)
  private readonly redis?: Redis;

  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    const ip = clientIp(
      req as Parameters<typeof clientIp>[0],
      { secret: process.env.PORTAL_PROXY_SECRET },
      clientIpHeader(),
    );

    let primary: string | null = null;
    const token = presentedToken(req);
    if (token) {
      // Identity only from a session an auth guard has already verified
      // (throttle-identity.ts). An unverified token earns nothing: it
      // falls through to the address/account keying below.
      primary = await readThrottleIdentity(
        this.redis,
        createHash("sha256").update(token).digest("hex"),
      );
    }
    primary ??= accountTracker(req, ip) ?? `ip:${ip}`;
    return `${primary}${TRACKER_SEPARATOR}${ip}`;
  }

  protected override generateKey(context: ExecutionContext, tracker: string, name: string): string {
    const [primary, ip] = tracker.split(TRACKER_SEPARATOR);
    const chosen = name === IP_THROTTLER_NAME && ip ? `ip:${ip}` : (primary ?? tracker);
    return super.generateKey(context, chosen, name);
  }
}
