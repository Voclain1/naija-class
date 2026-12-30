# Module: Parent completion

Contract revision: **1** (2026-12-27, backend). Frontend work builds against
this document; a breaking change needs a new revision here first.

## Purpose

A school onboarding from a paper class list often has only **name + class +
gender** per child — no date of birth, no guardian, no admission number.
This module lets that import succeed as-is, then lets parents complete the
record themselves, with every parent submission reviewed by an admin before
it touches the record.

## Decisions

- **Unknown DOB is a state, not a fake date.** `students.date_of_birth` is
  nullable; `date_of_birth_unknown` is true exactly when it is null (CHECK
  constraint). No sentinel date ever poisons age maths or report cards
  (unknown prints blank).
- **Admission numbers stay the school's policy.** A blank number is assigned
  automatically only when the school has automatic numbering on
  (admission-numbers.md); a school that types its numbers still gets the
  existing row error telling it to fill one in or turn automatic numbering
  on. This module does not silently renumber a typed-number school.
- **Parents propose, admins dispose.** Claim-link and portal submissions
  land in `parent_completion_requests` as PENDING. Approval (owner/admin
  only) applies them in one transaction; rejection applies nothing and does
  not consume the claim link, so the parent can correct and resubmit.
- **Class is admin-only.** Proposable fields are exactly: child's date of
  birth; guardian first/last name, relationship, phone, email (phone/email
  are the guardian's). The Zod schemas are `.strict()`, so a `classArmId`
  (or name/gender/admission number) in a parent payload is a 400.
- **Claim token carries its tenant.** Token =
  `skc_<schoolId>_<256-bit random>`; only the SHA-256 hash is stored. The
  school id is not a secret — it lets the public endpoints run under
  ordinary `withTenant`/RLS, so no new SECURITY DEFINER function exists.
  One live link per child (issuing revokes the previous), default 30 days,
  max 90. Approval consumes the link and revokes any other live link for
  the child.
- **Sibling reuse by email.** Approving a claim whose email matches an
  existing guardian at the school links that guardian instead of creating a
  duplicate. Without an email, each claim creates its guardian (admins can
  merge later); the queue shows current vs proposed so this is visible.
- **Relationship lives on the guardian** (existing model), so approving a
  relationship change affects that guardian's other children too. The queue
  DTO carries current values so the reviewer sees it.
- **Audit without PII.** `parent-completion.claim-link.create|revoke`,
  `parent-completion.request.submit|approve|reject` — metadata carries ids,
  source and field names only, never proposed values.

## Import changes

- `dateOfBirth` is no longer a required import field; a blank/unmapped DOB
  imports as unknown. `treatBlankAs: "error"` does not error on a blank DOB.
- New target field `fullName` (one name column) satisfies first+last name
  at mapping time. Split rule: first token = first name, last token = last
  name, tokens between = middle name; a single token is used for both names
  so the row still imports and an admin can correct it. Explicit
  first/last columns win over `fullName`. **Name order is assumed
  first-name-first** — a surname-first list should map separate columns or
  be reordered before import.
- New target field `dateOfBirthUnknown` (yes/no/true/false/unknown/known);
  marking unknown while also filling a date is a row error. The stored flag
  is derived from whether a date was supplied.
- A missing guardian never blocks import (unchanged) and is counted by the
  completeness endpoint instead.
- Single/bulk/intake create also accept a missing DOB now
  (`dateOfBirth` optional/nullable, flag derived). Possible-duplicate
  warnings skip unknown-DOB rows: name alone cannot establish "same child".

## Data model

Migration `20270407120000_parent_completion`:

- `students.date_of_birth` DROP NOT NULL +
  `date_of_birth_unknown BOOLEAN NOT NULL DEFAULT false` + CHECK
  `(date_of_birth IS NULL) = date_of_birth_unknown`.
- `student_claim_links` (FORCE RLS): student, token hash (unique),
  created_by, expires/revoked/consumed.
- `parent_completion_requests` (FORCE RLS): student, guardian (nullable
  until a claim approval creates/links one), claim link, source
  (`CLAIM_LINK|PORTAL`), status (`PENDING|APPROVED|REJECTED`), proposed_*
  columns, reviewed_by/at/note. Partial unique index: one PENDING claim
  request per student. CHECKs: a proposal proposes something; reviewed
  rows carry who/when.

## API contract (all under `/api/v1`)

Types live in `packages/types/src/parent-completion/` and are exported from
`@school-kit/types`. Errors use the standard `{ error: { code, message } }`.

### Admin (staff Bearer; owner/admin enforced in service)

| Route | Permission | Body / query | Returns |
|---|---|---|---|
| `POST /parent-completion/students/:studentId/claim-links` | `guardian.invite` | `{ expiresInDays?: 1..90 }` | `201 StudentClaimLinkDto` — includes `claimUrl` (`<portal>/claim/<token>`), shown **once** |
| `GET /parent-completion/students/:studentId/claim-links` | `student.read` | — | `{ data: StudentClaimLinkStatusDto[] }` (no token) |
| `POST /parent-completion/claim-links/:id/revoke` | `guardian.invite` | — | `StudentClaimLinkStatusDto` |
| `GET /parent-completion/requests` | `student.read` | `?status=PENDING\|APPROVED\|REJECTED` (default PENDING), `?classArmId=`, `?cursor=`, `?limit=1..200` (default 100) | `ParentCompletionRequestListResponse` (`meta.pendingCount` always the live queue size) |
| `POST /parent-completion/requests/:id/approve` | `guardian.update` | `{ note? }` | `ParentCompletionRequestDto` (APPROVED) |
| `POST /parent-completion/requests/:id/reject` | `guardian.update` | `{ note? }` | `ParentCompletionRequestDto` (REJECTED) |
| `GET /parent-completion/completeness` | `student.read` | `?termId=` (default current term) | `ParentCompletionCompletenessResponse` |

`ParentCompletionRequestDto` carries `proposed` and `current` side by side,
plus student name/admission number and current-term class, so the queue UI
needs no second call. Dates are `YYYY-MM-DD` strings in proposed/current.

Completeness: one row per active class arm (plus a
`classArmId: null` "Not placed in a class" bucket when non-empty), counting
ACTIVE students enrolled in the term: `totalStudents`,
`missingDateOfBirth`, `missingGuardian`, `missingGuardianEmail` (guardian
linked but none has an email), `pendingRequests`, `completeStudents`
(DOB known + guardian linked), `percentComplete` (0–100, one decimal).
`totals` aggregates all buckets. With no current term, `termId` is null and
every active student counts as not placed.

### Public claim (no session; token is the authorization; throttled)

| Route | Returns |
|---|---|
| `GET /portal/claim/:token` | `PublicClaimDto`: school name, child first/last name, class arm name, `needsDateOfBirth`, expiry. Nothing else — no admission number, no guardian details. |
| `POST /portal/claim/:token/submit` | `201 ParentCompletionRequestDto` (PENDING) |

Submit body (`submitClaimSchema`): `guardianFirstName`, `guardianLastName`,
`relationship` (FATHER/MOTHER/GUARDIAN/UNCLE/AUNT/GRANDPARENT/SIBLING/OTHER)
and `guardianPhone` required; `dateOfBirth` (`YYYY-MM-DD`, not future) and
`guardianEmail` optional.

### Portal (guardian session; linked child only)

| Route | Body | Returns |
|---|---|---|
| `POST /portal/students/:id/completion-requests` | `submitPortalCompletionSchema`: any subset of the six proposable fields, at least one | `201 ParentCompletionRequestDto` (PENDING) |
| `GET /portal/students/:id/completion-requests` | — | `{ data: ParentCompletionRequestDto[] }` (this guardian's, newest first) |

### Error codes

- `404 NOT_FOUND` — unknown/revoked claim token, forged school prefix,
  unknown student/request/term, or another tenant's row (RLS).
- `410 CLAIM_LINK_EXPIRED`, `410 CLAIM_LINK_ALREADY_USED`.
- `409 COMPLETION_REQUEST_PENDING` — a proposal for this child (claim) or
  from this guardian (portal) is already awaiting review.
- `409 COMPLETION_REQUEST_ALREADY_REVIEWED` — double approve/reject race.
- `409 GUARDIAN_EMAIL_TAKEN` — approval would give a guardian an email
  another guardian at the school already uses; request stays PENDING.
- `400 VALIDATION_ERROR` — schema failures, including any non-proposable
  field (class, name, gender) in a parent payload.

## Frontend handoff notes

- `StudentDto.dateOfBirth` and `PortalStudentDto.dateOfBirth` are now
  `string | Date | null` with `dateOfBirthUnknown: boolean`. Render unknown
  as "Not set" (never a date). Report-card DTOs likewise nullable.
- Import mapping UI: offer `fullName` as a target, do not require
  `dateOfBirth`, and let `fullName` satisfy first+last name. The API
  already accepts that mapping.
- Claim page lives at portal `/claim/:token`; after submit, tell the parent
  the school will review — details do not change until approval.
- Admin queue + completeness + claim-link issue/revoke are admin screens;
  the claim URL is returned once and cannot be re-displayed (issue a new
  link instead, which revokes the old).
- Onboarding guide / what-changed copy should land with the frontend, when
  the screens exist to describe.

## Tests

`apps/api/src/modules/parent-completion/parent-completion.service.spec.ts`
(real DB/RLS): fullName+DOB-unknown parsing and mapping; name+class+gender
import with auto admission; claim → pending → approve (guardian created and
linked, DOB set, link consumed, audit PII-free); completeness before/after;
portal propose → reject → resubmit → approve; class field refused by
schema; cross-tenant invisibility and forged-token 404.

## Identity contexts: teacher + parent, one person (2026-12-27)

A person may be staff at a school and a parent at the same (or another)
school. The identities never merge and never bleed:

- **Staff context** is a `User` membership row for ONE school, with its
  own roles and session. The same email may hold one membership per
  school (`users` email/phone uniqueness is per-school since migration
  `20270407130000_user_membership_per_school`).
- **Parent context** is a separate `Guardian` row + guardian session.
  Portal access reaches only children linked via `StudentGuardian`
  (`withGuardian`), regardless of any staff role the person holds.
- Staff endpoints stay role-bound: a teacher who is also a parent cannot
  read/approve the completion queue or completeness (owner/admin only),
  and being a parent grants no staff permission.
- Approving a claim creates/links a `Guardian` only; accepting a staff
  invitation creates/attaches a `User` membership only. Neither creates
  or modifies the other identity.

### Explicit switcher + banner contract (frontend)

- `GET /auth/me` returns `context: { kind: "STAFF", schoolId, schoolName }`
  and `memberships: [{ schoolId, schoolName, schoolCode, isCurrent }]`.
  Render a staff banner naming the active school. Switching is the
  **Branches** switcher (sidebar + mobile drawer): branches/annexes are
  separate schools under one administrator, never sections of one
  tenant. `POST /auth/switch-school { schoolCode, password }` (signed
  in) re-proves the target school's own password — sharing an email
  across memberships never grants entry, since a school can be signed
  up with someone else's unverified email — then its 2FA when enabled,
  mints that school's session, revokes the previous school's session,
  and audits `auth.school_switched` in the target school. A wrong
  password or unfinished 2FA leaves the person in the current school.
  Owners with one school see "Add another school" (same email) there
  (`POST /auth/add-school`, owner-only, current password re-proved;
  public signup still refuses an existing email). **Entitlement
  (2026-12-30): branches are free for pioneer schools for now and a
  paying-school feature after the pioneer period** — a paid plan
  (`plan != FREE`) is entitled automatically, a free-plan pioneer
  school only while the operator's `branches` feature switch is on
  for it (the HR pioneer-grant shape). `GET /auth/me` returns
  `branches: { entitled, plan, source }`; the switcher box is hidden
  when not entitled and the API refuses add/switch with
  `BRANCHES_NOT_ENTITLED` (switching needs either side entitled, so a
  new free branch can always switch back). Each school can always be
  signed into directly — the gate is the one-administrator flow, not
  access to the school itself.
- Login (`POST /auth/login`, also staff-mobile) with an email whose
  password matches several memberships returns **no session**:
  `{ requiresTwoFactor: false, requiresSchoolSelection: true, memberships }`.
  The client shows the school picker and resubmits with `schoolCode`.
  A `schoolCode` sign-in only ever considers that school's membership.
- Parent surfaces carry `context: "PARENT"` (`PublicClaimDto`,
  `ParentCompletionRequestDto`): render a parent banner naming the
  school/child. Staff invitation surfaces carry `context: "STAFF"`.
- Audit metadata records `context` (`STAFF`/`PARENT`) on invitation
  accept, login, password-reset request, and every parent-completion
  action, so the trail shows which hat the person was wearing.

### Invitation accept with an existing account

`GET /invitations/:token` returns `existingAccount: boolean`. When true,
the accept form must ask for the person's **existing** SchoolKit
password (label it so) and say a separate membership for this school
will be attached. Accept verifies that password before claiming the
invitation:

- Wrong password → `401 EXISTING_ACCOUNT_PASSWORD_MISMATCH`, clear
  message, invitation **not** consumed.
- Correct, membership already at this school → invited role(s) attach to
  it (name corrected to the confirmed values), no duplicate user.
- Correct, account at another school → a new membership row for this
  school carrying the same password hash; platform-admin flag is never
  copied; response `attachedExistingAccount: true`, session is for the
  invited school only. Next password login asks which school.
- Unverified same-school collision / race → `409 EMAIL_TAKEN`, never a
  unique-violation 500.

Forgot-password without a school code sends one reset link per active
membership, each naming its school; resetting one never touches another.
