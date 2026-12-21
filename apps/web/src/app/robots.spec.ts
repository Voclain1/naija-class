import { describe, expect, it } from "vitest";

import robots from "./robots";

// The staff app's robots policy (docs/technical-seo.md, "Staff app host"):
// the public entry pages stay CRAWLABLE so Google can fetch them and see
// the root layout's noindex (a noindex on a robots-blocked URL is never
// seen); everything else in the signed-in app stays disallowed. Before
// SEO Sprint 1 the host answered robots.txt with a redirect to a 404;
// the first version of this file then disallowed everything, which would
// have hidden the entry pages' noindex from crawlers forever.
describe("staff app robots.txt", () => {
  it("allows exactly the public entry pages, the help guide and render assets, disallows the rest", () => {
    expect(robots()).toEqual({
      rules: {
        userAgent: "*",
        allow: ["/staff/login", "/staff/signup", "/staff/forgot-password", "/staff/super-admin/login", "/staff/help/guide", "/staff/_next/static/"],
        disallow: "/",
      },
    });
  });

  it("writes every allow as a host-root path under /staff/", () => {
    // This app lives under the /staff basePath: an app-relative allow like
    // "/login" would match nothing at the host root, and the noindex on the
    // real /staff/login would stay unseen — the mistake this test exists
    // to catch.
    const { allow } = robots().rules as { allow: string[] };
    for (const path of allow) expect(path.startsWith("/staff/"), path).toBe(true);
  });

  it("never allows a prefix that would open the whole app", () => {
    // "/staff/" as an Allow would prefix-match every staff URL and defeat
    // the disallow; "/" would open the host. Neither may ever appear.
    const { allow } = robots().rules as { allow: string[] };
    expect(allow).not.toContain("/staff/");
    expect(allow).not.toContain("/");
    expect(allow).not.toContain("/staff");
  });
});

describe("help guide indexing decision (2026-12-21)", () => {
  it("allows only the guide path under /staff/help, so its noindex can be seen", () => {
    // The guide is public by link (sent to schools before sign-up) but is
    // not a search surface: noindex, nofollow on the page, crawlable here
    // so the noindex is honoured — the #572 entry-page reasoning. Allowing
    // "/staff/help" or "/staff/help/" would open more than the guide.
    const { allow } = robots().rules as { allow: string[] };
    expect(allow).toContain("/staff/help/guide");
    expect(allow).not.toContain("/staff/help");
    expect(allow).not.toContain("/staff/help/");
  });
});
