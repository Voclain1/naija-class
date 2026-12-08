# Academic & Results Flexibility 2.0 — backend architecture

Status: Stage 1 built (2027-02-08 migrations). Stages 2–4 are specified below and **not** built.
Backend only; the editor UI is the frontend team's, against the contracts in §6.

Principle: absolute operational flexibility, strong data integrity, no silent data loss,
no unauthorised changes.

## 1. Why this exists

Owo-Oluwa Academy uses Midterm Test 30 + Exam 70. Saving it failed. Two causes, both fixed:

1. `assertSchemeNotFrozen()` froze the school-wide scheme for ever once any score existed
   (in any term, of any year). The only way out was a developer.
2. The bulk replace deleted and recreated components. Any school with a FINAL exam paper
   would also fail: the `exam_papers` frozen-guard trigger refuses the `SET NULL` the delete
   cascades into. (A probable second cause for the customer.)

The replacement is a reviewed change, not a lock.

## 2. Audit matrix of restrictions

| Area | Restriction (before) | Verdict | Now |
|---|---|---|---|
| Grading components | Frozen school-wide once any score exists | Wrong: blocks legitimate change | Revisioned change with impact preview; scores can be preserved, migrated or archived |
| Grading components | Weights must total 100 | Right: data integrity | Kept (`findWeightSumError`), enforced in Zod and in the service |
| Grading components | Delete/recreate on bulk replace | Unsafe: loses ids, breaks FKs | Each change is a new immutable revision; unchanged columns keep their id |
| Component weight vs scores | Nothing stopped an in-place weight edit | Unsafe | DB trigger `grading_component_weight_guard` refuses it (SQLSTATE 23514) |
| Exam papers | FINAL papers frozen, FK `SET NULL` | Right to freeze content; wrong to block relinking | Trigger exempts an UPDATE that changes only `component_id`/`updated_at`; relink is part of the change |
| Grade boundaries | Editable any time | Left as is | Unchanged (Stage 2: boundary versioning) |
| Report cards | Snapshot rollups | Right | Unchanged. Published results keep what was issued |
| Terms / sessions / classes / subjects | Own rules | Not audited here | Stage 2+ (see §9) |

## 3. Architecture decisions

- **D1 Revisions.** `grading_scheme_revisions` are immutable. A change creates revision N+1 and
  moves the school's `current_revision_id`. Components belong to a revision
  (`revision_id`), carry `source_component_id` (lineage) and a backend-generated stable `key`.
  Administrators never type or see keys.
- **D2 Scope and inheritance (deterministic).** Term pin (`terms.grading_revision_id`) wins;
  otherwise the school default. Resolution lives in `grading-resolution.ts`. Class-level and
  subject-level overrides are Stage 2.
- **D3 Existing records, three strategies.** `PRESERVE` (terms with scores are pinned to their old
  revision, nothing rewritten), `MIGRATE` (explicit mappings, integer proportional scaling,
  chosen rounding, preview, no silent merge or discard), `ARCHIVE_AND_RESET` (scores copied to a
  snapshot, then removed; recoverable).
- **D4 One confirmation framework.** preview → confirm → execute, shared with snapshot restore.
- **D5 Atomic.** Execution is one transaction under an exclusive advisory lock. Score writes take
  the same lock in shared mode. Failure rolls back everything and records a FAILED operation.
- **D6 Permissions.** Reuses `grading-scheme.update`/`.read` plus the existing owner/admin role
  check, so the RBAC conformance specs did not need new keys.
- **D7 Snapshots.** Generic tenant-scoped JSONB rows (`academic_snapshots`,
  `academic_snapshot_rows`) so later stages reuse them.

## 4. Risk levels and confirmation (server-enforced)

| Level | When | Requirements |
|---|---|---|
| ROUTINE | No scores or results are touched and nothing needs pinning | None. Direct apply or preview+execute |
| SIGNIFICANT | Existing records stay but an earlier term stays on its old scheme, or a label-only change over existing scores | Acknowledgement |
| DANGER_ZONE | Scores rewritten or archived, and every snapshot restore that changes data | Typed phrase, reason (3–500 chars), password re-entry, acknowledgement |

