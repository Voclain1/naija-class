import { NextResponse, type NextRequest } from "next/server";

import { schoolCodeFromHost, STAFF_URL } from "./lib/school-host";

// Not imported from lib/portal-path.ts, which is a client module.
const PARENTS_PREFIX = "/parents";
// The staff web app's base path (apps/web/next.config.mjs).
const STAFF_PREFIX = "/staff";

// Route protection for the guardian portal.
//
// WHY THIS DID NOT EXIST BEFORE, and why it does now. Until 2026-08-27 the
// portal had NO middleware at all: every protected page was a client
// component that fetched its data on mount and did router.replace("/login")
// on a 401. That is a real check — the API is the authority and it was
// always being asked — but it has two consequences that matter once there is
// a Sign out button to press:
//
//   1. The authenticated shell RENDERS FIRST and is replaced a moment later.
//      On a slow connection a signed-out visitor to /students/<id> sees the
//      page furniture before it disappears. Nothing sensitive is in it (the
//      data is what 401s), but it reads as though access was granted.
//   2. There was nowhere to make a decision BEFORE the document was served,
//      which is what "prevent Back from exposing authenticated data" needs.
//
// This mirrors apps/web/src/middleware.ts deliberately, including its own
// central caveat: the cookie's PRESENCE is all that is checked here, never
// its validity. A forged or expired sk_portal_session gets past middleware
// and is then rejected by the API on the page's own fetch — which is the
// real gate, and remains so. Middleware is a UX and defence-in-depth layer,
// not the authorization boundary. Treating it as the boundary would be a
// mistake: the token is opaque here (validating it means a DB round-trip
// through the SECURITY DEFINER resolver, which is exactly what the API does).
const COOKIE_NAME = "sk_portal_session";
const STUDENT_COOKIE_NAME = "sk_student_session";

// The signed-in surfaces. Since 2026-10-22 middleware runs on every page (a
// school's own address is routed below), so this list, not the matcher, now
// decides which paths need a session.
const PROTECTED = [/^\/$/, /^\/students(\/|$)/, /^\/calendar$/, /^\/messages(\/|$)/, /^\/settings$/, /^\/store$/, /^\/announcements(\/|$)/];

export function middleware(req: NextRequest): NextResponse {
  const code = schoolCodeFromHost(req.headers.get("host"));
  if (/^\/(?:parents\/)?pay\//.test(req.nextUrl.pathname)) {
    const response = code ? schoolAddress(req, code) : NextResponse.next();
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
    return response;
  }
  if (code) return schoolAddress(req, code);
  if (req.nextUrl.pathname === "/student") return requireStudentSession(req);
  if (!PROTECTED.some((re) => re.test(req.nextUrl.pathname))) return NextResponse.next();
  return requireSession(req);
}

// A school's own address, "<code>.schoolkit.ng" (docs/modules/school-addresses.md).
// It serves the school's public pages, and since 2026-10-23 the parents' pages
// under /parents (docs/modules/school-hosted-apps.md):
//   /                 the school's front page
//   /apply[/...]      the admission form and its tracking pages
//   /results          the result checker
//   /news[/<post>]    the school's news (docs/modules/school-website.md)
//   /gallery          its photo gallery
//   /share-image, /school-logo  the link-preview picture and a stable logo link;
//                     /robots.txt and /sitemap.xml are answered by their own
//                     routes, which read the host (the matcher skips .txt/.xml)
//   /id/...           ID card checks, as anywhere
//   /parents[/...]    the parents' pages, signed in at this address only (the
//                     session cookie is host-only here)
// Any other path is a parents' page reached without the prefix (an older
// link, or one followed before the page had read its address), and is sent
// to its /parents form.
function schoolAddress(req: NextRequest, code: string): NextResponse {
  const path = req.nextUrl.pathname;
  const rewrite = (to: string) => {
    const url = req.nextUrl.clone();
    url.pathname = to;
    return NextResponse.rewrite(url);
  };
  if (path === "/") return rewrite(`/school/${code}`);
  if (path === "/apply" || path.startsWith("/apply/")) return rewrite(`/apply/${code}${path.slice("/apply".length)}`);
  if (path === "/results") return rewrite(`/result-checker/${code}`);
  if (path === "/news" || /^\/news\/[0-9a-f-]{36}$/i.test(path) || path === "/gallery") return rewrite(`/school/${code}${path}`);
  // For search engines and link previews (docs/modules/school-website.md, "Search").
  if (path === "/share-image" || path === "/school-logo") return rewrite(`/school/${code}${path}`);
  if (path.startsWith("/id/")) return NextResponse.next();
  // Student sign-in/home on the school's own address (2026-12-21): short
  // paths like /parents, guarded by the student cookie, never the
  // guardian one.
  if (path === "/student/login") return rewrite("/student/login");
  if (path === "/student") return requireStudentSession(req, () => rewrite("/student"));
  if (path === STAFF_PREFIX || path.startsWith(`${STAFF_PREFIX}/`)) return staffArea(req, path);
  if (path === PARENTS_PREFIX || path.startsWith(`${PARENTS_PREFIX}/`)) {
    const inner = path.slice(PARENTS_PREFIX.length) || "/";
    // Another school's public pages are never served inside this one's.
    if (PUBLIC_ONLY.some((re) => re.test(inner))) return NextResponse.redirect(new URL("/", req.url));
    if (!PROTECTED.some((re) => re.test(inner))) return rewrite(inner);
    return requireSession(req, () => rewrite(inner), `${PARENTS_PREFIX}/login`);
  }
  const target = req.nextUrl.clone();
  target.pathname = `${PARENTS_PREFIX}${path}`;
  return NextResponse.redirect(target);
}

