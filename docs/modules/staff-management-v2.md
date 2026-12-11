# Staff Management 2.0 (backend)

**Status:** Stage A implemented; qualification evidence is GitHub CI on PostgreSQL 18 at the PR head (see the scoped journal). Stages B and C designed, not built.
**Owner:** Claude Code (backend; temporary takeover by Lord Cipher, 2026-12-10, recorded in the scoped journal). Frontend: Codex (`feat/staff-management-frontend`).
**Contract:** [`staff-management-v2-api-contract.md`](staff-management-v2-api-contract.md) (revision 2).
**Trigger:** a live owner could not change a staff member's role. The audit below shows why: there is no route that does it.

This document is the audit, the gap analysis, the architecture and the migration plan. The contract is the interface Codex builds against.

---

## 1. Existing implementation audit

Source-level, at `main` = `6b78378`. "Exists" means reachable from an HTTP route today.

### 1.1 What exists

| Area | Where | What it does |
|---|---|---|
| Staff account | `User` (`users`), `UserRole` (`user_roles`), `Role` | One user row per staff member; roles are a many-to-many, so **multiple roles are already representable**. System roles are global rows (`school_id IS NULL`); `Role.permissions` is a JSON string array. |
| Invitations | `UsersController` + `UsersService` (`POST /users/invite`, `GET /users/invitations`, `…/resend`, `…/revoke`); `InvitationsService` (public accept) | Create, list pending, resend (ends old link, issues new), revoke. Revoke and supersede work by moving `expires_at` to now. Invite allow-list: admin, bursar, teacher, health_officer, librarian, house_master, storekeeper. |
| Staff list | `GET /users` | Every user in the school except the caller, **unpaginated**, with role keys. |
| Teacher profile | `TeacherProfilesController` | `staff_number` (unique per school), `qualifications`, `specialty`, `nut_number`, `joined_at`. Create requires the target to hold the `teacher` role. List is cursor-paginated but filtered to people who have a profile. `DELETE` **deactivates the user** (`is_active = false`) and keeps the profile. |
| Class teacher | `ClassArm.classTeacherId` (`PATCH /class-arms/:id`) | One class teacher per arm, FK `ON DELETE SET NULL`. `assertUserIsTeacher` requires an active user holding `teacher`. |
| Subject teaching | `TeacherAssignment` (`teacher-assignments`) | teacher × arm × subject × year, optional term, `is_active`. Co-teaching allowed. Only `is_active` is mutable. |
| Teacher scope | `teacher-scope` | Derives a teacher's visible arms and subjects from the two tables above. |
| Authorisation | `AuthGuard` → `PermissionsGuard` → service `assertUserActiveAndHasOneOf` | Two independent gates, enforced by `rbac-two-gate-conformance.spec.ts`. **Permissions are re-read from the database on every guarded request** (`permissions.guard.ts`). `AuthContext` deliberately carries no roles. |
| Sessions | `sessions` table; SHA-256 token hash; 30-day TTL; `WEB` and `MOBILE` client types | `AuthGuard` resolves through `auth_resolve_session` and caches the row in Redis for 30 s (`session-cache.ts`), including `user_is_active`. |
| Audit | `audit_logs` (monthly partitions), written inside the same tenant transaction as the change | Standard pattern; PII goes through `redactEmail`. |
| Payroll | `StaffSalary`, `StaffBankAccount`, BVN functions | Keyed on `user_id`; separate permissions (`payroll.*`, `staff-bvn.*`). |
| Staff photo | `POST /users/:id/photo` (`photos` module), `User.photoUploadedAt` | Exists; no change needed. |
| Appointment roles | `admission_officer`, `principal`, `head_teacher`, `inbox_officer` | Granted by `messages-settings.service.ts` and `admissions-settings.service.ts` with `userRole.createMany` / `deleteMany`. Two other writers of `user_roles`. |
| Declared but unused permissions | `user.update`, `user.deactivate`, `role.read`, `role.update` | Seeded to owner (`*`) and admin, **wired to no route**. |

### 1.2 What is partial

