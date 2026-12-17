# 2026-12-18 — Sprint 1: invite email + quick wins (#625, #633, #631)

Workstream: live-QA fixes, risk order. Branch `fix/sprint1-invite-email-quick-wins`
from main `9d77271e`. Draft PR only; no merge/deploy authorised. No migration.
No overlap with open #623 (report-cards/dashboard page), #619 (app.module,
attendance, smart-attendance, schema) or #621 (mobile/smart-attendance web):
this branch touches none of those files. EmailModule is imported by
UsersModule directly; app.module.ts untouched.

## #625 slice 1 — staff invitation email
- `UsersService.invite()` / `resendInvitation()` now send the invitation
  email best-effort via `EmailService.sendWithOutcome()` after commit
  (`invitation-email.ts`), idempotency key per invitation row.
- Response gains `emailDelivery: ACCEPTED|REJECTED|UNKNOWN|NOT_CONFIGURED`;
  invitation creation succeeds regardless; copy-link fallback retained.
- Removed the `[INVITATION] <acceptUrl>` server log lines — a live
  token-bearing credential was being written to logs.
- UI: staff invite page, resend dialog and settings admin dialog report
  sent/uncertain/failed honestly; stale "later phase"/"roadmap" copy gone.
- Guardian invites already send email/SMS best-effort
  (`GuardiansService.deliverInvitation`) — verified, no change needed.
- Staff counts already reconciled on main (Total/Active/Pending/Suspended).
- Tests: `invitation-email.spec.ts` mocked sender (accepted/rejected/
  unknown/not-configured/throw/no-email/escaping/role labels/no token log).
  No real email in tests.

## #633 quick wins
- Shared `formatDisplayDate`/`formatDisplayDateTime` (dd MMM yyyy, en-GB)
  + spec; applied to student bio dates and invitation expiry. Display
  only; input parsing untouched.
- Student bio shows current class (or "Not enrolled this term").
- Roster Status: visible quiet "Active" instead of screen-reader-only.
- Roster search debounced 300ms; monotonic request sequence so a slow
  earlier response cannot overwrite fresher results.

## #631 registration/recovery UI
- Signup: required markers, onTouched inline validation, plain-language
  messages in the shared schema (rules unchanged), show-password toggle,
  sign-in-email hint, duplicate-email inline Sign in / Reset links carrying
  the email, loading persists through successful navigation.
- Login: `?email=` prefill, forgot-password link carries typed email,
  loading persists until redirect (2FA step resets correctly).
- Forgot password: `?email=` prefill (Suspense boundary added), sent state
  repeats the address, spam guidance, send-again path. Enumeration posture
  unchanged: copy stays conditional.

## Deferred
Landing-repo plan CTA carry-through; consent-checkbox split (legal);
phone-validation tightening; arm transfer; date-input parsing; guardian
delivery outcome in response; email delivery status persistence.

## CI fixes (run 50148587785)
- Password-policy spec expected old "digit"/"special" wording; plain-language
  "number"/"symbol" messages now aligned across signup, staff invitation
  accept, guardian invitation accept and both password-reset schemas, and
  the spec asserts the new wording.
- Signup show-password toggle accessible name no longer contains
  "password" ("Show/Hide characters" + aria-controls), so it cannot collide
  with the Password field label; phase-0 e2e locator made exact.
- Reminder e2e: CI placeholder Resend key is now (correctly) unconfigured,
  so with email/SMS/push all unavailable sendReminders short-circuits as
  noChannel and never classifies no-guardian skips. The no-guardian test now
  enables push (no provider key needed) so the skip classification it
  verifies is genuinely exercised; assertion unchanged, finance logic
  untouched.
