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
describe("what's new content", () => {
  it("starts at 18 December 2026 and never goes earlier", () => {
    expect(WHAT_CHANGED_RELEASES.length).toBeGreaterThan(0);
    for (const release of WHAT_CHANGED_RELEASES) {
      expect(release.date >= "2026-12-18", release.date).toBe(true);
    }
    const oldest = WHAT_CHANGED_RELEASES[WHAT_CHANGED_RELEASES.length - 1]!;
    expect(oldest.date).toBe("2026-12-18");
    expect(oldest.dateLabel).toBe("18 December 2026");
  });

  it("lists releases newest first, sections in New / Improved / Fixed order", () => {
    const dates = WHAT_CHANGED_RELEASES.map((r) => r.date);
    expect(dates).toEqual([...dates].sort().reverse());
    const order = ["New", "Improved", "Fixed"];
    for (const release of WHAT_CHANGED_RELEASES) {
      // A release only carries the sections it actually has (e.g. a day
      // with only new features), always in the same order.
      const headings = release.sections.map((s) => s.heading);
      expect(headings.length, release.date).toBeGreaterThan(0);
      expect(headings).toEqual(order.filter((h) => headings.includes(h as never)));
      for (const section of release.sections) {
        expect(section.items.length, `${release.date} ${section.heading}`).toBeGreaterThan(0);
        for (const item of section.items) {
          expect(item.body.trim().length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("carries the approved 18 December 2026 entries", () => {
    const titles = WHAT_CHANGED_RELEASES[WHAT_CHANGED_RELEASES.length - 1]!.sections.flatMap((s) =>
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

  it("does not announce work that is not live yet", () => {
    const text = JSON.stringify(WHAT_CHANGED_RELEASES).toLowerCase();
    for (const held of ["smart attendance", "ai tutor", "whatsapp"]) {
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

describe("what's new search policy", () => {
  it("is noindex, nofollow in its own metadata", () => {
    expect(WHAT_CHANGED_PATH).toBe("/what-changed");
    expect(WHAT_CHANGED_METADATA.robots).toEqual({ index: false, follow: false });
  });
});