// The staff area at a school's address: the staff web app, whose base path is
// /staff, served through this host (Next.js multi-zones). The forwarded
// request names this address in x-schoolkit-host, so the staff app's own
// redirects stay on it (apps/web/src/lib/public-origin.ts). New-school sign-up
// and SchoolKit's super-admin are never served at a school's address.
function staffArea(req: NextRequest, path: string): NextResponse {
  if (/^\/staff\/(super-admin|signup)(\/|$)/.test(path)) {
    return NextResponse.redirect(new URL(`${STAFF_PREFIX}/login`, req.url));
  }
  const headers = new Headers(req.headers);
  headers.set("x-schoolkit-host", req.headers.get("host") ?? "");
  return NextResponse.rewrite(new URL(`${STAFF_URL}${path}${req.nextUrl.search}`), { request: { headers } });
}

// The portal's pages that take a school code in the path. At a school's
// address they are reached by their short forms above, never under /parents.
const PUBLIC_ONLY = [/^\/school(\/|$)/, /^\/apply(\/|$)/, /^\/result-checker(\/|$)/];

function requireStudentSession(
  req: NextRequest,
  pass: () => NextResponse = () => NextResponse.next(),
): NextResponse {
  if (!req.cookies.get(STUDENT_COOKIE_NAME)?.value) {
    const login = new URL("/student/login", req.url);
    const code = schoolCodeFromHost(req.headers.get("host"));
    if (code) login.searchParams.set("school", code);
    return NextResponse.redirect(login);
  }
  const res = pass();
  res.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.headers.set("Pragma", "no-cache");
  return res;
}

function requireSession(
  req: NextRequest,
  pass: () => NextResponse = () => NextResponse.next(),
  loginPath = "/login",
): NextResponse {
  const hasSession = Boolean(req.cookies.get(COOKIE_NAME)?.value);

  if (!hasSession) {
    const login = new URL(loginPath, req.url);
    // Preserve the intended destination so a guardian who followed a link to
    // a specific child (or clicked one in a reminder email) lands there after
    // signing in, rather than on a generic home screen. Only the path+query
    // is carried, never an absolute URL — see the `next` handling in
    // login/page.tsx for the open-redirect guard on the way back out.
    const target = `${req.nextUrl.pathname}${req.nextUrl.search}`;
    if (target && target !== "/" && target !== PARENTS_PREFIX) {
      login.searchParams.set("next", target);
    }
    const res = NextResponse.redirect(login);
    // Belt and braces: if the cookie is absent because it EXPIRED rather
    // than because the visitor never had one, make sure no stale copy
    // lingers under a different attribute set.
    res.cookies.delete(COOKIE_NAME);
    return res;
  }

  const res = pass();
  // Authenticated pages must not sit in a shared browser's disk cache or be
  // restorable from the back/forward cache after sign-out. This is the other
  // half of the shared-device story: the Sign out button destroys the
  // session server-side, and these headers stop the already-rendered
  // document being handed back by the browser afterwards.
  res.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.headers.set("Pragma", "no-cache");
  return res;
}

// PROTECTED (above) is the gate: only the authenticated surfaces. /calendar
// joined on 2026-09-13 (Phase 8 / CP1) and /announcements in the QA
// hardening pass — both are authenticated like the others,
// and needs the same no-store headers on a shared device. Until 2026-10-22
// this list was the matcher itself.
//
// NOT protected, and each for a reason:
//   /login                     — the destination of the redirect; matching it
//                                would loop.
//   /invitations/:token        — public by design, the token is the auth.
//   /student-invite/:token     — same.
//   /reset-password/:token     — same; a guardian resetting a password has no
//                                session, which is the entire point.
//   /payments/callback         — Paystack redirects here from its own domain.
//                                It reads a reference from the query string
//                                and verifies it against the API; forcing a
//                                login redirect mid-payment-return would
//                                strand a parent who has just paid.
//   /api/*                     — the proxy route handles its own auth by
//                                forwarding (or not forwarding) the cookie.
//
// The matcher now takes every page (2026-10-22), because a school's address can
// arrive on any path; Next's own files, the API proxy and static assets stay
// out. Which pages need a session is the PROTECTED list above.
//
// /staff/:path* is listed on its own because the first pattern skips image
// files, and the staff app's own images (/staff/brand/…) must be forwarded too.
export const config = {
  matcher: ["/((?!_next/|api/|favicon|.*\\.(?:png|jpg|jpeg|svg|webp|ico|txt|xml)$).*)", "/staff/:path*"],
};
