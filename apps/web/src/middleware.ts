// Edge middleware — first-pass session gate.
//
// Paths are derived from the actual directory tree:
//   (admin) route group → /dashboard, /settings/*, /students/*, /staff/*,
//                          /guardians/*, /enrollments/*, /report-cards/*,
//                          /finance/*, /insights/*, /events/*, /reports/*,
//                          /timetable/*, /gradebook/*
//   (teacher) route group → /teacher/*
//   what-changed        → the signed-in "What's new" page (real URL
//                          segment, outside (admin)/(teacher) so every role
//                          can read it; docs/modules/what-changed.md).
//   super-admin/dashboard → the platform-admin surface (real URL segment,
//                          not a route group — see CLAUDE.md's "Platform
//                          super-admin" note). Gated on its OWN cookie,
//                          sk_platform_session, entirely separate from
//                          sk_session — a staff session cookie alone
//                          satisfies neither gate for the other's routes.
//
// Deliberately NOT included:
//   /onboarding          — accessed immediately after signup, before the
//                          session cookie exists; gating it breaks signup.
//   /invitations         — public invitation-accept pages; unauthenticated
//                          users land here from email links.
//   /login /signup /debug — already public or dev-only.
//   /super-admin/login   — the platform-admin surface's own public login
//                          page; gating it would make signing in impossible.
//   /api/*               — our own route handlers; they do their own auth.
//
// The matcher config is the gate: the middleware function never even runs
// for un-listed paths, so there is no in-function path check needed.

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { publicOrigin } from "./lib/public-origin";

const COOKIE_NAME = "sk_session";
const PLATFORM_ADMIN_COOKIE_NAME = "sk_platform_session";

// Redirects are built on the address the browser is on: at a school's own
// address, that school's, not ours (lib/public-origin.ts). The paths here are
// without the base path (/staff), as req.nextUrl.pathname is.
function redirectTo(req: NextRequest, path: string, search = ""): NextResponse {
  const url = new URL(`${req.nextUrl.basePath}${path}${search}`, publicOrigin(req.headers, req.nextUrl.origin));
  return NextResponse.redirect(url);
}

// /what-changed is signed-in only AND kept out of search engines. The
// page carries noindex metadata (and the root layout's, and robots.ts
// disallows the path), but a crawler that is disallowed never fetches the
// page to see that metadata — so the header below is the signal that
// travels with every response for this path, including the sign-in
// redirect an unauthenticated fetch gets. It is in no sitemap.
export const WHAT_CHANGED_PATH = "/what-changed";
export const WHAT_CHANGED_ROBOTS_HEADER = "noindex, nofollow";

function withWhatChangedRobotsHeader(req: NextRequest, res: NextResponse): NextResponse {
  if (
    req.nextUrl.pathname === WHAT_CHANGED_PATH ||
    req.nextUrl.pathname.startsWith(`${WHAT_CHANGED_PATH}/`)
  ) {
    res.headers.set("X-Robots-Tag", WHAT_CHANGED_ROBOTS_HEADER);
  }
  return res;
}

export function middleware(req: NextRequest): NextResponse {
  if (req.nextUrl.pathname.startsWith("/super-admin")) {
    if (req.cookies.has(PLATFORM_ADMIN_COOKIE_NAME)) return NextResponse.next();
    return redirectTo(req, "/super-admin/login");
  }

  if (req.cookies.has(COOKIE_NAME)) {
    return withWhatChangedRobotsHeader(req, NextResponse.next());
  }

  // Remember where they were going (F-10). Before this, the destination was
  // simply lost — and worse, `clone()` kept the ORIGINAL query string while
  // replacing only the pathname, so a visit to /students/123?tab=fees landed
  // on /login?tab=fees: the half that mattered discarded, the half that did
  // not carried along. Build the URL explicitly instead.
  //
  // Only the path+query is carried, never an absolute URL. The login page
  // re-validates it with isSafeNextPath before navigating, so this side is a
  // convenience and that side is the guard.
  const target = `${req.nextUrl.pathname}${req.nextUrl.search}`;
  const params = new URLSearchParams();
  if (target && target !== "/" && !target.startsWith("/login")) params.set("next", target);
  const query = params.toString();
  return withWhatChangedRobotsHeader(req, redirectTo(req, "/login", query ? `?${query}` : ""));
}

