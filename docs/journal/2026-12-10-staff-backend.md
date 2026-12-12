# 2026-12-10 — Staff Management 2.0, backend (Stage A)

Scoped journal for the backend workstream (`feat/staff-management-backend`, Claude Code). Per `docs/development/parallel-development-protocol.md` §4 this is the authoritative handoff for this workstream; `docs/CODEX_HANDOFF.md` and `docs/deferred.md` are not touched (documentation integrator's job).

## Why

A live school owner could not change a staff member's role. The audit (`docs/modules/staff-management-v2.md` §1) found why: no route does it. `user.update`, `user.deactivate`, `role.read`, `role.update` exist as permissions and are wired to nothing; the only way to deactivate someone was a side effect of deleting a teacher profile, impossible for anyone without one.

## Preflight record (protocol §1)

- Base: `main` @ `6b78378`. Branch cut from it. No stacking.
- Protocol read from PR #601 (`docs/parallel-development-protocol`, still draft/unmerged).
- Open workstreams at start, files inspected:
  - #597 `claude/new-session-122v8p` (academic flexibility, draft): schema, academic-changes, grading, report-cards. Migrations `20270208…`–`20270209…`.
  - #598 `claude/academic-flexibility-stage2` (stacked on #597, draft): migrations through `20270214120000_grading_overrides`; touches `ci.yml`, `rbac-two-gate-conformance.spec.ts`, `audit-coverage.spec.ts`.
  - #599 `fix/cbt-frontend-durability` (draft): `apps/cbt`, one web CBT page, `CODEX_HANDOFF.md`, e2e. No overlap.
  - Staff frontend (Codex): `feat/staff-management-frontend`, not yet visible on the remote.
- Shared-file claims: see the PR body. In short: `model User` in `schema.prisma`; migration `20270220120000_staff_management_stage_a`; `packages/types/src/staff/*` + one `index.ts` line; one `app.module.ts` line. **Not touched:** auth guards, role seeds, permissions list, class-arms, teacher-assignments, grading, report cards, CBT, `audit-coverage.spec.ts`, `rbac-two-gate-conformance.spec.ts`, CI.
- Test resources: isolated PostgreSQL 16.15 cluster on port 5544 (own data dir, own roles), Redis on 6390. Nothing shared, nothing production. No real email or SMS: `EmailService` replaced by a recorder in specs.

## What was built (Stage A)

- Migration (additive, nullable/defaulted, constraints, one index) on `users`: middle name, department, job title, employment type/start/end/status/end reason, suspension fields, `archived_at`, `access_version`.
- `apps/api/src/modules/staff/`: `StaffController` (`/staff`), `StaffService` (directory, detail, role catalogue, activity, profile edit), `StaffAccessService` (role change, suspend, reactivate, sign-out, all preview→confirm), pure `staff-authority.ts` (authority matrix, delegation ceiling, lifecycle, capabilities), `staff-preview-token.ts` (HMAC seal), `staff-sessions.ts` (revocation), `staff-audit.ts`.
- Contract and DTOs: `docs/modules/staff-management-v2-api-contract.md` (revision 1), `packages/types/src/staff/`.

## Decisions taken (recorded so they can be challenged)

1. **`is_active` stays the one enforcement signal**; new columns explain it. No second access flag.
2. **Roles are edited as add/remove sets, not replaced**, so the Messaging and Admissions settings screens, which also write `user_roles`, are never silently overwritten and concurrent edits to different roles do not clobber each other.
3. **No new permission and no role-seed change.** Existing `user.*` / `role.*` permissions (owner, admin only) are used; the authority matrix in code does the per-target decision.
4. **Preview token keyed with `RESULT_PIN_HMAC_KEY`** under its own label (the admission-tracking-link precedent), so no new production secret to forget to set.
5. **Admin may grant any role it holds every permission of**; the only exception to "subset" is `timetable.own.read` ⊂ `timetable.read` (the unit test found that the seeded admin lacked it, which would otherwise have made `teacher` ungrantable by admins).
6. **`teacher` removal with duties needs an explicit RELEASE decision**; release switches off, never deletes.
7. Offset pagination for the directory (school-sized lists); stable order.

## Findings worth keeping

- Permissions and `is_active` are re-read per request by `PermissionsGuard` and the service asserts, so role changes and suspensions are immediate for every guarded route. The only stale window was `AuthGuard`'s 30 s Redis copy; closed by deleting session rows and clearing the cache after commit, and proven with a test that flips `is_active` **without** touching the cache and still gets `USER_INACTIVE`.
- There is no refresh token and no JWT; sessions are opaque rows. "Revoking refresh tokens" is deleting the rows.
- `DELETE /teacher-profiles/:id` deactivates a user without ending sessions or recording a reason. Left unchanged (the existing web UI uses it); superseded by `suspend`. Follow-up for Stage B: route it through the lifecycle service.
- The pre-existing `prisma migrate diff` on a freshly migrated database reports drift on `subject_hides` foreign keys, unrelated to this change (no `users` drift).
- `audit_logs` has only a `(school_id, created_at)` index; the activity read filters by entity id within a school's range. Fine at school scale; an index is a Stage B/C item that needs partition-aware care.

## Evidence (this branch, locally, PostgreSQL 16.15 / Redis 7)

See the PR body for the final counts. Commands: `pnpm exec vitest run src/modules/staff …` in `apps/api` with `DATABASE_URL`/`DIRECT_URL` pointing at the isolated cluster; `tsc --noEmit` (api, types, db); `eslint src/modules/staff --max-warnings=0`; clean-install and upgrade migration runs.

**Not done / not claimed:** CI has not run on this branch; PostgreSQL 18 (production's major) has not been used locally (only 16 was installable here); release qualification (`scripts/release-qualification/run.sh`) not run; no web/mobile consumer has been exercised; the preview flow has not been tried from a browser.

## Stage B/C backlog (not started)

Invitation correction and `revoked_at`; pending-email verification link; terminate/archive/restore; assignment management with replacement and transfer previews (needs the academic owner's read of #597/#598 first); profile for non-teachers (D2); admin-initiated reset link; deletion eligibility; bulk actions; custom roles (D1); ownership transfer (D3); review of BullMQ workers that act for a user.

## Residual risks (known, accepted for Stage A, to be reviewed)

- **Re-authentication has no attempt limiter.** `reauthenticate` verifies the caller's own password against a session that is already an administrator's; failures are audited (`staff.reauth-failed`) but not throttled. A stolen admin session could guess the password slowly. Stage B should reuse `LoginLockoutService`.
- **Idempotent replay is not re-authorised.** A retry with the same key returns the first outcome even if the caller has since lost authority; it changes nothing, but reveals the person's current detail through the usual `buildDetail`. Acceptable because the caller held authority when the key was first used and the response contains only what `GET /staff/:id` would have shown them; revisit if detail ever includes anything more sensitive.
- **Notification delivery is best-effort.** If the email provider is down the email-change notices are logged and skipped, the change still commits. Audit has the event.
- **Local PostgreSQL is 16, production is 18.** Nothing in the migration is version-specific, but only CI can prove it.


## Temporary takeover (2026-12-10, Lord Cipher for Claude Code)

Claude Code unavailable for three days; backend ownership temporarily transferred by the owner. Preflight: PR #603 head verified unchanged at `b1d123d` before changes; #602 (Codex frontend) had moved to `a767b93` and was not touched; #601 protocol, #597/#598 academic and #599 CBT not touched. Isolated clone only; no production access, no deployment, no merge. Local code execution was blocked by an environment execution-risk check on the clone, so executed evidence is GitHub CI (PostgreSQL 18) at the exact pushed head, recorded in the PR body.

What the audit found at `b1d123d`: the hardening commits were real (reauth limiter, revocation marker, replay re-authorisation, email gate, legacy DELETE routed through suspension, contract revision 2 in code) but the contract doc, module doc, journal and PR body still described revision 1, and CI run 48490846367 was red on the two un-updated legacy-DELETE consumers. Fixing those call sites alone would have exposed a second break: suspension deleted session rows, so a deactivated person would be told to sign in again (`INVALID_SESSION`) instead of `USER_INACTIVE`.

Changes in the takeover commit(s): session tombstone (`sessions.revoked_at`, migration `20270301120000`, `auth_resolve_session` + `auth_lookup_user_for_login` return-shape updates, inventory count unchanged); the two failing tests updated to the rev-2 body with assertions kept; revocation marker on logout/self-revoke/password-reset; atomic session creation (user-row lock + `access_version` epoch captured at credential proof; sign-out-everywhere and password reset bump it); bounded auth Redis commands and AuthGuard DB fallback on Redis failure; reauth slot ownership token, lock check inside the slot, non-sliding hard lock with recovery on fresh sign-in/password reset, 2FA-disable under the same budget; idempotency advisory lock, replay requires `user.read`, reason in digests, optional key on sessions/revoke; email-change marker even with zero sessions; legacy audit row written inside the suspension transaction; only an owner may invite/resend an admin invitation; CORS allows `Idempotency-Key`; contract/module docs reconciled to revision 2.

Still open, deliberately not decided here: reactivate/admin-demotion re-authentication (contract change for Codex/owner); academic-writer concurrency and assignment reactivation (coordination with #597/#598); background-job snapshot authority (imports commit, push); appointment-role writers bypassing the matrix; PATCH idempotency; in-flight requests past the guards; D1/D2/D3 owner decisions. Stage B was not started: Stage A first, independently reviewable.

## Stage A integration update (2026-12-10, urgent)

Exact revisions: frontend PR #602 `a767b93a4d2db42b5c54db8755852ec30d7fc7f5`; backend before this update `2ddda7b26d5f358af541e282dfb01de0456131aa`; Codex's tested integration tree `fa9a8ca679c3b9c694013bf775efc162a1364bda` (backend `b1d123d`); shared DTO contract revision 2. Codex's integrated qualification (PostgreSQL 18.7; 4/4 Playwright, 124/124 staff API, 732/732 web, 283/283 native regression) ran through a same-origin test relay — it does **not** qualify the actual production transport, and is not claimed as doing so.

Transport findings and fixes in this update:

- API CORS already allowed `Idempotency-Key` (takeover commit); the policy is now extracted to `apps/api/src/common/cors.ts` (`configureCors`, called by `main.ts`, behaviour identical) so tests exercise the production configuration, not a copy.
- New `staff-idempotency-transport.spec.ts`: production-shaped boot (global prefix + `configureCors`) proving preflight permits `Idempotency-Key` for approved web/school origins with credentials and portal without; unapproved origins get no allow-origin/credentials; the key reaches the backend unchanged (audit metadata + malformed-key negative control); a lost confirmation response retried with the original key replays with mutation and audit exactly once and does not sign out newer sessions; conflicting reuse is `409 IDEMPOTENCY_KEY_REUSED`.
- **Hosted preview proxy strips the header (Codex-owned fix, not done here):** at frontend `a767b93`, `apps/web/src/app/api/preview-api/[...path]/route.ts` builds an allowlisted header set (content-type, accept, server-minted authorization) and does not forward `idempotency-key`. Handover for Codex: copy `req.headers.get("idempotency-key")` unchanged into the upstream headers beside the existing allowlist, and add a route spec asserting the exact value reaches upstream. Production direct-to-API calls are unaffected; this bites hosted-preview qualification. The Stage A test relay is not evidence of preview forwarding.
- Contract revision 2 drift closed: archived profile-edit capability now reports `WRONG_STATE` (matching the PATCH gate; regression test in `staff-authority.spec.ts`); contract doc completed (reasonCode list incl. `EMAIL_CHANGE_DISABLED`, warning→operation mapping incl. unreachable `NOTIFICATION_NOT_SENT` and legacy-DELETE warning limits, email-disable flag honesty — `STAFF_ADMIN_EMAIL_CHANGE` must remain unset/not `on`, legacy DELETE extra permission + already-suspended 204, capability `requiresReason` is a default not a per-change promise); module doc stale revision-1 claims corrected (tombstoning, add/remove role edits, email disabled, replay re-authorisation, full revision-2 list).
- Class filtering / consistent export (Codex request): plan recorded in the contract §8, **not implemented in Stage A** — `classArmId` additive filter + single-shot `GET /staff/export` as contract revision 3 after the Stage A release candidate, with the invitations-in-export scope decision for owner/Codex. Cursor pagination and snapshot tokens rejected with reasons. This does not delay Stage A.
- Stage B not started. Qualification for this update is CI at the exact new head, recorded in the PR body; older runs and the relay results are not relied on for the final candidate.


## Final Stage A security/integrity session (2026-12-10)

Protocol incorporated: main had advanced to `facb878` (protocol PR #601
squash-merged); main was merged into this branch (not rebased, no force
push) giving head `08ad357` before this session's changes. Overlap with
#603 was `CLAUDE.md` only, disjoint hunks. Stale claims refreshed:
protocol is merged, base is `facb878`, #598 migrations run through
`20270215120000_grade_boundary_overrides`, and the shared-file claim now
also covers `model Session`, the auth SECURITY DEFINER functions, auth
modules, CORS, teacher-profiles/users, migration `20270301120000`, and
the academic/appointment/background files touched below. Suggested merge
order unchanged (#599 → #597 → #598 → staff backend → staff frontend);
the protocol approves no PR for merge. `CODEX_HANDOFF.md` untouched.

Items closed in this session (evidence: CI at the final exact head,
recorded in the PR body; local execution blocked in the takeover
environment, so no local pass is claimed):

1. Academic concurrency: shared `lockAndAssertTeacher` user-row lock in
   class-arm create/set-teacher/reactivate and assignment
   create/reactivate; RELEASE `RETURNING` exact ids/counts plus per-duty
   academic audit rows; sequential + concurrent regression tests.
   #597/#598 do not touch these services (verified at their heads), so no
   textual conflict; DB-trigger backstop deferred to academic coordination.
2. Appointment writers: Messaging/Admissions settings rebuilt on
   `setAppointmentRoles` (single transaction, locks, actor recheck,
   diff-only matrix, suspended cleanup, accessVersion bump); bypass
   regression tests. Hostel house-masters locked/rechecked/audited.
   Invitation-accept inviter recheck remains an owner decision.
3. Background authority: import validate/commit, AI generation, push
   token registration and announcement-email state revalidated at
   execution; classification recorded in the module doc §10. Tests for
   import revocation, deregistered push token, withdrawn announcement.
4. PATCH concurrency: reviewed; revision-2 last-writer-wins documented
   in the contract, optional `If-Match` etag deferred to revision 3 for
   owner/Codex agreement. Not claimed as implemented.
5. Admin email change: still disabled, gate unbypassed.
6. Contract: behaviour changes documented in contract §10 for Codex; no
   DTO revision change, no silent breaking change.
7. Protocol: as above.
8. Migrations: both staff migrations enumerated in module doc §10;
   `scripts/staff-legacy-migration-check.sh` added for PG18 clean-install
   + legacy-upgrade verification. CI clean-install on PG18 is executed
   evidence; integrated academic+staff chain and legacy upgrade are only
   claimed if that script is run on the integrated candidate.
9. Final qualification: CI at the final exact head only; earlier runs
   (48535355013 @ 8c68baa, 48532238613 @ 2ddda7b, relay results, original
   failing 48490846367) do not qualify the changed candidate.

Unresolved: hosted preview proxy strips `Idempotency-Key` (Codex-owned);
production transport unqualified; school-scoped teacher-role edge;
duties outside class-teacher/assignment tables; in-flight background
jobs past a check; AI scope revalidation deferred; PATCH same-field lost
update until revision 3; D1/D2/D3 and reactivate/admin-demotion reauth
decisions still the owner's. Stage B not started. No merge, no deploy.

## Release qualification handoff

Muse stopped writing to #603 before Codex took ownership. The release qualification report was reviewed in full. Contract revision 2 retains its endpoint and DTO shapes. The changes enforce a finite lifetime for cache entries, treat entries lacking a valid resolution timestamp as misses, expire revoked rows for old guards on cold lookups, cover duplicate teacher-key grants, and recheck queued AI scope before reads, generation and output.

A controlled cutover is required. Fence the old API and workers before migration, keep traffic fenced through cache clearance and smoke tests, then restore traffic to the new code. The forward migration protects old cold database lookups. Old caches and concurrent issuance still make mixed-version serving unsafe. Emergency return to old code requires fenced session invalidation, authentication cache clearance and smoke checks. See the Staff Stage A release runbook for recovery steps.
