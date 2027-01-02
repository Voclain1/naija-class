// Next.js Route Handler: proxies /portal/* to the NestJS API and manages the
// sk_portal_session HttpOnly cookie. Mirrors apps/web's
// src/app/api/auth/[...auth]/route.ts pattern closely (same catch-all +
// cookie-on-token-response shape), with two deliberate differences that
// follow directly from D5 (docs/modules/phase-4.md §7, locked 2026-07-12):
//
//   1. Cookie name is sk_portal_session, never sk_session — a session
//      issued by one app must be structurally distinct from the other's,
//      not just differently scoped (see ARCHITECTURE.md §12).
//   2. Domain is set EXPLICITLY to portal.schoolkit.ng, and ONLY when the
//      request's own Host header actually is that production host — same
//      conditional logic proven by slice 1's dev-cookie-check route
//      (deleted once this lands for real, per that route's own header
//      comment). On localhost or a Vercel preview URL, omitting `domain`
//      lets the browser default to the exact current host; setting
//      Domain=portal.schoolkit.ng from a different host would be silently
//      rejected by the browser, not just unhelpful.
//
// POST  .../login               — set cookie (login has no 2FA branch here)
// GET   .../invitations/:token  — proxied transparently, no cookie involved
// POST  .../invitations/:token/accept — set cookie (accept = auto-login)
// POST  .../logout              — CLEAR cookie on a 2xx (2026-08-27)
// POST  .../forgot-password     — proxied transparently, no cookie involved
// POST  .../reset-password      — proxied transparently, no cookie involved.
//                                 Reset deliberately does NOT establish a
//                                 session (see the API service's own comment),
//                                 so there is no token here to set.
// POST  .../messages/images     — Phase 9 / CP8.2: a multipart route.
//                                 The bytes and the browser's multipart
//                                 Content-Type are passed through unchanged
//                                 (one photo, compressed in the browser to
//                                 stay under Vercel's 4.5 MB request cap).
//                                 Bank transfer uploads below are also multipart.

import { boundedTransferBody } from "../../../../lib/bounded-transfer-body";
import { cookies, headers } from "next/headers";
import { NextRequest, NextResponse } from "next/server";

import { clientIpHeaders } from "@/lib/client-ip-signature";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api/v1";
const COOKIE_NAME = "sk_portal_session";
const COOKIE_MAX_AGE = 2_592_000; // 30 days — matches GUARDIAN_SESSION_TTL_MS server-side
const PRODUCTION_HOST = "portal.schoolkit.ng";
const MULTIPART_PATH = "messages/images";
const PHOTO_UPLOAD = /^students\/[a-f0-9-]+\/photo$/i;
const TRANSFER_UPLOAD = /^bank-transfer\/(?:checkouts\/[a-f0-9-]+\/claims|claims\/[a-f0-9-]+\/resubmit)$/i;

