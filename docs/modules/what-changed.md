# Module: What's new

## Purpose

A plain-language page where signed-in staff read what is new in SchoolKit:
new features and important fixes a school would notice, grouped by date
under **New**, **Improved** and **Fixed**. It exists so a non-technical
member of staff can see what changed without asking, and so changes are
announced in words they understand first time.

## Content rules (owner's direction, 2026-12-18/19)

- **Plain language.** Short headlines, everyday words, no engineering terms.
- **Only obvious, important changes.** Internal work — CI, migrations,
  rate-limit internals, test fixtures, security inference details — never
  appears here.
- **Nothing before 18 December 2026.** The page starts there; earlier
  history is not backfilled.
- **Owner approval before publishing.** Every entry is reviewed and
  approved by the owner before it reaches schools. Adding an entry to
  `apps/web/src/lib/what-changed.ts` in a draft PR is the review step;
  merging that PR is what publishes it.
- **Nothing announced before it is live.** An entry is added only for work
  already merged and deployed. Held back from the first draft on exactly
  this rule: parent-portal attendance/summary/nav, delegated staff queues
  and the student app pilot.

## Minimum to ship

One static page, content in code (`apps/web/src/lib/what-changed.ts`,
newest release first), no API, no database, no per-school state, no
"seen/unseen" tracking. A new release is a new entry at the top of that
file in its own approved PR.

## Out of scope

- Public/marketing changelog (this page is signed-in only).
- Notifications, badges or popups announcing new entries. (The student
  wallet's one-time owner/admin/bursar banner is a feature announcement
  that links here, not a generic What's new popup.)
- Per-role or per-school filtering of entries.
- Entries dated before 18 December 2026.

## Data model

None. Content is a typed constant; `what-changed.spec.ts` pins the content
rules above (start date, newest-first, section shape, held-back entries,
no internal detail, noindex metadata).

## API endpoints

None.

## UI screens

- Route: `/what-changed` in `apps/web` (served at
  `app.schoolkit.ng/staff/what-changed`, and at a school's own address
  under `/staff` the same way). Deliberately outside the `(admin)` and
  `(teacher)` route groups, like `/help`, so every signed-in role reads
  the same page; the `(admin)` shell would bounce teachers.
- Sign-in gate, two halves: `middleware.ts` matcher (edge session gate,
  redirect to sign-in keeping the destination) and `RequireAuth` with no
  role restriction in the page's layout (any signed-in user; a school
  still in onboarding is sent to finish setup first, as everywhere).
- Discovery: "What's new" in the admin sidebar (no permission, no school
  module — every role that reaches that shell sees it), in the Help menu
  of the shared topbar (the teacher shell's route to it), in the ⌘K
  command search (same nav list), as a pill on the admin and teacher
  dashboards, and for parents as a pill on the parent home leading to the
  parent /whats-new page (parent-relevant entries only, noindex).
- Search engines: kept out three ways. The page's own metadata and the
  root layout's both say `noindex, nofollow`; middleware sets
  `X-Robots-Tag: noindex, nofollow` on every response for the path,
  including the signed-out redirect (a disallowed crawler never fetches
  the page to see its metadata, so the header is the signal that travels);
  `robots.ts` already disallows everything except the public entry pages.
  It is in no sitemap: the staff app has none, and the portal sitemaps
  list only a school's public pages.

## Acceptance criteria

1. A signed-in member of staff of any role can open `/what-changed` and
   read the 18 December 2026 entries under New / Improved / Fixed.
2. A signed-out visitor is sent to sign-in and returned to the page after
   signing in; no page content is served to them.
3. The served page carries `noindex` robots metadata and an
   `X-Robots-Tag: noindex, nofollow` header; the signed-out redirect
   carries the header too.
4. No entry is dated before 18 December 2026, and no held-back or
   internal item appears.
5. The page is reachable from the sidebar and from the Help menu on a
   phone-sized screen without horizontal scrolling.

## Risks

- **Stale or premature entries.** Mitigated by the approval rule: content
  changes only in an owner-approved PR, and only for live work.
- **A future route-group move excluding a role.** The layout comment and
  this doc record why the page sits outside both shells.
- **Search indexing.** Three independent noindex signals (above), pinned
  by `what-changed.spec.ts`, `middleware.spec.ts` and the e2e spec.
