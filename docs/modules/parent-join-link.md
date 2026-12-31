# Module: Parent join link

Contract revision: **1** (2026-12-31).

## Purpose

The parent shape of the staff join link (`staff-join-link.md`): an
owner/admin creates **one link**, shares it with all parents (WhatsApp
group), each parent submits their own details and **types** their
child's name + class, the system matches the claim, and approval
creates/links the Guardian and issues the ordinary guardian
invitation. Built for Win-Right (722 students, holiday): parents
self-register instead of the school compiling 700+ contacts by hand.

## Decisions

- **Parents type, never pick.** No roster is ever shown, so no other
  child's name leaks and there is no wrong pick to make. The only
  school data on the public form is the school name and class names
  (dropdown, needed for accurate matching).
- **Matching tiers, deterministic, no AI.** STRONG = exactly one
  active student with that name (normalised: case, spacing, name
  order, diacritics; typed first+last omitting a middle name counts
  when unique) enrolled in the typed class this term, with no
  safeguard firing. CHECK = fuzzy/similar name, exact name in a
  different class, several students with the name, child already has
  a guardian linked, another parent claim pending for the child,
  supplied DOB differs from the record, or child not placed this
  term. NO_MATCH = nothing close.
- **Bulk approve is STRONG-only, structurally.** Flagged claims are
  excluded from `bulk-approve-strong` and decided one by one (admin
  sees typed claim vs candidate child(ren), can change the child, or
  reject). Bulk approval re-validates every claim against the live
  roster first; anything that changed is downgraded to CHECK and
  skipped. A second claim on the same child flags **both** claims, so
  an earlier STRONG claim never stays bulk-approvable once another
  parent claims the child.
- **Generic submit answer.** Identical for every tier; it never
  confirms a child exists, so the link cannot probe the roster.
  Duplicate pending claim (same email + typed child) is refused
  plainly; siblings in one submission are separate requests, approved
  separately.
- **Approval reuses existing paths.** Guardian create / sibling reuse
  by email and StudentGuardian linking follow parent-completion;
  a supplied DOB applies only when the record's is unknown; the
  invitation is the ordinary `GuardiansService.invite` (email + copy
  link). Already-invited / already-active / portal-disabled parents
  keep their approval; the response reports `invitationStatus`.
  Parent identity stays separate from any staff identity.
- **Unlink is the recovery.** `POST /parent-join/requests/:id/unlink`
  removes the guardian-child link an approval created/reused; portal
  access to that child ends immediately; audited.
- **Token carries its tenant.** `skp_<schoolId>_<256-bit>`, SHA-256
  hash only stored, one live link per school, 30-day default expiry
  (max 90), rotate revokes the old, revoke any time. Public routes
  throttled (get 30/min, submit 10/min); pending queue capped at
  2,000 (sized for a big school).
- **Email + phone both required.** Email is the portal identity;
  phone-only parents are added manually by the school.
- **Audit without PII.** `parent-join.link.create|revoke`,
  `parent-join.request.submit|approve|reject|unlink` — metadata
  carries ids, match tier and redacted email only. Health data is
  never in scope.

## Data model

Migration `20270412120000_parent_join_links` (additive):
`parent_join_links` and `parent_join_requests`, both FORCE RLS by
`school_id` (policy text in `packages/db/prisma/policies/parent-join.sql`).
Requests carry the typed claim (`child_name`, normalised
`child_name_key`, `class_arm_id`, optional DOB), `match_tier`,
`match_reasons`, `matched_student_id`, candidate snapshot (JSON),
review stamps, and the guardian / student-guardian ids approval
produced. Partial unique index: one PENDING claim per
(school, email, child_name_key).

A separate requests table rather than extending
`parent_completion_requests`: that table's `student_id` is NOT NULL,
and a NO_MATCH claim has no student yet.

## API contract (all under `/api/v1`)

Types in `packages/types/src/parent-join/`, exported from
`@school-kit/types`.

### Admin (staff Bearer; `guardian.invite` + owner/admin in service)

| Route | Returns |
|---|---|
| `POST /parent-join/links` `{ label?, ttlDays? 1..90 }` | `201 { link, joinUrl }` — URL shown once, revokes previous live link |
| `GET /parent-join/links` | `{ data: ParentJoinLinkDto[] }` |
| `POST /parent-join/links/:id/revoke` | `ParentJoinLinkDto` |
| `GET /parent-join/requests?status=&limit=` | `{ data: ParentJoinRequestDto[] }` (typed claim, tier, reasons, candidates) |
| `POST /parent-join/requests/bulk-approve-strong` | `{ approved, skipped[] }` — STRONG only, re-validated |
| `POST /parent-join/requests/:id/approve` `{ studentId? }` | `ApproveParentJoinRequestResponse` (guardian, invitation status, copy link when fresh) |
| `POST /parent-join/requests/:id/reject` | `ParentJoinRequestDto` |
| `POST /parent-join/requests/:id/unlink` | `ParentJoinRequestDto` (link removed, access ended) |

### Public (no session; token is the authorization; throttled)

| Route | Returns |
|---|---|
| `GET /parent-join/:token` | `PublicParentJoinDto`: school name, expiry, class names only |
| `POST /parent-join/:token/submit` | `201 { submitted, message }` — generic, tier never disclosed |

Submit body (`submitParentJoinSchema`, strict): parent first/last
name, relationship, email, phone, `children` (1–6 of typed child
name, classArmId from the dropdown, optional DOB), NDPR consent.

### Error codes

- `404 NOT_FOUND` — unknown/forged token, unknown request/student,
  another tenant's row (RLS).
- `410 JOIN_LINK_EXPIRED` — revoked or expired link.
- `409 JOIN_REQUEST_ALREADY_PENDING`, `409 JOIN_QUEUE_FULL`,
  `409 JOIN_REQUEST_ALREADY_REVIEWED`, `409 JOIN_LINK_NOT_LIVE`,
  `409 PARENT_JOIN_NOT_LINKED`.
- `400 VALIDATION_ERROR` / `PARENT_JOIN_CLASS_NOT_FOUND` /
  `PARENT_JOIN_DUPLICATE_CHILD` / `PARENT_JOIN_NO_STUDENT` (approving
  a no-match claim without choosing a child).

## Frontend

- Guardians page: `ParentJoinPanel` (create/copy/switch-off link,
  grouped Strong / Check carefully / No match queue, "Approve all
  strong matches", candidate picker per claim, recently-approved
  list with Remove access).
- Public form at `/parent-join/[token]`: parent details, typed child
  name + class dropdown, optional DOB, "Add another child" for
  siblings, NDPR consent, generic done message. Mobile-first, plain
  words, no overflow.

## Tests

- `parent-join-matching.spec.ts` (unit): strong exact/subset/order,
  check wrong-class/duplicate/fuzzy/guardian/pending/DOB, no-match.
- `parent-join.service.spec.ts` (real DB/RLS): siblings submit
  together and approve separately with guardian reuse + DOB +
  invitation; CHECK/NO_MATCH excluded from bulk; second claim flags
  both; unlink removes the link; rotation/revoke/forged token;
  cross-tenant invisibility.
