# Staff Management 2.0 — API contract

**Contract revision: 2** (`STAFF_CONTRACT_REVISION` in `packages/types/src/staff/staff.dto.ts`)
**Backend owner:** Claude Code, branch `feat/staff-management-backend` (temporary takeover by Lord Cipher, 2026-12-10, recorded in the scoped journal). **Frontend owner:** Codex.
**Source of truth for types:** `@school-kit/types` → `packages/types/src/staff/staff.dto.ts`. Import the Zod schemas and TypeScript types from there; do not retype them.
**Background and design:** [`staff-management-v2.md`](staff-management-v2.md).

Rules of this document:

- Within a revision, backend may only **add optional response fields**. Anything else (a renamed field, a changed code, a new required request field, a changed state rule) is a new revision and is announced in the PR before it lands. The backend does not change this contract silently.
- **Revision 2 changes** (announced in PR #603): outcome `warnings[]` (`SESSION_CACHE_NOT_CLEARED`, `NOTIFICATION_NOT_SENT`); legacy `DELETE /teacher-profiles/:id` requires `{reason, currentPassword}` and is the secure suspension (§6); administrative email change is **disabled** (`EMAIL_CHANGE_DISABLED`, §3.4); idempotent replays are re-authorised against current authority and the reason is part of the recorded request; `POST /staff/:id/sessions/revoke` accepts an optional `Idempotency-Key`; re-authentication is throttled (`LOGIN_LOCKED` / `REAUTH_BUSY` / `REAUTH_UNAVAILABLE`); only an owner may invite or resend an invitation for a new `admin` (`ADMIN_OWNER_ONLY`).
- **Never recompute permissions in the client.** Show or hide actions from `capabilities` on the detail response. If an action is `allowed: false`, `reasonCode` says why and you may show it as disabled.
- Mock success is not integration evidence. The backend is implemented and tested for everything marked **Implemented** below; everything marked **Planned** does not exist and must not be called.

Base URL: `/api/v1`. All routes need the staff session (cookie or `Authorization: Bearer`) and are tenant-scoped by the session: a person in another school is a plain `404`.

---

## 1. Implementation status

| Area | Endpoints | Status |
|---|---|---|
| Directory, detail, role catalogue, activity | `GET /staff`, `/staff/:id`, `/staff/roles`, `/staff/:id/activity` | **Implemented** (Stage A) |
| Identity / employment / professional edit | `PATCH /staff/:id` | **Implemented** (Stage A) |
| Role change with preview and confirm | `POST /staff/:id/roles/preview`, `POST /staff/:id/roles` | **Implemented** (Stage A) |
| Suspend / reactivate | `POST /staff/:id/suspend[/preview]`, `…/reactivate[/preview]` | **Implemented** (Stage A) |
| Sign out of all devices | `POST /staff/:id/sessions/revoke` | **Implemented** (Stage A) |
| Invitation correction (name, role, phone), pending email change with verification, admin-initiated password-reset link | — | **Planned** (Stage B) |
| Terminate / archive / restore, employment end date and reason | — | **Planned** (Stage B). Detail already returns `employment.*`, `lifecycleState` `ENDED`/`ARCHIVED`; no route produces them yet. |
| Class-teacher and subject assignment management, replacement, transfer | — | **Planned** (Stage B). Existing `PATCH /class-arms/:id` and `/teacher-assignments` are unchanged and remain the way to do this today. |
| Staff number / qualifications for people with **no** professional profile | — | **Planned**, needs owner decision D2 |
| Dependency-aware deletion, bulk actions, custom roles | — | **Planned** (Stage C), custom roles need owner decision D1 |

Existing routes: `GET /users`, `GET /users/invitations`, `POST /users/invite`, `POST /users/invitations/:id/resend`, `POST /users/invitations/:id/revoke`, `/teacher-profiles`, `POST /users/:id/photo`, `/users/photo-urls` — with the two revision-2 changes above (admin invitations are owner-only; legacy teacher-profile DELETE needs reason + password). No deployed web, portal, mobile or CBT client calls that DELETE (searched 2026-12-10); the only callers were tests, now updated. `GET /users` still omits the caller and is unpaginated; **new screens should use `GET /staff`**.

---

## 2. Conventions

### Errors

Standard envelope, as everywhere:

```json
{ "error": { "code": "PROTECTED_OWNER", "message": "Owner accounts are protected and cannot be changed here.", "details": { "code": "PROTECTED_OWNER" } } }
```

Branch on `error.code`, never on `message`. HTTP status is secondary.

| HTTP | `error.code` | When | `details` |
|---|---|---|---|
| 400 | `VALIDATION_ERROR` | request body/query failed its schema | zod issues |
| 400 | `REASON_REQUIRED` | an operation that needs a reason was sent without one | |
| 400 | `INVALID_PREVIEW` | `previewToken` is not one the server issued | |
| 400 | `INVALID_IDEMPOTENCY_KEY` | header malformed | |
| 400 | `UNKNOWN_ROLE`, `NO_CHANGE`, `NO_BASE_ROLE` | role change is not meaningful | `{ code, roleKeys? }` |
| 401 | `MISSING_BEARER_TOKEN`, `INVALID_SESSION`, `SESSION_EXPIRED`, `USER_INACTIVE` | the **caller's** session. A suspended person's old token yields `USER_INACTIVE` (never tell them signing in again will help); after reactivation the same old token yields `INVALID_SESSION`; sign-out-everywhere, logout and password reset yield `INVALID_SESSION`. | |
| 403 | `FORBIDDEN` | the caller lacks the permission for the route (not an owner/admin) | |
| 403 | `SELF` | acting on your own access (use capabilities to hide) | |
| 403 | `PROTECTED_OWNER` | target holds `owner` | |
| 403 | `ADMIN_OWNER_ONLY` | only an owner may manage or grant `admin` | `{ roleKeys? }` |
| 403 | `NO_AUTHORITY` | caller is neither owner nor admin | |
| 403 | `OWNER_ROLE_NOT_ASSIGNABLE` | tried to grant or remove `owner` | |
| 403 | `ROLE_NOT_DELEGABLE` | the change involves a permission the caller does not hold | `{ roleKeys }` |
| 403 | `REAUTHENTICATION_REQUIRED` / `REAUTHENTICATION_FAILED` | the caller's own password is missing / wrong |
| 403 | `EMAIL_CHANGE_DISABLED` | `email` was sent in a PATCH while administrative email change is disabled (the current state) |
| 429 | `LOGIN_LOCKED` / `REAUTH_BUSY` | re-authentication throttled; `details.retryAfterSeconds` | 
| 502 | `REAUTH_UNAVAILABLE` | re-authentication could not be checked safely; nothing was changed | |
| 404 | `NOT_FOUND` | person does not exist **in your school** (also for another school's id, and for a platform administrator) | |
| 409 | `STALE_PREVIEW` | preview expired or the person/duties/caller changed since | `{ reason: "EXPIRED" \| "MISMATCH" }` |
| 409 | `BLOCKED` | preview had blockers or an undecided decision | `{ blockers, requiredDecisions }` |
| 409 | `INVALID_LIFECYCLE_TRANSITION` | not allowed from the person's current state | `{ from, operation }` |
| 409 | `IDEMPOTENCY_KEY_REUSED` | same key, different request | |
| 409 | `LAST_OWNER` | would leave the school with no active owner (defence in depth; normally unreachable) | |
| 409 | `EMAIL_TAKEN`, `PHONE_TAKEN`, `EMAIL_OR_PHONE_TAKEN`, `STAFF_NUMBER_TAKEN` | uniqueness | |
| 409 | `NO_PROFESSIONAL_PROFILE` | tried to edit staff number/qualifications for someone with no profile | |

`403 FORBIDDEN` vs the specific codes above: a specific code means the caller **is** an administrator but not for **this** person.

### Pagination

Offset pagination, because staff lists are school-sized: `?page=1&pageSize=25` (`pageSize` ≤ 100). Response `meta: { page, pageSize, total }`. Order is stable (last name, first name, id).

### Dates

`YYYY-MM-DD` for calendar dates (`employmentStartDate`, `employment.endDate`); ISO-8601 UTC strings for moments.

### Idempotency

Confirm routes (roles, suspend, reactivate, sessions/revoke) accept an optional `Idempotency-Key` header (8–128 chars of `A–Z a–z 0–9 - _`; the API's CORS preflight allows it for approved origins, proven by `staff-idempotency-transport.spec.ts`; a same-origin preview proxy must forward it unchanged — **as of frontend `a767b93` the hosted preview proxy does not** (it builds an allowlisted header set without it), so hosted-preview confirmations currently lose replay protection until Codex adds the forward; production direct-to-API calls are unaffected). Generate one per **user intention** (one click of the final confirm button) and **reuse it on network retry**. A retry returns the recorded effects with the person's **current** detail, flagged `"replayed": true`, and writes nothing twice. A replay is a new request: it is re-authorised against the caller's and target's current state, and re-authentication still applies where the operation needs it. The same key with a different body **or reason** is `409 IDEMPOTENCY_KEY_REUSED`. Without a key, a retry after success fails safely (`NO_CHANGE`, `INVALID_LIFECYCLE_TRANSITION` or `STALE_PREVIEW`) and changes nothing. `PATCH /staff/:id` does not accept a key yet. Profile PATCH concurrency in revision 2 is per-field last-writer-wins under the row lock (disjoint-field edits merge; a same-field stale write can overwrite a newer value). Optimistic concurrency (`If-Match` over a profile etag, plus an optional idempotency key) is the agreed revision-3 direction, flagged for Codex coordination; it is not implemented in Stage A and clients must not send `If-Match` or a version field yet.

### Preview → confirm (all reviewed operations)

1. `POST …/<operation>/preview` with the intended change. Returns a `StaffOperationPreviewDto`. **Nothing is written.**
2. Show the user `impact`, `blockers` and `requiredDecisions`. If `canConfirm` is false, do not offer a confirm button; offer the decision controls.
3. If `requiresReason`, collect a reason (3–500 chars). If `requiresReauthentication`, collect the **caller's own password** (never the target's).
4. `POST …/<operation>` with the same body, plus `previewToken`, `reason` and `currentPassword` as needed. Send `Idempotency-Key`.
5. On `409 STALE_PREVIEW`, discard the token, re-run the preview, and show the user the new impact. Tokens live 10 minutes.

The `previewToken` is opaque. It is proof that the server computed that impact, **not** permission to act: the confirmation re-checks authority, dependencies and freshness itself.

---

## 3. Endpoints

All `…/:id` use the person's **user id**; the same id every existing screen uses (`User.id`).

### 3.1 `GET /staff` — directory

Permission: `user.read` (owner, admin).

Query (`listStaffQuerySchema`):

| Param | Type | Default | Notes |
|---|---|---|---|
| `search` | string 1–100 | | matches first/middle/last name, email, phone, staff number (case-insensitive substring) |
| `role` | one of the role keys | | holds this role (as any of their roles) |
| `lifecycle` | `CURRENT` \| `ALL` \| `ACTIVE` \| `SUSPENDED` \| `ENDED` \| `ARCHIVED` | `CURRENT` | `CURRENT` = everyone not archived |
| `page`, `pageSize` | int | 1, 25 | |

Response `StaffListResponse`: `{ data: StaffListItemDto[], meta: { page, pageSize, total } }`. Includes the caller (`isCurrentUser: true`). Invited-but-not-accepted people are **not** here; they come from `GET /users/invitations`.

```json
{
  "data": [
    {
      "id": "6f1c7a52-5d0e-4b0e-9a47-1d2f0f6c1a01",
      "firstName": "Adaeze", "middleName": null, "lastName": "Okafor", "displayName": "Adaeze Okafor",
      "email": "adaeze.okafor@example.test", "phone": "+2348010000001",
      "roles": [ { "key": "teacher", "name": "Teacher", "kind": "BASE" }, { "key": "admission_officer", "name": "Admissions officer", "kind": "APPOINTMENT" } ],
      "lifecycleState": "ACTIVE",
      "department": "Sciences", "jobTitle": "Senior Teacher", "employmentType": "FULL_TIME",
      "staffNumber": "T-0042", "hasPhoto": true,
      "lastLoginAt": "2026-12-09T08:14:00.000Z", "createdAt": "2026-01-12T09:00:00.000Z", "isCurrentUser": false
    }
  ],
  "meta": { "page": 1, "pageSize": 25, "total": 1 }
}
```

`roles[].kind`: `PROTECTED` (owner), `BASE` (a main role), `APPOINTMENT` (added alongside a main role). Roles are returned protected first, then main, then appointments.

### 3.2 `GET /staff/:id` — detail

Permission: `user.read`. Response `StaffDetailDto` = list item plus:

```json
{
  "emailVerified": true, "phoneVerified": false,
  "employment": { "status": "ACTIVE", "type": "FULL_TIME", "startDate": "2024-09-01", "endDate": null, "endReason": null },
  "access": { "isActive": true, "suspendedAt": null, "suspensionReason": null, "activeSessionCount": 2, "accessVersion": 3 },
  "effectivePermissions": ["attendance.mark", "class-arm.read", "…"],
  "professionalProfile": { "profileId": "…", "staffNumber": "T-0042", "qualifications": "B.Ed", "specialty": "Physics", "nutNumber": null, "joinedAt": "2024-09-01T00:00:00.000Z" },
  "academic": { "classTeacherArms": [ { "armId": "…", "armName": "JSS 1A", "levelName": "JSS 1" } ], "activeTeachingAssignmentCount": 3 },
  "capabilities": {
    "updateProfile":  { "allowed": true },
    "updateEmail":    { "allowed": false, "reasonCode": "EMAIL_CHANGE_DISABLED" },
    "changeRoles":    { "allowed": true },
    "suspend":        { "allowed": true, "requiresReason": true, "requiresReauthentication": true },
    "reactivate":     { "allowed": false, "reasonCode": "WRONG_STATE" },
    "revokeSessions": { "allowed": true, "requiresReason": true },
    "viewActivity":   { "allowed": true },
    "assignableRoleKeys": ["teacher", "bursar", "librarian", "admission_officer"]
  }
}
```

- `effectivePermissions` is `["*"]` for an owner. It is informational; do not gate UI on it, use `capabilities`.
- `professionalProfile` is `null` for anyone without a teacher profile (today, most non-teachers). See D2.
- `capabilities.*.reasonCode`: `SELF`, `PROTECTED_OWNER`, `ADMIN_OWNER_ONLY`, `NO_AUTHORITY`, `NO_PERMISSION`, `WRONG_STATE`, `EMAIL_CHANGE_DISABLED` (on `updateEmail` while email change is disabled).
- `access.accessVersion` is informational only.
- Capability-level `requiresReason`/`requiresReauthentication` are defaults for the action, not a promise for a specific change: e.g. `changeRoles` reports `requiresReason: false`, but a particular role change (removing a role, granting `admin`) may still require a reason and/or password — the preview's `requiresReason`/`requiresReauthentication` are authoritative for that change.

### 3.3 `GET /staff/roles` — role catalogue

Permission: `role.read`. Response `StaffRoleCatalogueResponse`: each system role with `kind`, `description`, `permissionCount` (`-1` for owner's wildcard) and whether **this caller** may hand it out (`assignable`, with `reasonCode` when not: `OWNER_ROLE_NOT_ASSIGNABLE`, `ADMIN_OWNER_ONLY`, `ROLE_NOT_DELEGABLE`). For a specific person use that person's `capabilities.assignableRoleKeys`.

### 3.4 `PATCH /staff/:id` — edit identity, employment, professional details

Permission: `user.update`. Body `updateStaffSchema` (strict; unknown fields are 400; at least one field):

| Field | Type | Notes |
|---|---|---|
| `firstName`, `lastName` | string 1–60 | |
| `middleName` | string ≤60 or `null` | `null`/empty clears |
| `email` | email | **disabled**: any presence of `email` is `403 EMAIL_CHANGE_DISABLED`; see below |
| `phone` | `+?[0-9]{10,15}` or `null` | resets `phoneVerified` |
| `department`, `jobTitle` | string ≤80 or `null` | |
| `employmentType` | `FULL_TIME` \| `PART_TIME` \| `CONTRACT` \| `VOLUNTEER` or `null` | |
| `employmentStartDate` | `YYYY-MM-DD` or `null` | |
| `professionalProfile` | `{ staffNumber?, qualifications?, specialty?, nutNumber? }` | only when a profile exists, else `409 NO_PROFESSIONAL_PROFILE` |
| `reason`, `currentPassword` | | accepted by the schema; not used while email change is disabled |

Changing the **email** is **disabled** in the deployed configuration until the pending-email verification workflow exists (Stage B). A server flag (`STAFF_ADMIN_EMAIL_CHANGE`) exists in code; it must remain unset/not `on` — enabling it would switch on an unverified direct-overwrite path, which is not part of this contract and must never be enabled: a direct overwrite would hand the account to whoever controls the new mailbox, through "Forgot password". The capability reports `allowed: false, reasonCode: "EMAIL_CHANGE_DISABLED"`, and the server refuses any PATCH containing `email` with that code, changing nothing. Do not build UI that offers it; when the verified workflow lands it will be announced as a contract revision. Administrators never see or set a password.

Response `StaffOperationOutcomeDto` (`operation: "UPDATE_PROFILE"`) with the refreshed `staff` detail and `effects.fieldsChanged` (e.g. `["department","professionalProfile.specialty"]`, `"email"`, `"phone"`).

Profile edits are allowed on yourself (except email) and, for an owner, on another owner (except email). Not allowed on archived staff.

### 3.5 Role change

**Preview** `POST /staff/:id/roles/preview` — permission `role.update`. Body `roleChangeBodySchema`:

```json
{ "addRoleKeys": ["admission_officer"], "removeRoleKeys": [], "responsibilityDecision": "RELEASE" }
```

- It is an **edit of the person's current roles**, not a replacement: roles you do not name are untouched, so an appointment made in Messaging or Admissions settings is not lost when you change a main role. Concurrent edits to different roles do not overwrite each other.
- `responsibilityDecision` (`"RELEASE"`) is only meaningful when removing `teacher` from someone who is a class teacher or has active teaching assignments.

Response `StaffOperationPreviewDto`:

```json
{
  "operation": "CHANGE_ROLES",
  "previewToken": "eyJkIjoi…",
  "expiresAt": "2026-12-10T10:20:00.000Z",
  "target": { "id": "6f1c7a52-…", "displayName": "Adaeze Okafor" },
  "canConfirm": false,
  "blockers": [
    { "code": "ACTIVE_TEACHING_RESPONSIBILITIES",
      "message": "This person is a class teacher or has active teaching assignments that need the teacher role.",
      "details": { "classTeacherArms": [ { "armId": "…", "armName": "JSS 1A", "levelName": "JSS 1" } ], "activeTeachingAssignmentCount": 3 } }
  ],
  "requiredDecisions": [
    { "key": "responsibilityDecision", "options": ["RELEASE"],
      "message": "RELEASE removes them as class teacher and switches off their teaching assignments. Marks, results and attendance are kept." }
  ],
  "requiresReason": true,
  "requiresReauthentication": false,
  "impact": {
    "rolesBefore": ["librarian", "teacher"], "rolesAfter": ["librarian"],
    "permissionsGained": [], "permissionsLost": ["attendance.mark", "…"],
    "sessionsToEnd": 0,
    "classTeacherArms": [ { "armId": "…", "armName": "JSS 1A", "levelName": "JSS 1" } ],
    "activeTeachingAssignmentCount": 3,
    "lifecycleBefore": "ACTIVE", "lifecycleAfter": "ACTIVE"
  }
}
```

Authority problems (self, owner, admin-only, not delegable, unknown role, no main role, no change) are **errors on the preview too**, not blockers. Blockers are things a decision can resolve.

`requiresReason`: true when any role is removed or `admin` is granted. `requiresReauthentication`: true when `admin` is granted.

**Confirm** `POST /staff/:id/roles` — body `confirmRoleChangeSchema`: the same `addRoleKeys`/`removeRoleKeys`/`responsibilityDecision`, plus `previewToken`, `reason?`, `currentPassword?`. Header `Idempotency-Key`. Response `StaffOperationOutcomeDto` (`operation: "CHANGE_ROLES"`).

Effect on the person: **immediate, on the next request, on every device**, with no sign-out. Permissions are read from roles on every request; nothing about roles is held in the session. A newly granted role also works at once.

The `RELEASE` decision: clears the person as class teacher of their arms and switches their teaching assignments off (`isActive=false`). **No assignment, mark, result or attendance record is deleted.** Not undone by re-adding the role; reassign explicitly (existing screens).

Rules the server enforces (see matrix, §4): nobody changes themselves; owners are untouchable; `owner` is never granted or removed; only an owner grants/removes/manages `admin`; the actor must hold every permission of every role they add or remove (checked per role and on the union); the result must keep at least one main role.

### 3.6 Suspend

**Preview** `POST /staff/:id/suspend/preview` (empty body `{}`) — permission `user.deactivate`. `impact.sessionsToEnd` = live sessions that will end; `requiresReason` and `requiresReauthentication` are `true`. Academic duties are shown but **not** removed by suspension.

**Confirm** `POST /staff/:id/suspend` — body `{ previewToken, reason (3–500), currentPassword }`. Header `Idempotency-Key`. Response `operation: "SUSPEND"`, `effects.sessionsEnded`.

Effect, in one transaction: `lifecycleState` → `SUSPENDED`; every live session (web **and** mobile) ended (tombstoned, so the old token answers `USER_INACTIVE`); unused password-reset links and web-handoff tokens voided; push device registrations removed; after commit, cached sessions cleared. The old credentials stop working immediately. The staff record, roles and duties are kept. The outcome's `warnings` may contain `SESSION_CACHE_NOT_CLEARED`: the suspension committed and permission-guarded routes refuse at once, but a cached session may be honoured by AuthGuard-only routes for up to 30 seconds — show the warning, do not retry the suspension.

### 3.7 Reactivate

**Preview** `POST /staff/:id/reactivate/preview` (`{}`). Blocker `NO_BASE_ROLE` if the person holds no main role (give them one first). **Confirm** `POST /staff/:id/reactivate` — body `{ previewToken, reason? }`.

Effect: `ACTIVE`, may sign in again. **Nothing else is restored**: sessions are not revived (they sign in again), and responsibilities released earlier stay released. Roles are exactly what the person held, re-validated; outdated privileges are not re-granted.

### 3.8 `POST /staff/:id/sessions/revoke` — sign out of all devices

Permission `user.update`. Body `{ reason }` (3–500). Optional `Idempotency-Key` header: a retry with the same key does not sign out sessions created after the first call. No preview: reversible by the person signing in. Does not suspend and does not touch push devices. Response `operation: "REVOKE_SESSIONS"`. Not on yourself, owners, or (admin→admin).

### 3.9 `GET /staff/:id/activity`

Permission `user.read`. `?page&pageSize`. Newest first. `StaffActivityResponse`:

```json
{ "data": [ {
    "id": "…", "at": "2026-12-10T09:58:00.000Z",
    "action": "staff.roles-change", "label": "Roles changed",
    "actor": { "id": "…", "displayName": "Chinedu Eze" }, "reason": "Moved to the library",
    "summary": { "rolesBefore": ["teacher"], "rolesAfter": ["librarian"], "rolesAdded": ["librarian"], "rolesRemoved": ["teacher"] }
  } ], "meta": { "page": 1, "pageSize": 25, "total": 7 } }
```

`action` values: `staff.profile-update`, `staff.roles-change`, `staff.suspend`, `staff.reactivate`, `staff.sessions-revoke`, plus the older `teacher-profile.create|update|delete`. Use `label` for display and treat unknown `action`s as displayable by their `label`. `summary` is an allow-listed, redacted subset (emails masked; names, passwords, tokens and IPs are never included). `actor` is `null` only for system events; a deleted actor shows `"Former staff member"`.

---

## 4. Authority and permission matrix

Who may do what to whom. **Enforced server-side on every request**; the frontend uses `capabilities` and never this table. "Admin" = holds `admin` and not `owner`.

| Actor ↓ / Target → | Teacher / bursar / other staff | Admin | Owner | Self |
|---|---|---|---|---|
| **Owner** — change roles | yes | yes | no `PROTECTED_OWNER` | no `SELF` |
| **Owner** — suspend / reactivate / revoke sessions | yes | yes | no | no |
| **Owner** — edit profile | yes | yes | yes (not email) | yes (not email) |
| **Owner/Admin** — edit email | disabled for everyone (`EMAIL_CHANGE_DISABLED`) | | | |
| **Admin** — change roles | yes, any role they hold themselves, never `admin`/`owner` | no `ADMIN_OWNER_ONLY` | no | no |
| **Admin** — suspend / reactivate / revoke | yes | no | no | no |
| **Admin** — edit profile | yes | no | no | yes (not email) |
| **Everyone else** | no `FORBIDDEN` | | | |

Role grants:

| Role | Who may grant/remove |
|---|---|
| `owner` | **nobody** (ownership transfer is a separate workflow, not built) |
| `admin` | owner only; granting needs the owner's password |
| every other system role | owner; admin if the admin holds every permission the role has (today: all of them) |

Permissions used by the routes: `user.read`, `user.update`, `user.deactivate`, `role.read`, `role.update` — all already held by owner and admin only; no seed or role change is part of this work. `timetable.own.read` is treated as covered by `timetable.read` (a narrower slice), the only such rule.

**Roles are additive.** A person may hold several (`teacher` + `admission_officer`, `librarian` + `teacher`, `principal` + `teacher`, `head_teacher` + `teacher`). The union of permissions applies. Appointment roles (`admission_officer`, `principal`, `head_teacher`, `inbox_officer`) never stand alone.

**Class teacher is not a role.** Being a class teacher (`ClassArm.classTeacherId`) confers no permission. A teacher's access to their class comes from the `teacher` role plus the teacher-scope rules, exactly as before.

---

## 5. Actions available per lifecycle state

`lifecycleState` is derived: `ARCHIVED` if archived, else `ENDED` if employment ended, else `SUSPENDED` if the account is switched off, else `ACTIVE`. (`INVITED` people are invitations, not staff rows.)

| State | Profile edit | Change roles | Suspend | Reactivate | Revoke sessions | Activity |
|---|---|---|---|---|---|---|
| `ACTIVE` | yes | yes | yes | no | yes | yes |
| `SUSPENDED` | yes | **yes** (e.g. fix roles before reactivating) | no | yes | yes | yes |
| `ENDED` | yes | no | no | no (Stage B) | yes | yes |
| `ARCHIVED` | no | no | no | no (restore, Stage B) | yes | yes |

Only the first two states are produced by Stage A routes. A row deactivated the old way (`DELETE /teacher-profiles/:id`, which sets `is_active=false`) reads as `SUSPENDED` with no reason and can be reactivated here.

Transitions implemented: `ACTIVE → SUSPENDED` (suspend), `SUSPENDED → ACTIVE` (reactivate). Planned (Stage B): `ACTIVE|SUSPENDED → ENDED` (end employment: date, reason, resolve responsibilities), `ENDED → ARCHIVED`, `ARCHIVED → ENDED|ACTIVE` (restore, re-validating roles and duties).

---

## 6. Compatibility

- Revision 2 is the compatibility statement; the changes are listed at the top. Everything not listed there is unchanged, including `GET /users` (still excludes the caller, still unpaginated) and `UserListItemDto`.
- `DELETE /teacher-profiles/:id` is **deprecated**: it now runs the same secure suspension as `POST /staff/:id/suspend` without the preview step, so it requires `{reason (3–500), currentPassword}` and answers `204`; bodyless calls get `400 REASON_REQUIRED`, a missing password `403 REAUTHENTICATION_REQUIRED`. Authority, last-owner, session-ending and audit are identical to suspend, with one extra gate: the route also requires the `teacher-profile.delete` permission. Calling it for an already-suspended person (after the reason + password checks) still answers `204`. New UI must use `/staff/:id/suspend`. Removal criterion: after the staff frontend ships on `/staff` and one release with zero `source: "teacher-profile-delete"` audit rows, the alias is removed (or answers `410`) in a later revision.
- Only an owner may invite a new `admin` or resend an admin invitation; admins inviting other roles are unaffected. The invite UI should hide the admin option for non-owners and handle `ADMIN_OWNER_ONLY`.
- Deploy behind a controlled cutover. Migration 20270301130000 makes a tombstoned session appear expired to old guards on a database read. Old processes can still trust their stale Redis entries or issue sessions without the credential epoch check. Fence all old instances and workers during migration and clear staff authentication cache entries before admitting traffic. See the [staff recovery runbook](../runbooks/staff-stage-a-cutover.md).
- Mobile staff companion: no change required; a suspended person's mobile session answers `401 USER_INACTIVE` on the next request (show the deactivated message, not "sign in again"), a signed-out one `401 INVALID_SESSION`.

## 7. What the frontend must handle

- `401` on **any** call = the caller's own session ended (e.g. another admin suspended them). Route to sign-in.
- `403` with a specific code on a button you showed: your capabilities are stale; refetch the detail.
- `409 STALE_PREVIEW`: re-preview and re-show the impact; never auto-confirm.
- Show `blockers` and `requiredDecisions` verbatim; do not paraphrase the safety text.
- Never display or log `previewToken`, `currentPassword`, or anything from `Idempotency-Key`.
- Show outcome `warnings` as warnings on a committed change; never present them as clean success and never auto-retry the operation. `SESSION_CACHE_NOT_CLEARED` can accompany suspend and sessions/revoke. `NOTIFICATION_NOT_SENT` is emitted only by an actual email change, which is disabled in revision 2, so it is currently unreachable. The legacy DELETE (204, no body) can never surface a warning; a cache-clear failure there is logged server-side only.

## 8. Directory class filtering and export — agreed plan, not yet implemented

Requested by the frontend (PR #602): server-side class filtering and a consistent filtered export. Neither exists in revision 2; `GET /staff` filters are exactly those in §3.1, and unknown query params are `400`. Until this lands, the frontend loads all directory pages and filters/exports client-side; that loop refuses incomplete reads but is a heuristic, not a snapshot (equal-size swaps between pages can pass its size check).

Agreed backward-compatible plan, sequenced after the Stage A release candidate so it does not delay it, and announced as **contract revision 3** when implemented (a new optional query param is additive in effect but outside revision 2's letter):

1. `GET /staff?classArmId=<uuid>` — optional, additive. Semantics match the current UI exactly: the person **is class teacher of that arm** (`ClassArm.classTeacherId`), inactive arms still match, subject-teaching assignments are not included (a separate, explicitly named future param if ever wanted, needing academic-year/term rules and academic-owner coordination). Malformed uuid → `400`; nonexistent or other-school arm → empty list with `total: 0` (no existence oracle). Composes AND with `search`/`role`/`lifecycle`; ordering and pagination unchanged; invitations remain absent from `/staff`. Deploy order: backend first — a frontend sending `classArmId` to a revision-2 backend gets `400`.
2. `GET /staff/export?<same filters>` — single-shot server export read: all matches from one query in one tenant transaction (one MVCC snapshot for membership and row fields), same `user.read` + owner/admin gate as the directory, hard cap with an explicit error (never silent truncation), `Cache-Control: no-store`, every export audited (filter shape only, never the search term). JSON rows, not a server CSV — the frontend's existing export menu formats CSV/Excel/PDF/print from one column set. Cursor pagination and snapshot tokens were considered and rejected: more machinery for a weaker guarantee at school scale.
3. Open scope decision for owner/Codex before export is built: pending invitations are in today's client-side export but are not staff rows. Options: staff-only export with invitations merged client-side, or staff-only export as a product decision. Including invitations server-side in the same transaction is materially bigger and is not planned for Stage A.

## 9. Open questions for the owner (do not build UI that assumes an answer)

- **D1** Custom school roles and per-user permission overrides: not built. Recommendation in `staff-management-v2.md` §6.
- **D2** Whether `teacher_profiles` becomes everyone's staff profile (staff number, qualifications for non-teachers). Until answered, `professionalProfile` is `null` for non-teachers and cannot be created here.
- **D3** Ownership transfer. Until it exists, owners cannot be demoted, suspended or removed through any route.


## 10. Final Stage A security/integrity behaviour (no DTO revision change)

These are server behaviour tightenings on existing routes, announced here
for Codex; the DTO contract stays revision 2 and no request/response shape
changes:

- **Academic duties:** creating a teaching assignment, reactivating one
  (`PATCH /teacher-assignments/:id {isActive:true}`), setting a class
  teacher, and reactivating a class arm that already carries a teacher now
  all lock-and-revalidate that the person is an active teacher. A person
  whose teacher role was removed (RELEASE) therefore gets the existing
  `400 VALIDATION_ERROR` with issue code `not_a_teacher` (or `inactive`)
  on those calls instead of silently regaining a duty. Deactivation and
  unsetting a class teacher remain always allowed. RELEASE now also writes
  `class-arm.update` / `teacher-assignment.update` audit rows with
  `source: "staff.roles-change"`.
- **Appointment-role settings:** `PUT /messages/settings/staff` and the
  Admissions officers PUT now enforce the same authority matrix as
  `/staff` role changes. Previously-succeeding abusive calls can now fail
  with `403` codes `PROTECTED_OWNER`, `ADMIN_OWNER_ONLY`, `SELF`, or
  `ROLE_NOT_DELEGABLE` (same error envelope). Unchanged holders are not
  re-judged; omitting a protected holder is a removal and is denied.
  Grants to suspended staff are refused with the existing validation
  message; omitting a suspended/promoted holder removes the role.
  Appointment changes bump `accessVersion`, so an outstanding staff
  preview for that person goes stale.
- **Background authority:** queued import validate/commit and AI
  generation jobs revalidate the initiator at execution; a suspended or
  demoted initiator's job fails unrecoverably with `AUTHORITY_REVOKED`
  and writes nothing further. Queued push sends drop tokens that are no
  longer registered (e.g. deleted by suspension). Announcement email
  rechecks withdrawal/channel state before each batch; remaining queued
  rows become `SKIPPED`/`EMAIL_OFF`.
- **Administrative email change remains disabled** in revision 2:
  `STAFF_ADMIN_EMAIL_CHANGE` must remain unset/not `on`; none of the above
  changes bypass that gate.
- **Hosted preview proxy (Codex-owned, unchanged):** it still strips
  `Idempotency-Key` at frontend `a767b93`; the fix in §2 is still required
  before hosted-preview qualification. Production transport remains
  unqualified by the relay results.
