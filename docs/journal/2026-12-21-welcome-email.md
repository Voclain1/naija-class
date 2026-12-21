# 2026-12-21 — Welcome email on registration; help guide noindex

Workstream: welcome-email sprint (draft PR, no merge without maintainer
approval). Base: `main` at `3b08e370` (#665). Open PRs at start: #652
(dependabot), #647 (what-changed draft), #623 (report sign-off draft) — no
overlap with the paths below. No schema, migration, lockfile or CI change.

## What was built

- **Welcome email** (`apps/api/src/modules/auth/welcome-email.ts`, sent from
  `AuthService.signupOwner`): as soon as the school + owner rows commit —
  before the welcome questions, so an owner who stops halfway still has the
  way back — the owner gets one brief email: the four setup steps in order,
  a Continue setup button, the Getting started guide, their sign-in email,
  and SchoolKit's contacts. Copy is pinned by `welcome-email.spec.ts`.
- **Honest delivery:** `EmailService.sendWithOutcome`, purpose
  `school-welcome`; the outcome returns as
  `SignupOwnerResponse.welcomeEmailDelivery`
  (ACCEPTED/REJECTED/UNKNOWN/NOT_CONFIGURED). Best-effort: a mail failure
  never fails a committed sign-up.
- **Idempotent:** sign-up is one-shot (same email/phone again is refused
  before any row exists), and the provider idempotency key is
  `school-welcome-<schoolId>`. The integration spec proves one send, then a
  resubmit refused with still one send.
- **Not tracked as a reminder:** no `activation_emails` row, no stop link,
  reminder schedule unchanged. Platform-admin-provisioned owners keep the
  invitation email only. Recorded in `docs/modules/activation.md`.
- **Guide:** one sentence in Step 1 of `docs/onboarding-guide.md`; help
  index regenerated (only that section's text changed).
- **Help indexing decision:** `/staff/help/guide` is public to read (by
  link, since 2026-08-07) but not a search surface. It now restates
  `noindex, nofollow` in its own metadata and is the one help path allowed
  in `apps/web/src/app/robots.ts`, so crawlers can fetch it and honour the
  noindex — the #572 entry-page reasoning. Recorded in
  `docs/technical-seo.md`; pinned in `robots.spec.ts`.

## Tests

- New `welcome-email.spec.ts` (copy, links, escaping, outcome mapping,
  per-school idempotency key, never throws).
- `auth.service.spec.ts`: happy path reports NOT_CONFIGURED with no mail
  provider and still succeeds; fake-sender registration sends once and a
  resubmit sends no second copy.
- `robots.spec.ts`: exact allow list including `/staff/help/guide`, and
  never `/staff/help` or `/staff/help/`.
- No real email was sent in development or tests (mocked sender only).
