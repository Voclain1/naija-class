# Staff Management 2.0 — API contract

**Contract revision: 1** (`STAFF_CONTRACT_REVISION` in `packages/types/src/staff/staff.dto.ts`)
**Backend owner:** Claude Code, branch `feat/staff-management-backend`. **Frontend owner:** Codex.
**Source of truth for types:** `@school-kit/types` → `packages/types/src/staff/staff.dto.ts`. Import the Zod schemas and TypeScript types from there; do not retype them.
**Background and design:** [`staff-management-v2.md`](staff-management-v2.md).

Rules of this document:

- Within revision 1, backend may only **add optional response fields**. Anything else (a renamed field, a changed code, a new required request field, a changed state rule) is revision 2 and is announced in the PR before it lands. The backend does not change this contract silently.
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

Existing routes that keep working unchanged: `GET /users`, `GET /users/invitations`, `POST /users/invite`, `POST /users/invitations/:id/resend`, `POST /users/invitations/:id/revoke`, all `/teacher-profiles`, `POST /users/:id/photo`, `/users/photo-urls`. `GET /users` still omits the caller and is unpaginated; **new screens should use `GET /staff`**.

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
| 401 | `MISSING_BEARER_TOKEN`, `INVALID_SESSION`, `SESSION_EXPIRED`, `USER_INACTIVE` | the **caller's** session. Treat as "sign in again". A suspended person's old token yields `INVALID_SESSION` or `USER_INACTIVE`. | |
| 403 | `FORBIDDEN` | the caller lacks the permission for the route (not an owner/admin) | |
| 403 | `SELF` | acting on your own access (use capabilities to hide) | |
| 403 | `PROTECTED_OWNER` | target holds `owner` | |
| 403 | `ADMIN_OWNER_ONLY` | only an owner may manage or grant `admin` | `{ roleKeys? }` |
| 403 | `NO_AUTHORITY` | caller is neither owner nor admin | |
| 403 | `OWNER_ROLE_NOT_ASSIGNABLE` | tried to grant or remove `owner` | |
| 403 | `ROLE_NOT_DELEGABLE` | the change involves a permission the caller does not hold | `{ roleKeys }` |
| 403 | `REAUTHENTICATION_REQUIRED` / `REAUTHENTICATION_FAILED` | the caller's own password is missing / wrong | |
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

Confirm routes accept an optional `Idempotency-Key` header (8–128 chars of `A–Z a–z 0–9 - _`). Generate one per **user intention** (one click of the final confirm button) and **reuse it on network retry**. A retry returns the original result with `"replayed": true` and writes nothing twice. The same key with a different body is `409 IDEMPOTENCY_KEY_REUSED`. Without a key, a retry after success fails safely (`NO_CHANGE`, `INVALID_LIFECYCLE_TRANSITION` or `STALE_PREVIEW`) and changes nothing.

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
    "updateEmail":    { "allowed": true, "requiresReason": true, "requiresReauthentication": true },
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
- `capabilities.*.reasonCode`: `SELF`, `PROTECTED_OWNER`, `ADMIN_OWNER_ONLY`, `NO_AUTHORITY`, `NO_PERMISSION`, `WRONG_STATE`.
- `access.accessVersion` is informational only.

### 3.3 `GET /staff/roles` — role catalogue