Phrases: `CHANGE GRADING SCHEME`, `RESET ASSESSMENT SCORES`, `RESTORE ACADEMIC SNAPSHOT`.

The requirements are stored with the preview and enforced from the stored copy at execute time;
the client's copy is never consulted.

Token: 32 random bytes, returned once. Only an HMAC-style sha256 bound to
`operationId, schoolId, actorId, kind, proposalHash, baseRevisionId, fingerprint, token` is
stored. Lifetime 15 minutes. Single use, claimed by a conditional `UPDATE … WHERE status =
'PREVIEWED'`. A new preview by the same person expires their older one. Another user's
operation id answers 404. Nothing logs the token or the password.

Staleness: execute recomputes the impact fingerprint inside the locked transaction. A
difference answers `PREVIEW_STALE` and applies nothing.

Idempotency: the same `idempotencyKey` on a COMPLETED operation returns that outcome and writes
nothing twice.

## 5. Schema and migrations

`20270208120000_academic_flexibility_stage1` (additive):

- New `grading_scheme_revisions`; `grading_schemes.current_revision_id`;
  `grading_components.revision_id`, `source_component_id`; unique `(school_id, revision_id, key)`;
  `terms.grading_revision_id`; new `academic_change_operations`, `academic_snapshots`,
  `academic_snapshot_rows`. FORCE RLS `tenant_isolation` on every new table
  (`prisma/policies/academic-flexibility.sql`).
- **Backfill** creates one version-1 revision per existing scheme and attaches every existing
  component to it **keeping its id**, so scores, exam-paper links and report-card references stay
  valid. Columns become NOT NULL only after the backfill. Verified on rows created in the old
  shape.
- Trigger `grading_component_weight_guard`.

`20270208130000_exam_paper_column_relink`: redefines `exam_paper_frozen_guard` with the narrow
exemption above.

No existing column is dropped, no row is rewritten, nothing is destructive.

**Rollback / forward-fix.** Do not roll the schema back once any revision beyond v1 exists: the
old code reads `grading_components` by scheme and would see several revisions' columns. Forward-fix
instead. To switch the feature off without a schema change, set the school's `current_revision_id`
back to the v1 revision and clear `terms.grading_revision_id` for that school in one transaction
(a runbook step for the platform operator, never automatic). A snapshot restore undoes a score
change; it does not undo a revision move.

## 6. API contracts (for the frontend)

All under the existing `/api/v1`, Bearer or session cookie as usual, owner/admin only.

| Method and path | Purpose |
|---|---|
| `GET /grading-scheme?termId=` | Scheme for a term (resolved), with `revision` |
| `GET /grading-scheme/revisions` | Version history |
| `GET /grading-scheme/presets` | Midterm 30 + Exam 70, CA1 20 + CA2 20 + Exam 60, CA 40 + Exam 60, and others |
| `POST /academic-changes/preview` | Body: `GradingChangeProposal`. Returns `operationId, riskLevel, impact, confirmation, confirmationToken, expiresAt, executable` |
| `POST /academic-changes/:id/execute` | Body: `{ confirmationToken, idempotencyKey, typedPhrase?, acknowledgedConsequences?, reason?, currentPassword? }` |
| `GET /academic-changes`, `GET /academic-changes/:id` | History, status, progress, outcome |
| `GET /academic-changes/snapshots`, `GET …/snapshots/:id` | Recoverable snapshots |
| `POST /academic-changes/snapshots/:id/restore-preview` | Returns conflicts, `willRestore`, `willSkip`, token; execute through the same `/execute` |

Example, Midterm 30 + Exam 70 with nothing to migrate:

```json
POST /academic-changes/preview
{ "kind": "GRADING_SCHEME_CHANGE",
  "baseRevisionId": "…current revision id from GET /grading-scheme…",
  "components": [ { "label": "Midterm Test", "weight": 30 }, { "label": "Examination", "weight": 70 } ],
  "target": { "type": "SCHOOL_DEFAULT" } }
→ { "operationId": "…", "riskLevel": "ROUTINE", "executable": true, "confirmationToken": "…", … }
POST /academic-changes/{operationId}/execute  { "confirmationToken": "…", "idempotencyKey": "k-0001-abcd" }
```