- **Deactivation** exists only as a side effect of `DELETE /teacher-profiles/:id`. Consequences: (a) a person without a teacher profile (admin, bursar, librarian, any non-teacher) **cannot be deactivated at all**; (b) it deletes no session rows, it relies on the 30 s cache being cleared; (c) it records no reason, no actor-visible lifecycle state, and cannot be reversed by any route; (d) the audit entry says `teacher-profile.delete` for what is really an access revocation.
- **Staff list** has no pagination, search, status filter or detail route. Clients fetch everything and filter locally.
- **Teacher-profile list** cannot find staff who have no profile, so it cannot serve as a directory.
- **Invitation editing**: only resend and revoke. Name, role, or phone cannot be corrected on a pending invitation. Revocation has no `revoked_at`, so "expired" and "revoked" are indistinguishable.
- **Class teacher replacement** is a bare `PATCH` on the arm. Nothing reports the previous holder, and removing the `teacher` role later leaves the arm pointing at someone `assertUserIsTeacher` would now reject.

### 1.3 What is missing

1. Change a staff member's role, add or remove a secondary role. (The reported bug.)
2. Suspend / reactivate for any staff member; terminate; archive; restore.
3. Edit a staff member's name, email, phone, or employment details. No route updates `users`.
4. Revoke a person's sessions on demand (only password reset and logout do).
5. A staff detail route, a paginated directory, server-derived capabilities.
6. Protection of the last active owner. (Nothing today can remove an owner either, but nothing states or tests the invariant.)
7. An ownership-transfer workflow. **None exists.** Out of scope here; this work forbids any path that creates or removes `owner`.
8. Employment fields: middle name, department, employment type, start date, job designation. Staff number, qualifications and specialty exist only for people with a teacher profile.
9. Staff activity history for the frontend.
10. Dependency-aware deletion. Today a hard delete of a user would **cascade** to sessions, user roles, teacher profile and teacher assignments, and leave ~116 bare `…_by` / `…_id` columns across operational tables pointing at a vanished id.

### 1.4 Findings that shape the design

- **F1. Immediate enforcement is mostly already true, and the remaining gap is narrow.** Permissions and `is_active` are read fresh by `PermissionsGuard` and by every `assertUserActiveAndHasOneOf`. A role change therefore takes effect on the next request for every route behind those guards, for web and mobile alike, with no token involved (tokens are opaque session ids, not JWTs, so there is no embedded claim to go stale). The gap is `AuthGuard`'s 30 s Redis copy of `user_is_active`: a route with `AuthGuard` but no `PermissionsGuard` and no service assert could accept a suspended person for up to 30 s. The fix is the combination of (a) tombstoning the person's `sessions` rows (`sessions.revoked_at`, so the old token answers `USER_INACTIVE`, not "sign in again"), (b) clearing their cache entries after commit, (c) keeping the per-request fresh check. This work adds all three and a test using a token obtained before the change.
- **F2. Better Auth is not on this path.** Staff authentication is the in-repo session table, not Better Auth tokens. There is no refresh token: a session is a single opaque token with a sliding `last_seen_at`. "Refresh token revocation" is therefore session tombstoning/revocation.
- **F3. There are three writers of `user_roles`** (invitation accept, messaging settings, admissions settings) and, after this work, a fourth. The new service does not replace the two settings screens; it makes them visible in one place and refuses to let a role change silently undo an appointment made there (see §3.4).
- **F4. `teacher` role is load-bearing for academic invariants.** Removing it from someone who is a class teacher or has active subject assignments would leave data that `assertUserIsTeacher` rejects. Role removal must therefore surface those responsibilities and demand a decision.
- **F5. Class-teacher status never grants permissions.** It is `ClassArm.classTeacherId`, a data relation. `PermissionsGuard` reads only `Role.permissions`. This stays true and is pinned by a test.
- **F6. `users.is_active` is already the single enforcement signal**: `auth_resolve_session` returns it, `AuthGuard` caches it, `PermissionsGuard` and every `assertUserActiveAndHasOneOf` re-read it, and login refuses on it. Introducing a parallel "access" column would create a second source of truth. The design keeps `is_active` as **the one signal** and adds lifecycle columns that explain it.

---

## 2. Gap analysis against the brief

