import { readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { NextRequest } from "next/server";

import { WHAT_CHANGED_PATH } from "./lib/what-changed";
import {
  config,
  middleware,
  WHAT_CHANGED_PATH as MIDDLEWARE_WHAT_CHANGED_PATH,
  WHAT_CHANGED_ROBOTS_HEADER,
} from "./middleware";

// The edge session gate only runs for paths in config.matcher. Three times a new
// (admin) page shipped without a matcher line (/finance and /insights, fixed
// 2026-08-14; /events, /reports and /timetable, fixed 2026-09-14), each time
// despite a comment asking for it. This makes the omission a test failure.
//
// Every top-level directory of the (admin) route group is a URL segment that
// must be gated. Files (layout.tsx, loading.tsx) are not routes.
describe("edge middleware matcher", () => {
  it("gates every (admin) route directory", () => {
    const adminDir = join(__dirname, "app", "(admin)");
    const routes = readdirSync(adminDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    expect(routes.length).toBeGreaterThan(0);
    const missing = routes.filter((r) => !config.matcher.includes(`/${r}/:path*`));
    expect(missing, `(admin) routes missing from middleware config.matcher: ${missing.join(", ")}`).toEqual([]);
  });
});

// /what-changed sits outside (admin) (every signed-in role may read it), so
// the directory sweep above cannot see it. Pin its gate and its noindex
// header here instead (docs/modules/what-changed.md).
describe("what changed edge gate", () => {
  // No /staff prefix: Next strips the basePath from req.nextUrl.pathname
  // before middleware runs (see the note in middleware.ts), so the path
  // middleware sees for app.schoolkit.ng/staff/what-changed is this one.
  const url = "https://app.schoolkit.ng/what-changed";

  it("is in the matcher, at the same path the page links to", () => {
    expect(MIDDLEWARE_WHAT_CHANGED_PATH).toBe(WHAT_CHANGED_PATH);
    expect(config.matcher).toContain("/what-changed/:path*");
  });

  it("sends a signed-out visitor to sign-in, keeping the destination, with X-Robots-Tag noindex", () => {
    const res = middleware(new NextRequest(url));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login?next=%2Fwhat-changed");
    expect(res.headers.get("x-robots-tag")).toBe(WHAT_CHANGED_ROBOTS_HEADER);
    expect(WHAT_CHANGED_ROBOTS_HEADER).toContain("noindex");
  });

  it("lets a signed-in visitor through, still with X-Robots-Tag noindex", () => {
    const res = middleware(
      new NextRequest(url, { headers: { cookie: "sk_session=test-session" } }),
    );
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("does not stamp the header on other signed-in pages", () => {
    const res = middleware(
      new NextRequest("https://app.schoolkit.ng/dashboard", {
        headers: { cookie: "sk_session=test-session" },
      }),
    );
    expect(res.headers.get("x-robots-tag")).toBeNull();
  });
});