Error codes the UI should handle: `ACADEMIC_CHANGE_REQUIRES_REVIEW` (409, from the legacy component
endpoints), `PREVIEW_EXPIRED`, `PREVIEW_ALREADY_USED`, `PREVIEW_STALE`, `CONFIRMATION_TOKEN_INVALID`
(403), `CONFIRMATION_PHRASE_MISMATCH`, `ACKNOWLEDGEMENT_REQUIRED`, `REASON_REQUIRED`,
`CHANGE_IN_PROGRESS`, `CHANGE_BLOCKED` (with `blockers`), `RESTORE_CONFLICT` (with `conflicts`),
`EXECUTION_FAILED` (rolled back).

Legacy endpoints (`PUT/POST/PATCH/DELETE /grading-scheme/components…`) still work: they apply
directly only when the change is ROUTINE, and otherwise answer 409
`ACADEMIC_CHANGE_REQUIRES_REVIEW` with the impact so the client moves to the reviewed flow.
A weight-0 column is no longer accepted (each column carries at least 1 mark); the old
audit-coverage trick of adding one is gone.

Impact previews carry **counts only** (terms, students, scores, report cards, papers), never
names, admission numbers or contacts.

## 7. Audit

Each change writes `academic-change.grading-scheme.execute` (or `academic-change.snapshot.restore`,
`academic-change.failed`) with: operation id, actor role, risk, confirmation method, reason,
previous and new configuration (revision ids, versions, summaries), strategy, target, impact
counts, snapshot id, outcome. The `academic_change_operations` row keeps the full proposal and
result. Per-component audit actions (`grading-component.update/create/delete`) are retired for
these paths; `audit-coverage.spec.ts` asserts the new action.

## 8. Security and tenant isolation

- Every new table has FORCE RLS keyed on `app.current_school_id`; all access is through
  `withTenant`. A cross-school operation id, snapshot id or token reads as not found (tested).
- No SECURITY DEFINER function added; count stays 23.
- Only owner/admin can preview or execute; the user is re-fetched and `is_active` checked.
- Password re-check for DANGER_ZONE uses the existing argon2 verification; the password is never
  stored or logged. The token is never stored in clear or logged.
- The weight guard is a database constraint, so no code path (or future bug) can change a
  weight under existing scores.
- Concurrency: score writes (shared) and changes (exclusive) are serialised by an advisory lock;
  a second change answers `CHANGE_IN_PROGRESS`.

## 9. Staged roadmap (not built)

- **Stage 2:** class-level and subject-level scheme overrides; grade-boundary versioning;
  stamping each report card with its scheme revision; reopen / unpublish / republish results.
- **Stage 3:** promotion reversal; term/session/class/subject flexibility using the same
  preview/confirm/snapshot framework.
- **Stage 4:** asynchronous execution with progress for very large schools (the operation row
  already has `progress`).

## 10. Test evidence

`apps/api`: 3,819 tests pass on a database built from scratch by the migrations (PostgreSQL
16 locally; CI uses 18). New: `academic-changes.service.spec.ts` (routine apply, preserve,
migrate with maths, archive+restore, replay, wrong token, expiry, stale preview, stale base
revision, idempotency, cross-tenant, no-role user, no secrets in audit),
`grading-change.rules.spec.ts`, updated `grading.service.spec.ts`. `tsc` and eslint are clean for
all workspaces.

Not yet run here: Playwright e2e, the real-stack release qualification workflow, a web/mobile
build. They run in CI on the draft PR.

## 11. Limitations and owner decisions

- Snapshots get an `expires_at` (180 days) but **no purge job exists**, so nothing is deleted.
  Owner to decide retention before one is built.
- Class/subject overrides, boundary versioning and report-card revision stamping are Stage 2.
- Legacy PATCH/POST/DELETE component endpoints cannot change one column alone (the total must stay
  100); the editor should use the preview flow.
- Running the migration against production is a release decision (additive, backfilling);
  this change has not been deployed or run against any live school.
