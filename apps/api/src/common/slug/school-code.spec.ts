import { describe, expect, it } from "vitest";

import { normaliseCode, schoolSearchEligibility, slugSuggestsInternalTestSchool, type SchoolSearchEligibilityInput } from "./school-code.js";

// Search indexing policy for school addresses (docs/technical-seo.md,
// "School indexing policy"). Pure: the sitemap index filter itself reads
// the database, but which schools count as indexable must not.
//
// Maintainer amendment (2026-12-13): classification is operator-only.
// Neither a slug shape nor aiDataClassification = 'FICTIONAL' classifies a
// school; the slug helper below is an inventory suggestion for owner
// verification, and schoolSearchEligibility must ignore it — that is what
// lets an operator restore a legitimate school without renaming it.

describe("slugSuggestsInternalTestSchool (inventory hint only, never classification)", () => {
  it("suggests the internal test and demo schools found in the live sitemap index", () => {
    // Every one of these was listed in https://portal.schoolkit.ng/sitemap.xml
    // on 2026-11-28 (SEO Sprint 1 audit). A suggestion is a prompt to verify
    // with the owner, not a verdict.
    for (const slug of ["test-school", "test-school-new", "test-school-nigeria", "schoolkit-test-school", "db-check-1785792821"]) {
      expect(slugSuggestsInternalTestSchool(slug), slug).toBe(true);
    }
  });

  it("suggests the bare and demo forms, case-insensitively", () => {
    expect(slugSuggestsInternalTestSchool("test")).toBe(true);
    expect(slugSuggestsInternalTestSchool("demo")).toBe(true);
    expect(slugSuggestsInternalTestSchool("demo-school")).toBe(true);
    expect(slugSuggestsInternalTestSchool("Test-School")).toBe(true);
  });

  it("does not suggest real schools, including ones whose names contain the words", () => {
    for (const slug of ["greenfield", "testimony-academy", "demonstration-model-school", "latest-news-college", "schoolkit-testimonials-school"]) {
      // "schoolkit-testimonials-school" starts with "schoolkit-test" but not
      // with the "schoolkit-test-" prefix: the hyphen is part of the pattern.
      expect(slugSuggestsInternalTestSchool(slug), slug).toBe(false);
    }
  });

  it("normalises codes the way resolution does", () => {
    expect(normaliseCode("  Test-School ")).toBe("test-school");
    expect(slugSuggestsInternalTestSchool(normaliseCode("  Test-School "))).toBe(true);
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

  it("keeps an operator-flagged internal test school functional but out of search, whatever its slug", () => {
    // The durable classification is the operator-set flag, not the name:
    // an ordinary slug is still a test school once flagged.
    expect(schoolSearchEligibility(school({ isInternalTestSchool: true }))).toBe("NOINDEX_FUNCTIONAL");
    expect(schoolSearchEligibility(school({ slug: "virgo", isInternalTestSchool: true }))).toBe("NOINDEX_FUNCTIONAL");
  });

  it("never classifies from the slug alone: an unflagged school is indexable even with a throwaway-shaped slug", () => {
    // No auto-classification (2026-12-13). Until an operator verifies and
    // flags it, even `test-school` stays indexable — and a legitimate
    // school that happens to hold such a slug is never pushed out of
    // search by its name.
    for (const slug of ["test", "demo", "test-school", "demo-school", "schoolkit-test-school", "db-check-1785792821", "testimony-academy", "demonstration-model-school"]) {
      expect(schoolSearchEligibility(school({ slug })), slug).toBe("INDEXABLE");
    }
  });

  it("restores a legitimate school when the flag is cleared, without a rename", () => {
    // The restore path: same slug, flag true -> false, eligibility returns.
    const flagged = school({ slug: "test-academy", isInternalTestSchool: true });
    expect(schoolSearchEligibility(flagged)).toBe("NOINDEX_FUNCTIONAL");
    expect(schoolSearchEligibility({ ...flagged, isInternalTestSchool: false })).toBe("INDEXABLE");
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