| Brief item | Status today | Stage |
|---|---|---|
| §3 identity edit (names, email, phone, photo) | none (photo exists) | A |
| §3 staff number, qualifications, specialty | exists for people with a teacher profile; admin PATCH exists | A (surfaced and proxied), B (profile for non-teachers, **owner decision D2**) |
| §3 department, employment type, start date, designation, middle name | missing | A |
| §3 detail API, pagination | missing | A |
| §4 role change, secondary roles, effective permissions | missing | A |
| §4 authority matrix, escalation prevention, owner protection | missing | A |
| §4 custom roles / permission overrides | missing | assessed in §6; **owner decision D1** |
| §5 immediate enforcement | mostly present; gap F1 | A |
| §6 centralised class/subject assignment | scattered across two controllers | B |
| §7 lifecycle | only an untracked `is_active` flip | A (suspend, reactivate), B (terminate, archive, restore) |
| §8 safe deletion | none | C |
| §9 previews | none for staff | A for role change, suspend, reactivate; B/C for the rest |
| §10 invitations | resend, revoke | B |
| §11 activity history | audit rows exist, no read API | A |
| §12 migrations | additive columns on `users` | A |

---

## 3. Architecture

### 3.1 Separation of concerns

Four things stay four things, in four places:

| Concern | Source of truth | Staff 2.0 change |
|---|---|---|
| Authentication identity (who can sign in) | `users.email`, `phone`, `password_hash`, `is_active`, `sessions` | phone editable; administrative email change **disabled** until the Stage B verified pending-change flow; password never readable |
| Access permissions | `user_roles` → `roles.permissions` | new role-change workflow |
| Academic appointments | `class_arms.class_teacher_id`, `teacher_assignments` | unchanged tables; surfaced in detail and in impact previews |
| Employment | new columns on `users` (§4) and `teacher_profiles` | new fields; lifecycle state |

No new table is introduced in Stage A, so no new RLS policy is needed: every column added lives on `users`, which already has `FORCE ROW LEVEL SECURITY` and a tenant policy.

### 3.2 Authority model

Authority is **rank plus delegation**, evaluated server-side in `staff-authority.ts` (pure functions, unit-tested without a database), and invoked by every mutating route after the permission guard. The permission guard answers "may this person use the staff tools"; the authority policy answers "may this person do **this** to **that** person".

Actor tiers:

| Tier | Roles | May manage |
|---|---|---|
| Owner | `owner` | everyone except owners (owners are protected) |
| Administrator | `admin` (no `owner`) | anyone who is **not** an owner or an admin, and only with roles it may delegate |
| Everyone else | any other role | nobody |

Rules (each has a test):

1. **Nobody manages themselves** through these routes (no self role change, self suspension, self termination). Self-service profile edits keep their own routes.
2. **Owners are protected**: no role change, suspension, termination or archive on an owner through this API, by anyone including another owner. Ownership transfer is a separate governed workflow that does not exist yet and is not built here.
3. **The `owner` role cannot be granted or removed here.** This also makes "last active owner" removal unreachable; a defence-in-depth check still refuses any operation that would leave the school with zero active owners.
4. **Only an owner may grant or remove `admin`**, and only an owner may manage an existing admin.
5. **Delegation ceiling**: the resulting role set must not contain a permission the actor does not hold. Evaluated on the *union* of roles, so a combination cannot reach what no single role grants. The actor's own permissions are read in the same transaction.
6. **Role set invariants**: non-empty; every key is a known system role; no `owner`.
7. **Appointment roles** (`admission_officer`, `principal`, `head_teacher`, `inbox_officer`) are additive and may stand alone only together with at least one base role. A role-change request is an add/remove edit of the person's current roles (roles not named are untouched), so an admin cannot accidentally drop an appointment by editing a base role (and the response says what changed).
8. Mutations on a **terminated or archived** person, other than restore and reads, are refused.

Everything here uses existing seeded system roles. School-specific custom roles and per-user permission overrides are **not** built (§6).

### 3.3 Lifecycle

Employment and access are separate and **both** are stored; `is_active` remains the single signal the guards read.

States (derived, returned to clients as `lifecycleState`):

```
INVITED ──accept──▶ ACTIVE ◀──reactivate── SUSPENDED
                      │ ▲                    ▲
                      │ └───── restore ──────┼───────────┐
                      │                      │           │
                      ├────suspend───────────┘           │
                      ├────end employment──▶ ENDED ──archive──▶ ARCHIVED
                      └────────────────────────────────archive────┘ (only from ENDED; see contract)
```

