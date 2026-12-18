// "What changed" — the signed-in product-updates page (docs/modules/what-changed.md).
//
// CONTENT RULES (owner's direction, 2026-12-18/19):
//   * Plain language a non-technical member of staff understands first time.
//   * Only obvious, important fixes and features a school would notice.
//     Internal work (CI, migrations, rate-limit internals, test fixtures,
//     security inference details) never appears here.
//   * Nothing dated before 18 December 2026.
//   * Every entry needs the owner's review and approval before it is
//     published. Adding an entry to this file in a draft PR is the review
//     step; merging that PR is what publishes it. Do not add an entry for
//     work that is not merged and live yet.
//
// The page is for signed-in staff only and is kept out of search engines
// three ways: the root layout's noindex metadata (repeated on the page
// itself below), the X-Robots-Tag header middleware.ts sets for this path,
// and robots.ts disallowing everything except the public entry pages. It is
// in no sitemap: the staff app has none, and the portal sitemaps list only
// a school's public pages.

export const WHAT_CHANGED_PATH = "/what-changed";

export const WHAT_CHANGED_METADATA = {
  title: "What changed — SchoolKit",
  description: "New features and important fixes in SchoolKit, in plain words.",
  robots: { index: false, follow: false },
} as const;

export interface WhatChangedItem {
  /** Short plain-language headline. Omitted for one-line fixes. */
  title?: string;
  body: string;
}

export interface WhatChangedSection {
  heading: "New" | "Improved" | "Fixed";
  items: WhatChangedItem[];
}

export interface WhatChangedRelease {
  /** ISO date (YYYY-MM-DD) the changes reached schools. */
  date: string;
  /** The same date in words, as shown on the page. */
  dateLabel: string;
  sections: WhatChangedSection[];
}

/** Newest first. The page starts at 18 December 2026 — nothing earlier. */
export const WHAT_CHANGED_RELEASES: WhatChangedRelease[] = [
  {
    date: "2026-12-18",
    dateLabel: "18 December 2026",
    sections: [
      {
        heading: "New",
        items: [
          {
            title: "More staff roles that match real schools",
            body: "Vice Principal, Assistant Head Teacher, HOD/Level Coordinator, Exam Officer, Guidance Counsellor, Secretary. Each role sees only what they need, with their own dashboard. Head Teacher/Principal can be invited directly.",
          },
          {
            title: "Guided school setup",
            body: "Ordered checklist, choose CRS or IRS and languages, add/remove subjects in bulk.",
          },
          {
            title: "Student health records",
            body: "Secure health tab, captured at admission. Only owner, admin and health officer can see them.",
          },
          {
            title: "Fee receipts and discounts",
            body: "View/print/share receipts, band pricing, sibling discounts, clearer invoice references and due dates.",
          },
        ],
      },
      {
        heading: "Improved",
        items: [
          {
            title: "Staff invitations now arrive by email",
            body: "With copy-link fallback.",
          },
          {
            title: "Term rollover guidance",
            body: "Clear next steps when a term ends, nothing moves automatically, dashboard figures stay in the selected term.",
          },
          {
            title: "Report cards",
            body: "Correct level, same grades as gradebook, accurate status.",
          },
          {
            title: "Registration and sign-in",
            body: "Clearer required fields, show/hide password, helpful duplicate-email guidance.",
          },
          {
            title: "Dates and records",
            body: "Nigerian date format, student class and status shown clearly.",
          },
          {
            title: "Faster for big schools",
            body: "Fairer limits for schools on one network, faster dashboard, fee reminders sent reliably in background.",
          },
        ],
      },
      {
        heading: "Fixed",
        items: [
          { body: "Duplicate students now warn before creating a second record." },
          { body: "Safeguarding messages no longer hidden from the only overseer." },
        ],
      },
    ],
  },
];
