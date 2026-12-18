import { describe, expect, it } from "vitest";

import {
  WHAT_CHANGED_METADATA,
  WHAT_CHANGED_PATH,
  WHAT_CHANGED_RELEASES,
} from "./what-changed";

// The owner's content rules for /what-changed (docs/modules/what-changed.md):
// plain language, only obvious/important changes, nothing before
// 18 December 2026, and nothing published before it is live and approved.
// These tests pin the rules a future edit could break by accident; the
// wording itself is approved by the owner in the PR that adds it, not here.
describe("what changed content", () => {
  it("starts at 18 December 2026 and never goes earlier", () => {
    expect(WHAT_CHANGED_RELEASES.length).toBeGreaterThan(0);
    for (const release of WHAT_CHANGED_RELEASES) {
      expect(release.date >= "2026-12-18", release.date).toBe(true);
    }
    const oldest = WHAT_CHANGED_RELEASES[WHAT_CHANGED_RELEASES.length - 1]!;
    expect(oldest.date).toBe("2026-12-18");
    expect(oldest.dateLabel).toBe("18 December 2026");
  });

  it("lists releases newest first, each with New / Improved / Fixed sections", () => {
    const dates = WHAT_CHANGED_RELEASES.map((r) => r.date);
    expect(dates).toEqual([...dates].sort().reverse());
    for (const release of WHAT_CHANGED_RELEASES) {
      expect(release.sections.map((s) => s.heading)).toEqual(["New", "Improved", "Fixed"]);
      for (const section of release.sections) {
        expect(section.items.length, `${release.date} ${section.heading}`).toBeGreaterThan(0);
        for (const item of section.items) {
          expect(item.body.trim().length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("carries the approved 18 December 2026 entries", () => {
    const titles = WHAT_CHANGED_RELEASES[0]!.sections.flatMap((s) =>
      s.items.map((i) => i.title ?? i.body),
    );
    expect(titles).toEqual([
      "More staff roles that match real schools",
      "Guided school setup",
      "Student health records",
      "Fee receipts and discounts",
      "Staff invitations now arrive by email",
      "Term rollover guidance",
      "Report cards",
      "Registration and sign-in",
      "Dates and records",
      "Faster for big schools",
      "Duplicate students now warn before creating a second record.",
      "Safeguarding messages no longer hidden from the only overseer.",
    ]);
  });

  it("does not announce work that was still pending approval in the draft", () => {
    // Parent-portal / delegated-staff / student-app entries were held back
    // from the first draft until merged, deployed and approved. If one is
    // approved later, this test is updated in the same PR that adds it —
    // deliberately, not by a drive-by content edit.
    const text = JSON.stringify(WHAT_CHANGED_RELEASES).toLowerCase();
    for (const held of ["student app", "parent portal", "delegated"]) {
      expect(text).not.toContain(held);
    }
  });

  it("keeps internal engineering detail out of the page", () => {
    const text = JSON.stringify(WHAT_CHANGED_RELEASES).toLowerCase();
    for (const internal of ["migration", "rate-limit", "rate limit", "ci ", "fixture"]) {
      expect(text).not.toContain(internal);
    }
  });
});

describe("what changed search policy", () => {
  it("is noindex, nofollow in its own metadata", () => {
    expect(WHAT_CHANGED_PATH).toBe("/what-changed");
    expect(WHAT_CHANGED_METADATA.robots).toEqual({ index: false, follow: false });
  });
});