| Column | Meaning |
|---|---|
| `is_active` | account may sign in. `false` whenever suspended, ended or archived. Existing meaning kept. |
| `suspended_at`, `suspension_reason` | set while suspended |
| `employment_status` (`ACTIVE`, `ENDED`) + `employment_end_date`, `employment_end_reason` | employment record |
| `archived_at` | hidden from ordinary lists |
| `access_version` | integer incremented by every access-affecting change; the preview freshness token and optimistic-lock value |

Legacy rows with `is_active = false` and no other lifecycle fields read as `SUSPENDED` with no reason (that is what the old `DELETE /teacher-profiles/:id` produced), and can be reactivated.

Stage A delivers INVITED (derived from invitations), ACTIVE, SUSPENDED and reactivation. ENDED and ARCHIVED columns land in the same migration so Stage B needs no further migration on `users`.

### 3.4 Reviewed operations (preview → confirm)

Same shape for every high-risk staff action:

1. `POST /staff/:id/<operation>/preview` computes the impact (roles before/after, effective permission delta, sessions that would end, class-teacher arms, subject assignments, blockers, required decisions) and returns a `previewToken`.
2. `POST /staff/:id/<operation>` (confirm) takes the same input, the `previewToken`, a reason when required, and `currentPassword` when the operation is high-risk.
3. The token is an HMAC over `(schoolId, actorId, targetId, operation, canonical input, target.access_version, actor.access_version, policy version)` under a server key. It carries no data, grants nothing, and is **not** an authorisation: confirm re-runs the full authority and dependency checks inside the transaction. A forged, expired (10 min) or cross-actor token fails closed.
4. Confirm locks the target row (`SELECT … FOR UPDATE`), re-derives the state, compares `access_version`, applies, bumps the version, tombstones sessions where required, writes the audit row, all in one transaction. Cache invalidation and notifications run after commit.
5. **Idempotency**: the client sends `Idempotency-Key`. The key is stored in the audit row's metadata. A retry with the same key, actor, target and operation is re-authorised against current authority and returns the recorded effects with the person's current detail, flagged `replayed: true`; the same key with different input is `409 IDEMPOTENCY_KEY_REUSED`. Without a key, a retry after success fails on the stale token (`409 STALE_PREVIEW`), which is safe.
6. **High-risk** (password re-check): granting `admin`, suspending, terminating, archiving, deleting. Low-risk role changes need a reason only when removing a role.

Responsibility decisions: removing `teacher` from someone who is a class teacher or has active teaching assignments is a **blocker** unless the request carries `responsibilityDecision: "RELEASE"`. RELEASE clears `class_teacher_id` on their arms and sets their active `teacher_assignments` to `is_active = false`. It never deletes marks, results, attendance or assignments, and the audit row lists the affected arm and assignment ids. Replacing a class teacher with a named successor is Stage B.

### 3.5 Immediate enforcement

On suspend (and later terminate, archive):

1. `is_active = false`, lifecycle columns, `access_version + 1` in the transaction;
2. live sessions (web **and** mobile) are tombstoned (`sessions.revoked_at`, migration `20270301120000`) so the old token answers `USER_INACTIVE`, unused password-reset and web-handoff tokens are voided, and registered push device tokens are deleted;
3. after commit, the per-user revocation marker is set and cached entries are deleted (`revokeUserSessionCache`);
4. per-request fresh `is_active` in `PermissionsGuard` and service asserts is unchanged and is the backstop for the cache race.

On role change: no session action is needed, since permissions are not in the session. Acceptance test: a token issued before the change loses access on the very next request without any logout. Background jobs that act "as" a user must re-read the user; the audit found none that cache roles (see §7 open items for the review still outstanding).

### 3.6 Email change

An administrator changing a login email is an account-takeover primitive, so it is never silent:

- requires `currentPassword` of the actor and a reason;
- sets `email_verified = false`;
- revokes the person's sessions;
- notifies the **old** address that the sign-in email changed (sandboxed in tests), and the new one;
- the person signs in with the new email and their existing password, or uses forgot-password. The administrator never sees or sets a password.

A pending-change flow with a verification link to the new address (so the change only takes effect once the new mailbox is proven) is Stage B. **Until it exists, administrative email change is disabled** (`STAFF_ADMIN_EMAIL_CHANGE` unset; only the exact value `on` enables the direct-overwrite path, which must not be set in any environment): the safeguards above do not stop the new mailbox's owner taking the account through "Forgot password". The capability and the server both refuse with `EMAIL_CHANGE_DISABLED`. Staff rows exist only after an invitation was accepted, so correcting a mistyped address on a *pending invitation* is a separate Stage B route.

