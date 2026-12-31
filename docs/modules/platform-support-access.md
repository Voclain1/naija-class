# Platform support access — guided setup

## Purpose
A platform super-admin can enter one school to configure onboarding basics
(profile, logo, classes, terms, fee catalogue, admission-number settings, student CSV import, same-year Bring students forward, and — since 2026-12-31 — staff + parents onboarding) without the owner inviting
them as staff and without full impersonation.

## Design
- Entry: `POST /platform-admin/schools/:schoolId/support-access`
  (PlatformAdminGuard, reason 10–500 chars required, throttled).
- Session: `platform_support_sessions`, sha256 token hash only, scope
  `SETUP`, 60-minute expiry, one live session per admin+school (re-entry
  supersedes), exit + platform revoke, suspended schools refused.
- Auth: AuthGuard falls back to `platform_support_resolve_session`
  (SECURITY DEFINER, inventory in CLAUDE.md), re-reading
  `is_platform_admin`, active status, suspension, expiry and revocation on
  every request. Support tokens are never cached.
- Least scope, deny by default: `SupportScopeInterceptor` allows only the
  setup route allowlist; `PermissionsGuard` grants only
  `SUPPORT_SETUP_PERMISSIONS`. Student CSV import (name/class/gender, DOB
  optional) is included; `ImportsService` refuses guardian/teacher jobs for
  support sessions on the shared import lifecycle routes. Queued
  validate/commit jobs carry the support session id and the worker
  re-reads it at execution time (STUDENTS only, same school + admin,
  scope SETUP, unexpired, unrevoked, school not suspended, admin still a
  platform admin and active — booleans via the SECURITY DEFINER resolver,
  never a tenant-scoped `users` read: `users` is FORCE RLS by school_id
  and the admin's row belongs to another school, so that read returns
  null and refuses every live session); an ended
  session refuses the job unrecoverably instead of falling back to
  owner/admin membership the support admin does not hold. Admission-number
  settings (`GET`/`PATCH /schools/me/admission-numbers`, mode/format/order
  only) are included because the import wizard loads them; the sidebar
  shows an Import students entry gated on `student.import` (hidden from
  `student.read` holders, who use the roster). Subjects and subjects-by-class setup routes are included (the academic
  tabs support can see must work); the Settings hub shows support only
  the setup cards, and pages must not blank on optional staff/subject-hide
  lookups support cannot read. Excluded:
  student records beyond that import, health,
  payroll/HR, invoices/payments/transactions, messaging, role
  changes/suspend/deletes, bank destination (also field-guarded in `patchMe`), report-card
  and module settings. `/auth/me` redacts bank/Paystack fields.
  Staff + parents onboarding (2026-12-31, Win-Right: we told the school
  we would set staff and parents up, and support scope refused both):
  staff directory list, staff invitations (invite/resend/revoke) and the
  staff join link + approval queue; guardian roster, guardian
  invite/resend/revoke and the parent join link + approval queue
  (bulk-approve strong, unlink). `UsersService` still refuses support an
  administrator invite (owner-only), any salary, and resending a
  salary-bearing invitation — payroll and top-level access stay the
  school's; appointment duties (principal/VP/HOD) are delegable by
  support because the platform admin holds no tenant grants to compare.
  Still excluded: staff detail/activity, role changes, suspend/reactivate,
  session revoke, teacher/guardian CSV import, guardian
  create/update/delete, student-guardian linking, guardian portal
  deactivate/reactivate/password-reset. Invite audits carry the support
  session id; the interceptor audits every action as before.
  Bring students forward (`GET /promotions/preview`,
  `POST /promotions/commit`, `promotion.read`/`promotion.commit`) is
  included for TERM_ROLL only: `PromotionsService` refuses support
  sessions a cross-year promotion, GRADUATE/REPEAT decisions, and any
  destination arm other than the student's current arm; the commit audit
  row carries the support session id/scope/reason. This is the guided-setup
  fix for students imported into First Term who must be enrolled into
  Second Term of the same year without waiting on an owner invite.
- Audit: entry/exit/revoke rows in the tenant audit log plus a platform
  row; every support action (allowed, refused, error) writes
  `platform_support.action` with method/path/outcome.
- No owner/admin email on entry (deactivated 2026-12-27): the tenant +
  platform audit rows are the record.
- UI: Manage dialog → Support access section (reason + confirm);
  non-dismissible banner with expiry and Exit in the staff shell.
  The Next proxy must set the HttpOnly staff cookie on entry (stripping
  the token) and clear it on exit — see PR notes.

## Out of scope
Guardian/teacher import, finance transactions, health, payroll,
administrator invites, full impersonation, extending a session (re-enter instead).
