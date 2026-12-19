# Parent QA fixes — 2026-12-19

- Guardians tab no longer offers "Invite to portal" to a parent who already
  has access (it could only fail with GUARDIAN_ALREADY_ACTIVE).
- Staff can now send a password-reset email to an active parent from the
  Guardians roster and a student's Guardians tab
  (`POST /guardians/:id/portal/send-password-reset`, `guardian.invite`).
  The link goes only to the parent's inbox, expires in 1 hour, burns any
  earlier unused reset link, and is never returned to staff. Audited as
  `guardian.password-reset-send`.
- A pending invitation offers Resend + Cancel invite only; "Switch off
  access" beside Cancel was a second name for stopping a parent who never
  got in. Switch off remains for active parents.
- Invitation accept page states the password rules up front (same wording
  as reset) with a Show/Hide toggle and 16px input.
- Sign out button no longer wraps and is a 44px target (kept in page
  headers — a second copy in the nav duplicates the control).
- Portal home class label no longer repeats the level ("Primary 3
  Primary 3A" → "Primary 3A").
- Guardians roster actions are left-aligned full-height targets on phones
  and emails break instead of overflowing the stacked card.

Limits: true 360–390px device pass still pending; what-changed entry held
until merged/deployed + content approval.