// The only sub-paths the proxy streams back as a file rather than JSON: a
// receipt PDF, an invoice PDF, and a child's invoices as one zip. Anything else
// is read as text below, and the content type must match what the path promises.
// Not exported: a Next route file may only export its handlers.
function binaryDownloadKind(subPath: string): { contentType: string; fallbackName: string } | null {
  if (/^students\/[\da-f-]{36}\/payments\/[\da-f-]{36}\/receipt\.pdf$/i.test(subPath)) return { contentType: "application/pdf", fallbackName: "receipt.pdf" };
  if (/^students\/[\da-f-]{36}\/invoices\/[\da-f-]{36}\/invoice\.pdf$/i.test(subPath)) return { contentType: "application/pdf", fallbackName: "invoice.pdf" };
  if (/^students\/[\da-f-]{36}\/invoices\.zip$/i.test(subPath)) return { contentType: "application/zip", fallbackName: "invoices.zip" };
  return null;
}
// Bug found 2026-07-17 during the guardian-invite manual test: a
// misconfigured NEXT_PUBLIC_API_URL made this route's fetch() fail with
// ECONNREFUSED, which was uncaught here, so Next.js returned its own
// generic (non-JSON) 500 page. The frontend's error handling then fell back
// to a generic "invitation not valid" message — actively misleading, since
// the real problem was this route never reaching the API at all, not a bad
// token. Catching it here and returning the same { error: { code, message
// } } envelope the rest of the app uses means the frontend's existing
// error-message parsing (which already reads body.error.message) surfaces
// the true cause instead of guessing.
async function forward(
  method: string,
  subPath: string,
  body: string | ArrayBuffer | undefined,
  sessionToken: string | undefined,
  host: string,
  forwardedFor: Record<string, string>,
  contentType = "application/json",
  idempotencyKey?: string,
): Promise<NextResponse> {
  // Logout is the ONLY sub-path that clears rather than (possibly) sets.
  // Matched here rather than in a separate route handler so every cookie
  // decision for the portal session stays in this one function — the cookie
  // attributes below (domain in particular) have to match exactly between
  // set and clear or the browser keeps a second, stale cookie.
  const isLogout = subPath === "logout";
  let resp: Response;
  let text: string;
  try {
    resp = await fetch(`${API_BASE}/portal/${subPath}`, {
      method,
      cache: "no-store",
      headers: {
        "Content-Type": contentType,
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
        // The parent's own address, signed, so the API's per-address limits
        // key on them rather than on this server (lib/client-ip-signature.ts).
        ...forwardedFor,
      },
      ...(body !== undefined ? { body } : {}),
    });
    const fileKind = method === "GET" && resp.ok ? binaryDownloadKind(subPath) : null;
    if (fileKind && resp.headers.get("content-type")?.split(";")[0] === fileKind.contentType) {
      return new NextResponse(resp.body, { headers: {
        "Content-Type": fileKind.contentType,
        "Content-Disposition": resp.headers.get("content-disposition") ?? `attachment; filename="${fileKind.fallbackName}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      } });
    }
    text = await resp.text();
  } catch (err) {
    console.error("[portal proxy] upstream fetch failed", err);
    return NextResponse.json(
      {
        error: {
          code: "UPSTREAM_UNREACHABLE",
          message: "Could not reach the server. Try again in a moment.",
        },
      },
      { status: 502 },
    );
  }

  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (err) {
    console.error("[portal proxy] upstream returned a non-JSON response", err);
    return NextResponse.json(
      {
        error: {
          code: "UPSTREAM_UNREACHABLE",
          message: "Could not reach the server. Try again in a moment.",
        },
      },
      { status: 502 },
    );
  }

  // login and invitations/:token/accept both return { token: string, ... }
  // on success. GET invitations/:token never has a token field, so the
  // cookie logic below is correctly a no-op for that path.
  const maybeToken =
    resp.ok &&
    data !== null &&
    typeof data === "object" &&
    "token" in (data as object) &&
    typeof (data as { token: unknown }).token === "string"
      ? (data as { token: string }).token
      : null;

  // Strip the raw token from the body the browser receives — unlike
  // apps/web's equivalent route, the portal never stores a token in client
  // JS at all (no in-memory activeToken, no /api/portal/session hydration
  // endpoint). The httpOnly cookie set below is the ONLY place the token
  // lives client-side; leaving it in the JSON body too would give an XSS
  // a second way to steal it, defeating half the point of httpOnly.
  const bodyForClient = maybeToken
    ? Object.fromEntries(Object.entries(data as object).filter(([key]) => key !== "token"))
    : data;

  // 204 (logout) carries no body, and a Response with a null-body status
  // MUST NOT be given one — NextResponse.json(null, { status: 204 }) throws.
  // Build the empty response explicitly for those statuses; cookies are set
  // on it below exactly the same way.
  const out =
    resp.status === 204 || resp.status === 304
      ? new NextResponse(null, { status: resp.status })
      : NextResponse.json(bodyForClient, { status: resp.status });

  if (subPath.includes("bank-transfer")) out.headers.set("Cache-Control", "private, no-store");

  if (maybeToken) {
    out.cookies.set(COOKIE_NAME, maybeToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: COOKIE_MAX_AGE,
      ...(host === PRODUCTION_HOST ? { domain: PRODUCTION_HOST } : {}),
    });
  }

  // Clear on a SUCCESSFUL logout only. The API has already deleted the
  // guardian_sessions row by this point, so the cookie is dead either way —
  // but clearing it on a FAILED logout would be actively worse than not
  // clearing: the browser would forget a token that is still live
  // server-side, leaving a session nobody can reach to revoke. On a failure
  // the cookie stays and the UI reports the failure, so the guardian can
  // retry and actually destroy the session.
  //
  // Attributes MUST mirror the set above (path, and domain on production) —
  // a Set-Cookie deletion only matches a cookie with the same name, path and
  // domain. Getting this wrong leaves the original cookie in place and the
  // "logout" silently does nothing in the browser.
  if (isLogout && resp.ok) {
    out.cookies.set(COOKIE_NAME, "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: 0,
      ...(host === PRODUCTION_HOST ? { domain: PRODUCTION_HOST } : {}),
    });
  }

  return out;
}

type Context = { params: Promise<{ portal: string[] }> };

export async function GET(req: NextRequest, ctx: Context): Promise<NextResponse> {
  const { portal } = await ctx.params;
  // The query string is forwarded (Phase 8 / CP1, 2026-09-13). Until then this
  // proxy silently DROPPED it — harmless while no portal GET took parameters,
  // but GET /portal/calendar requires ?from=&to=, and a dropped window would
  // surface as a baffling validation error. `search` is "" when there is none,
  // so every existing parameterless GET forwards exactly as before.
  const subPath = `${portal.join("/")}${req.nextUrl.search}`;
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(COOKIE_NAME)?.value;
  const headerList = await headers();
  const host = headerList.get("host") ?? "";
  return forward("GET", subPath, undefined, sessionToken, host, clientIpHeaders((name) => headerList.get(name)));
}

export async function POST(req: NextRequest, ctx: Context): Promise<NextResponse> {
  const { portal } = await ctx.params;
  const subPath = portal.join("/");
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(COOKIE_NAME)?.value;
  const headerList = await headers();
  const host = headerList.get("host") ?? "";
  const forwardedFor = clientIpHeaders((name) => headerList.get(name));
  const incomingType = req.headers.get("content-type") ?? "";
  if (TRANSFER_UPLOAD.test(subPath) && incomingType.startsWith("multipart/form-data")) {
    const body = await boundedTransferBody(req);
    if (body === null) {
      return NextResponse.json({ error: { code: "FILE_TOO_LARGE", message: "Proof must be 5 MiB or smaller." } }, { status: 413 });
    }
    return forward("POST", subPath, body, sessionToken, host, forwardedFor, incomingType, req.headers.get("idempotency-key") ?? undefined);
  }
  if ((subPath === MULTIPART_PATH || PHOTO_UPLOAD.test(subPath)) && incomingType.startsWith("multipart/form-data")) {
    return forward("POST", subPath, await req.arrayBuffer(), sessionToken, host, forwardedFor, incomingType);
  }
  const body = await req.text();
  return forward("POST", subPath, body, sessionToken, host, forwardedFor);
}
