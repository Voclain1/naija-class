import { describe, expect, it } from "vitest";

import robots from "./robots";

// The staff app is signed-in only (docs/technical-seo.md): its robots.txt
// must disallow everything, so app.schoolkit.ng stops answering crawlers
// with a redirect to a 404 (live-audited 2026-11-28, SEO Sprint 1).
describe("staff app robots.txt", () => {
  it("disallows every path for every crawler", () => {
    expect(robots()).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });
});