---

## 4. Database and migration plan

One migration, additive, no data rewrite beyond defaults:

`20270220120000_staff_management_stage_a`

- enum `EmploymentStatus` (`ACTIVE`, `ENDED`), enum `EmploymentType` (`FULL_TIME`, `PART_TIME`, `CONTRACT`, `VOLUNTEER`);
- `users`: `middle_name`, `department`, `job_title`, `employment_type`, `employment_start_date` (`DATE`), `employment_status` (default `ACTIVE`), `employment_end_date` (`DATE`), `employment_end_reason`, `suspended_at`, `suspension_reason`, `archived_at`, `access_version INTEGER NOT NULL DEFAULT 0`;
- `CHECK`: `employment_end_date IS NULL OR employment_status = 'ENDED'`; `suspension_reason` only when `suspended_at` set;
- index `(school_id, archived_at)` for directory filters.

Compatibility: every column is nullable or defaulted, no existing column changes meaning, old clients keep working. Rolling back the application leaves harmless columns. `20270220120000` sorts after the newest migration on `main` and after the last academic migration (`20270214120000_grading_overrides` in #598); the academic owner is told in the PR. The Prisma schema edit touches only `model User` (a shared surface, claimed in the PR).

RLS: no new table. `users` keeps its policy. Runtime role is unchanged.

Verified locally: full chain applied clean on PostgreSQL 16.15 (CI and production run 18; see Evidence for what that means).

---

## 5. Shared-file ownership and dependencies

| Surface | Action | Coordination |
|---|---|---|
| `packages/db/prisma/schema.prisma` | add columns/enums to `model User` only | claimed; #597/#598 edit other models; expect a textual merge, no semantic overlap |
| `packages/db/prisma/migrations/20270220120000_*` | new | after #598's last migration; academic owner to confirm no later one |
| `packages/types/src/staff/*`, `index.ts` | new directory; one export line | backend owns; contract-versioned |
| `apps/api/src/app.module.ts` | one import line | shared; trivial |
| `apps/api/src/modules/staff/*` | new | backend |
| `apps/api/src/common/auth/*` | modified in hardening | session tombstone, revocation marker on logout/reset, bounded Redis commands, atomic session creation; claimed in the PR update |
| `packages/db/src/seeds/system-roles.ts`, `packages/types/src/permissions.ts` | **not modified** | no new permission or role grant in Stage A; existing `user.read/update/deactivate`, `role.read/update` are used |
| `class-arms`, `teacher-assignments` modules | **not modified** in Stage A | the role-change RELEASE decision writes `class_arms.class_teacher_id` and `teacher_assignments.is_active` from the staff module, using the same columns and semantics as their own services; Stage B moves this behind a shared assignment service after review with the academic owner |
| CBT, grading, report-card code | not touched | |
| `audit-coverage.spec.ts` | not modified (it is in #597/#598's file lists) | new audit actions are tested in the staff specs instead |
| `docs/CODEX_HANDOFF.md`, `docs/deferred.md` | not modified | scoped journal only |

---

## 6. Custom roles and permission overrides: assessment

Not built. Reasons: (1) `PermissionsGuard` and ~every route are written against role keys and permission strings; schools do not yet have `Role` rows with `school_id` set, and the `(school_id, key)` unique already allows it, so the schema is ready but the **seeding, naming, escalation and review story is not**; (2) the delegation ceiling (§3.2 rule 5) is the control that makes custom roles safe, and it must be proven on the system roles first; (3) the owner asked that the immediate workflow not wait for it.

**Decision D1 (owner): do schools get custom roles and per-user overrides?** Recommendation: custom roles only (composed from the existing permission strings, capped by the creating admin's own permissions, owner-approved to include any money or student-data permission), and **no** per-user overrides (they make "what can this person do" unanswerable). Needs its own reviewed spec before code.

**Decision D2 (owner): should `teacher_profiles` become a staff profile for everyone?** Staff number, qualifications and specialty are required for staff who are not teachers. Recommendation: relax `teacher_profiles` creation to any active staff in Stage B (same table, same unique `(school_id, staff_number)`), rather than adding a second table.

**Decision D3 (owner): ownership transfer.** Needed before any owner can be suspended or removed. Separate workflow, not part of this work.

---

## 7. Staged plan

**Stage A (this branch, independently releasable):** migration; staff directory + detail; identity/employment edit; role change with preview/confirm, authority matrix, owner and self protection; suspend and reactivate with session revocation; on-demand session revoke; activity history; capabilities; audit; tests.

**Stage B:** invitation correction (name, role, phone) with `revoked_at`; pending-email-change verification; terminate, archive, restore with employment dates; centralised class/subject assignment with replacement and transfer previews (needs the academic owner's review of #597/#598 first); profile for non-teachers (D2); secure password-reset initiation by an administrator (sends the person a link; never sets or reveals a password).

**Stage C:** dependency-aware deletion eligibility; data-erasure kept separate; bulk actions; custom roles if D1 approved; integration qualification.

Open items not closed by Stage A: audit of BullMQ workers that act for a user; mobile app consumers of `GET /users` (kept unchanged; the new routes are additive); Stage B/C items above.

---

## 8. Compatibility

Contract revision 2 changes, announced in PR #603: outcome `warnings[]`; `DELETE /teacher-profiles/:id` deprecated, requiring `{reason, currentPassword}` and running the secure suspension (no deployed client called it; searched web/portal/mobile/CBT 2026-12-10); administrative email change disabled (`EMAIL_CHANGE_DISABLED`); idempotent replays re-authorised with the reason in the recorded request; optional `Idempotency-Key` on sessions/revoke; re-authentication throttled; only an owner may invite or resend an invitation for a new `admin`. Everything else keeps its shape.

## 9. Evidence

Filled in at the end of the session, see the journal `docs/journal/2026-12-10-staff-backend.md`.


## 10. Final Stage A security/integrity addendum (2026-12-10)

- **Academic concurrency:** all class-teacher/subject-assignment writers
  share `lockAndAssertTeacher` (`common/academic/teacher-duty.ts`), taking
  the same user-row lock RELEASE takes, so concurrent remove-role vs
  assign/reactivate cannot recreate a duty for a non-teacher. Assignment
  reactivation and class-arm reactivation revalidate the teacher;
  deactivation/unset stay unchecked. RELEASE uses `UPDATE … RETURNING`
  so counts/audited ids are the rows actually changed, and writes per-duty
  academic audit rows. History (marks/results/attendance) is untouched.
  No textual overlap with #597/#598 (they do not touch these services);
  a database-trigger backstop is deferred as a coordinated academic-side
  change, not added here.
- **Appointment writers:** Messaging/Admissions settings go through
  `staff/appointment-roles.ts` — one transaction, actor + wanted + all
  current holders locked, actor re-read, diff-only `resolveRoleChange`
  matrix, grant-requires-ACTIVE, suspended-holder cleanup, `accessVersion`
  bump, audit with roles before/after. Hostel house-masters (assignment
  table, not a role) got lock + actor recheck + audited user ids.
- **Background authority classification:** must-revalidate — import
  validate/commit (plus mid-commit recheck every 50 rows), AI subject/form
  comment and assignment-feedback generation, queued push token
  registration, announcement-email withdrawal/channel state. School-owned
  (may continue) — reminder campaigns (already revalidate confirmer),
  paid messaging (already re-derives at send), parent summaries,
  curriculum embed after recorded approval, report render/export
  materialisation (download stays HTTP-gated), push receipts, and the
  cron/outbox set audited in the takeover report. In-flight jobs already
  past a check can still complete; AI scope revalidation is deferred
  (output is suggestion/draft only).
- **PATCH concurrency:** revision 2 remains per-field last-writer-wins;
  optional `If-Match` profile etag + idempotency key is the revision-3
  recommendation for owner/Codex agreement, not implemented here.
- **Email change:** still disabled; gate verified unbypassed.
- **Migrations:** `20270220120000_staff_management_stage_a` and
  `20270301120000_session_revocation_tombstone`, sorting after the
  #597/#598 academic chain (`20270208…`–`20270215120000`) with no name
  collisions or dependencies on academic objects. The tombstone migration
  changes auth function return shapes: app + migration must roll together;
  rolling the app back across it without a forward fix is not safe.
  `scripts/staff-legacy-migration-check.sh` exercises clean install and
  upgrade from representative legacy records on PostgreSQL 18.
