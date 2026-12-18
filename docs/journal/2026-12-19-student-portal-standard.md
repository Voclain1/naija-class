# 2026-12-19 — Student portal: standard student app (pilot)

Workstream: student lane of the portal/dashboard audit. Branch
`fix/student-portal-release-label` (PR #643), base `c446cb9f` (main at branch
creation; still main when this was written). Draft; no merge/deploy without
maintainer approval. No migration, no API contract change.

## Audit (against code at c446cb9f)

Already built and working: student principal + API (`StudentPortalModule`:
login, invitations, `/me`, results + PIN unlock, attendance; timetable,
homework/assignments, announcements, calendar, library, ID-card routes in
their own controllers, all `StudentAuthGuard`, all `/me`-shaped), mobile
login (Parent/Student/Staff toggle, remembered school code), activation
(paste-link + accept), home, and every standard screen with offline cache +
freshness labels. Tests: API negative/status walks, destinations spec.

Gaps found and fixed in this PR:

- No safeguarding/help surface: only a "Call the school" button that renders
  nothing when the school has no phone on file. Added `/me/help` (who to
  tell, in plain words; school number one tap away when present; guidance
  renders without one), in the menu, on home and on announcements. No report
  form: there is no report endpoint, safeguarding-lead routing or
  moderation/retention policy, and a form into nowhere is worse than none
  (phase-6.md D11). That backend/policy work is a maintainer decision.
- Menu omitted library and ID card (home rows only) and had no Help;
  standard order is now timetable, homework, results, announcements,
  attendance, calendar, library, ID card, tutor (coming soon), help.
  No fees, no health (pinned by spec).
- Home silently hid failed sub-queries: a dead connection rendered "No more
  lessons today" and dropped homework/attendance/results. Now a partial-
  failure notice, an honest timetable row, latest announcement + unread
  count, and pull-to-refresh across all home queries.
- Attendance, results list and result detail had no pull-to-refresh and no
  working retry (results copy even said "pull down"). Added both.
- Homework/announcements errors did not distinguish offline-with-no-cache;
  homework handed-in-work failure was silent. Fixed.
- Activation (mobile + portal invite page) reported a network failure as
  "link no longer valid" — which sends the child to request a new link and
  revokes the good one. Now: unreachable state, retry, "your link has not
  been used", expiry date shown, accessibility labels.
- Security: the mobile invitation query is keyed `["invitation", <raw
  token>]`; `mayPersistQuery` only refused keys containing the word "token",
  so the single-use token was persisted to plaintext AsyncStorage. The
  policy now refuses the whole `invitation` subtree and `["me","fees"]`
  (student fees must not be rehydrated by newer builds), the activate query
  also passes `meta: { persist: false }`, and both are pinned by spec.
- Guardian invite card: copy-link button and expiry date; pilot wording.
- Login: student copy names the standard app; forgot-password route and
  password-sharing warning in plain words; input accessibility labels.

## Coordination

- PR #644 (parent portal) touches portal parent pages + portal-students API;
  no file overlap with this PR.
- PR #621 (Smart Attendance frontend, stacked on #619) also edits
  `apps/mobile/src/lib/navigation/destinations.ts` + spec (staff section).
  This PR edits only `studentDestinations()` and its spec block; whoever
  integrates second reconciles that file.
- PRs #623, #619, #624: no overlap with the files here.

## Why the label stays "pilot", not released

Removing the unreleased label would be false today: `eas.json`
`submit.production` is empty, there is no store release, the
`docs/deferred.md` device checks are open, Universal/App Links are not
configured (invite links do not open the app), and store privacy labels /
NDPR disclosures are not done. The app is standard-complete for a
school-issued pilot build; it is not downloadable by families. Release
blockers are listed in `docs/modules/phase-6.md` (status header).

## Decisions for the maintainer

1. Safeguarding reporting route: build the backend + lead routing +
   retention/moderation policy, or keep Help as guidance + call-school?
2. Remove `GET /student-portal/me/fees` + `listStudentFees` now that no
   student screen or cache uses them (contract change)?
3. Pilot scope: which school(s) get test builds, and who runs the deferred
   device checks?
