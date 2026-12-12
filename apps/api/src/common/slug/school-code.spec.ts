import { describe, expect, it } from "vitest";

import { isInternalTestSchoolSlug, normaliseCode, schoolSearchEligibility, type SchoolSearchEligibilityInput } from "./school-code.js";

// Search indexing policy for school addresses (docs/technical-seo.md,
// "School indexing policy"). Pure: the sitemap index filter itself reads
// the database, but which schools count as indexable must not.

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

describe("schoolSearchEligibility", () => {
  const school = (over: Partial<SchoolSearchEligibilityInput> = {}): SchoolSearchEligibilityInput => ({
    slug: "greenfield",
    status: "ACTIVE",
    suspendedAt: null,
    deletionStartedAt: null,
    isInternalTestSchool: false,
    ...over,
  });
  const when = new Date("2026-11-28T00:00:00.000Z");

  it("indexes a real, active school", () => {
    expect(schoolSearchEligibility(school())).toBe("INDEXABLE");
  });

  it("keeps a flagged internal test school functional but out of search, whatever its slug", () => {
    // The durable classification is the operator-set flag, not the name:
    // an ordinary slug is still a test school once flagged.
    expect(schoolSearchEligibility(school({ isInternalTestSchool: true }))).toBe("NOINDEX_FUNCTIONAL");
    expect(schoolSearchEligibility(school({ slug: "virgo", isInternalTestSchool: true }))).toBe("NOINDEX_FUNCTIONAL");
  });

  it("catches an unflagged throwaway school by slug, as a safety net only", () => {
    expect(schoolSearchEligibility(school({ slug: "test-school" }))).toBe("NOINDEX_FUNCTIONAL");
    expect(schoolSearchEligibility(school({ slug: "db-check-1785792821" }))).toBe("NOINDEX_FUNCTIONAL");
    // …and never a real school whose name merely contains the words.
    expect(schoolSearchEligibility(school({ slug: "testimony-academy" }))).toBe("INDEXABLE");
    expect(schoolSearchEligibility(school({ slug: "demonstration-model-school" }))).toBe("INDEXABLE");
  });

  it("serves onboarding and archived schools for setup, out of search", () => {
    expect(schoolSearchEligibility(school({ status: "ONBOARDING" }))).toBe("NOINDEX_FUNCTIONAL");
    expect(schoolSearchEligibility(school({ status: "ARCHIVED" }))).toBe("NOINDEX_FUNCTIONAL");
    // A test school is classified by its flag through its whole lifecycle.
    expect(schoolSearchEligibility(school({ status: "ONBOARDING", isInternalTestSchool: true }))).toBe("NOINDEX_FUNCTIONAL");
  });

  it("restricts suspended and deleting schools on every public surface", () => {
    expect(schoolSearchEligibility(school({ suspendedAt: when }))).toBe("RESTRICTED");
    expect(schoolSearchEligibility(school({ deletionStartedAt: when }))).toBe("RESTRICTED");
    // Restriction outranks everything else, including the test flag.
    expect(schoolSearchEligibility(school({ suspendedAt: when, isInternalTestSchool: true }))).toBe("RESTRICTED");
    expect(schoolSearchEligibility(school({ deletionStartedAt: when, status: "ONBOARDING" }))).toBe("RESTRICTED");
  });
});
