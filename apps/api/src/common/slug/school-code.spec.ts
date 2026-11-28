import { describe, expect, it } from "vitest";

import { isInternalTestSchoolSlug, normaliseCode } from "./school-code.js";

// Search indexing policy for school addresses (docs/technical-seo.md,
// "Sitemap index"). Pure: the sitemap index filter itself reads the
// database, but which slugs count as internal test schools must not.

describe("isInternalTestSchoolSlug", () => {
  it("flags the internal test and demo schools found in the live sitemap index", () => {
    // Every one of these was listed in https://portal.schoolkit.ng/sitemap.xml
    // on 2026-11-28 (SEO Sprint 1 audit).
    for (const slug of ["test-school", "test-school-new", "test-school-nigeria", "schoolkit-test-school", "db-check-1785792821"]) {
      expect(isInternalTestSchoolSlug(slug), slug).toBe(true);
    }
  });

  it("flags the bare and demo forms, case-insensitively", () => {
    expect(isInternalTestSchoolSlug("test")).toBe(true);
    expect(isInternalTestSchoolSlug("demo")).toBe(true);
    expect(isInternalTestSchoolSlug("demo-school")).toBe(true);
    expect(isInternalTestSchoolSlug("Test-School")).toBe(true);
  });

  it("leaves real schools alone, including ones whose names contain the words", () => {
    for (const slug of ["greenfield", "testimony-academy", "demonstration-model-school", "latest-news-college", "schoolkit-testimonials-school"]) {
      // "schoolkit-testimonials-school" starts with "schoolkit-test" but not
      // with the "schoolkit-test-" prefix: the hyphen is part of the pattern.
      expect(isInternalTestSchoolSlug(slug), slug).toBe(false);
    }
  });

  it("normalises codes the way resolution does", () => {
    expect(normaliseCode("  Test-School ")).toBe("test-school");
    expect(isInternalTestSchoolSlug(normaliseCode("  Test-School "))).toBe(true);
  });
});