export const config = {
  matcher: [
    "/dashboard/:path*",
    "/settings/:path*",
    "/students/:path*",
    "/staff/:path*",
    // Staff attendance (2026-12-19), added in the same PR as the page.
    "/staff-attendance/:path*",
    "/hr/:path*",
    "/guardians/:path*",
    "/enrollments/:path*",
    "/report-cards/:path*",
    // Added 2026-08-14. The whole (admin) Finance section had been missing
    // from this matcher since Phase 3 — an omission, not a decision: every
    // other (admin) path is listed, and /finance/* has no reason to be
    // public. Nothing leaked (RequireAuth in (admin)/layout.tsx bounces the
    // client, and the API rejects unauthenticated calls), but the edge gate
    // was skipping the money pages. Surfaced while moving Fee Catalog and
    // Discounts here from /settings/finance/* — without this line that move
    // would have taken two pages OUT of the edge gate's coverage.
    "/finance/:path*",
    // Same omission, found in the same sweep: /insights shipped in Phase 5 /
    // Slice 8 and was never added here either. It reports class-and-subject
    // rankings across the school — management information about colleagues'
    // work, gated on `insight.read`, which neither bursar nor teacher holds.
    // At this point every (admin) route IS listed; a new one should be added
    // here in the same PR that creates it.
    "/insights/:path*",
    // Same omission a third time, found 2026-09-14 during Phase 8 CP3's
    // production verification: /events (CP1), /reports (CP2) and /timetable
    // (CP3) each shipped without a line here, despite the note above. Nothing
    // leaked — RequireAuth and the API's 401 held — but the edge gate skipped
    // them. middleware.spec.ts now fails when an (admin) route directory is
    // missing from this list, so a note is no longer the only guard.
    "/events/:path*",
    "/reports/:path*",
    "/timetable/:path*",
    // Owner/admin gradebook, added 2026-09-15 in the same PR as the page.
    "/gradebook/:path*",
    // Announcements, added 2026-09-24 in the same PR as the page — this time
    // because middleware.spec.ts refused the PR without it, which is the
    // whole point of that spec existing.
    "/announcements/:path*",
    // School news, the staff reading view of announcements (2026-10-19).
    "/news/:path*",
    // ID cards (2026-10-19).
    "/id-cards/:path*",
    // The homework lookup, added 2026-10-14 in the same PR as the page.
    "/homework/:path*",
    // Behaviour incidents (Phase 9 / CP2.2), added in the same PR as the page.
    "/behaviour/:path*",
    // Health records (Phase 9 / CP3.1), added in the same PR as the page.
    "/health/:path*",
    // The sickbay log (Phase 9 / CP3.3), added in the same PR as the page.
    "/sickbay/:path*",
    // Transport (Phase 9 / CP5.2), added in the same PR as the page.
    "/transport/:path*",
    // The library (Phase 9 / CP6.1), added in the same PR as the pages.
    "/library/:path*",
    // The school store (2026-10-19), added in the same PR as the pages.
    "/store/:path*",
    // Hostels (Phase 9 / CP6b.1), added in the same PR as the pages.
    "/hostels/:path*",
    // Boarding (Phase 9 / CP6b.2), added in the same PR as the page.
    "/boarding/:path*",
    // Admissions (Phase 9 / CP7.1), added in the same PR as the pages.
    "/admissions/:path*",
    // Messages (Phase 9 / CP8.1), added in the same PR as the pages.
    "/messages/:path*",
    // Smart Attendance (issue #618): the admin workspace and the dedicated
    // gate operator surface are both authenticated; station assignment, not
    // a teacher/admin role, decides scanner access inside /gate.
    "/smart-attendance/:path*",
    "/gate/:path*",
    "/teacher/:path*",
    // "What's new" (2026-12-19): signed-in only, every role. Added in the
    // same PR as the page; middleware.spec.ts pins it because this route
    // sits outside (admin), so that spec's directory sweep cannot see it.
    "/what-changed/:path*",
    "/super-admin/dashboard/:path*",
  ],
};