Permission: `role.read`. Response `StaffRoleCatalogueResponse`: each system role with `kind`, `description`, `permissionCount` (`-1` for owner's wildcard) and whether **this caller** may hand it out (`assignable`, with `reasonCode` when not: `OWNER_ROLE_NOT_ASSIGNABLE`, `ADMIN_OWNER_ONLY`, `ROLE_NOT_DELEGABLE`). For a specific person use that person's `capabilities.assignableRoleKeys`.

### 3.4 `PATCH /staff/:id` — edit identity, employment, professional details

Permission: `user.update`. Body `updateStaffSchema` (strict; unknown fields are 400; at least one field):

| Field | Type | Notes |
|---|---|---|
| `firstName`, `lastName` | string 1–60 | |
| `middleName` | string ≤60 or `null` | `null`/empty clears |
| `email` | email | **sensitive**: needs `reason` and `currentPassword`; see below |
| `phone` | `+?[0-9]{10,15}` or `null` | resets `phoneVerified` |
| `department`, `jobTitle` | string ≤80 or `null` | |
| `employmentType` | `FULL_TIME` \| `PART_TIME` \| `CONTRACT` \| `VOLUNTEER` or `null` | |
| `employmentStartDate` | `YYYY-MM-DD` or `null` | |
| `professionalProfile` | `{ staffNumber?, qualifications?, specialty?, nutNumber? }` | only when a profile exists, else `409 NO_PROFESSIONAL_PROFILE` |
| `reason`, `currentPassword` | | required when `email` is present |

Changing the **email**: the server (1) checks the caller's own password, (2) sets `emailVerified=false`, (3) ends **all** of that person's sessions and unused reset links, (4) emails a notice to the old and the new address. The person then signs in with the new email and their existing password, or uses "Forgot password". Administrators never see or set a password. Not allowed on an owner, on yourself, or (for admins) on another admin.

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

Effect, in one transaction: `lifecycleState` → `SUSPENDED`; every session (web **and** mobile) deleted; unused password-reset links and web-handoff tokens voided; push device registrations removed; after commit, cached sessions cleared. The old credentials stop working immediately. The staff record, roles and duties are kept.

### 3.7 Reactivate

**Preview** `POST /staff/:id/reactivate/preview` (`{}`). Blocker `NO_BASE_ROLE` if the person holds no main role (give them one first). **Confirm** `POST /staff/:id/reactivate` — body `{ previewToken, reason? }`.

Effect: `ACTIVE`, may sign in again. **Nothing else is restored**: sessions are not revived (they sign in again), and responsibilities released earlier stay released. Roles are exactly what the person held, re-validated; outdated privileges are not re-granted.

### 3.8 `POST /staff/:id/sessions/revoke` — sign out of all devices

Permission `user.update`. Body `{ reason }` (3–500). No preview: reversible by the person signing in. Does not suspend and does not touch push devices. Response `operation: "REVOKE_SESSIONS"`. Not on yourself, owners, or (admin→admin).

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
| **Owner** — edit email | yes | yes | no | no |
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

- No existing route, DTO or response field changed. A deployed web or mobile client keeps working without change.
- `GET /users` is unchanged (still excludes the caller, still unpaginated). `UserListItemDto` is unchanged.
- `DELETE /teacher-profiles/:id` still deactivates the user and is unchanged; prefer `suspend` for new UI. Its effect appears in the staff view as `SUSPENDED`.
- The new database columns are all nullable or defaulted; the previous application release runs against the new schema.
- Mobile staff companion: no change required; a suspended or signed-out person's mobile session is dead on the next request (`401 INVALID_SESSION` / `USER_INACTIVE`) which a client should treat as an ordinary expired session. (Not yet verified against `apps/mobile`; Codex or the mobile owner to confirm.)

## 7. What the frontend must handle

- `401` on **any** call = the caller's own session ended (e.g. another admin suspended them). Route to sign-in.
- `403` with a specific code on a button you showed: your capabilities are stale; refetch the detail.
- `409 STALE_PREVIEW`: re-preview and re-show the impact; never auto-confirm.
- Show `blockers` and `requiredDecisions` verbatim; do not paraphrase the safety text.
- Never display or log `previewToken`, `currentPassword`, or anything from `Idempotency-Key`.

## 8. Open questions for the owner (do not build UI that assumes an answer)

- **D1** Custom school roles and per-user permission overrides: not built. Recommendation in `staff-management-v2.md` §6.
- **D2** Whether `teacher_profiles` becomes everyone's staff profile (staff number, qualifications for non-teachers). Until answered, `professionalProfile` is `null` for non-teachers and cannot be created here.
- **D3** Ownership transfer. Until it exists, owners cannot be demoted, suspended or removed through any route.
