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
| Grade boundaries | Editable any time, in place | Unsafe: re-labels old results | Immutable boundary sets (`grade_boundary_sets`). A change creates the next set; a database trigger refuses in-place edits and deletes of a saved set's bands (SQLSTATE 23514; deleting a whole school is the only exception). Terms holding graded results are pinned to the set they were graded under unless the administrator chooses RECALCULATE |
| Report cards | Snapshot rollups | Right | Each card is stamped with the grading revision and boundary set it was built under (`grading_revision_id`, `boundary_set_id`), and the PDF's grade key is read from the stamped set. A later change never rewrites an issued card; rebuilding a DRAFT card restamps it |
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
| SIGNIFICANT | Existing records stay but an earlier term stays on its old scheme, or a grade-boundary change that pins graded terms to their old bands | Acknowledgement |
| DANGER_ZONE | Scores rewritten or archived, and every snapshot restore that changes data | Typed phrase, reason (3–500 chars), password re-entry, acknowledgement |

Phrases: `CHANGE GRADING SCHEME`, `RESET ASSESSMENT SCORES`, `RESTORE ACADEMIC SNAPSHOT`, `CHANGE GRADE BOUNDARIES` (recalculating stored grades).

A name-only change is not edited in place: it creates a new revision (same marks, same lineage), so history keeps the labels results were issued under.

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

**Rollback: one supported strategy.** The schema is never rolled back after release: old code
reading `grading_components` by scheme would see several revisions' columns and several
boundary sets' bands. Undoing a change is **a snapshot restore** (section 11), which plans every
binding, proves the compatibility rule inside its own transaction and refuses with a reason
when work done since would be overwritten. Anything a restore refuses is **fixed forward** with a
new reviewed change. Pointing the default back to an older revision, or clearing term pins, is
**not** a rollback and must not be done by hand: with scores under a newer revision it leaves
terms resolving to columns their scores do not belong to. There is no runbook step that does it.

## 6. API contracts (for the frontend)

All under the existing `/api/v1`, Bearer or session cookie as usual, owner/admin only.

| Method and path | Purpose |
|---|---|
| `GET /grading-scheme?termId=` | Scheme for a term (resolved), with `revision` |
| `GET /grading-scheme/revisions` | Version history |
| `GET /grading-scheme/presets` | Midterm 30 + Exam 70, CA1 20 + CA2 20 + Exam 60, CA 40 + Exam 60, and others |
| `POST /academic-changes/preview` | Body: `GradingChangeProposal` (`kind: GRADING_SCHEME_CHANGE`) or `GradeBoundaryChangeProposal` (`kind: GRADE_BOUNDARY_CHANGE`); the `kind` selects the handler. Returns `operationId, riskLevel, impact, confirmation, confirmationToken, expiresAt, executable` |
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
Zero-weight columns are accepted (a column that records marks but contributes nothing to the total); conversion handles a zero source or target weight without dividing by it. The legacy boundary endpoints (`PATCH /grade-boundaries/:id`, bulk replace) create a new boundary set and apply it directly only when no graded term is at stake; otherwise 409 `ACADEMIC_CHANGE_REQUIRES_REVIEW`.

Impact previews carry **counts only** (terms, students, scores, report cards, papers), never
names, admission numbers or contacts.

## 7. Audit

Each change writes `academic-change.grading-scheme.execute`, `academic-change.grade-boundaries.execute` (or `academic-change.snapshot.restore`,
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

## 9. Staged roadmap (status, stated plainly)

- **Built, tested:** revisioned grading, immutable boundary sets, report-card stamping, restore with a transactional compatibility proof, per-row content digests, the shared lock across every result writer, the handler registry, the durable async engine (leases, bounded retries, cancel, recovery sweep).
- **Built, tested (Stage 2):** reopen / unpublish with exact issued versions (section 12), revision-keyed PDFs (section 13), grading overrides at session, term + class level, term + subject and class level / subject scope with deterministic inheritance (section 14).
- **Built, tested (Stage 3):** `ENROLMENT_REASSIGN`, `STRUCTURE_ARCHIVE` (class arm, subject; archive and restore), `TERM_SET_CURRENT`, `STRUCTURE_REMOVE` (class arm, subject, class-subject link, term, session) (section 15).
- **Stage 3, not built:** promotion reversal; reviewed editing of class levels, class-subject links and teacher assignments (the existing direct endpoints still serve them); moving a student's marks between subjects.
- **Stage 4, measured, partly built (section 16):** the grading MIGRATE commit is set-based and measured at school scale. A real `stage()` (pre-computation off the exclusive lock) is NOT implemented for any kind; the engine supports it and no handler uses it.

## 10. Test evidence

Local run on a database built from scratch by the migrations (PostgreSQL 16; CI uses 18): see the
pull request for the current count. Specs: `academic-changes.service.spec.ts`,
`academic-changes.review.spec.ts` (regressions for the independent review: restore never leaves an
incompatible term, digests detect remove-and-add and summary-only changes, name-only changes are new
revisions, zero-weight columns, no snapshot deadline), `boundary-change.spec.ts` (immutable bands,
PRESERVE, RECALCULATE, restore, stale base, legacy endpoint), `academic-config-concurrency.spec.ts`
(a result write and a change wait for each other; a scan fails when a new writer of results does not
take the lock), `exam-paper-final-guard.spec.ts` (the FINAL-paper trigger exemption admits only a
`component_id` move to NULL or a same-school column).

Not yet run: Playwright e2e, the real-stack release qualification workflow, web/mobile builds
(CI on the pull request); populated-legacy-database and large-dataset migration tests.

## 11. Rollback and retention

- **Rollback is a forward fix, not a pointer switch.** Switching the school's default revision
  or clearing term pins is NOT a safe rollback once scores exist under a newer revision: those
  scores would belong to columns the term no longer resolves to. The supported undo is the
  snapshot restore, which plans every binding, keeps a term on the newer scheme where its scores
  need it, relinks exam papers by lineage, and proves the compatibility rule before commit (or
  rolls back entirely).
- **Snapshots have no deadline.** Nothing purges or refuses a restore by age. The optional
  `ACADEMIC_SNAPSHOT_RETENTION_DAYS` only stamps an informational date; an approved retention
  policy is an owner decision.
- Migrations are additive and backfilling; running them against production is a release
  decision. This change has not been deployed or run against any live school.

## 11b. Historical results

An issued result reads what it was issued with. A report card carries `grading_revision_id`,
`boundary_set_id` and `config_stamp_basis`. The detail view, the PDF render data (columns, maxima,
grade key) and the subject breakdown read the card's stamp; only a card still in DRAFT is restamped
when its term's scores are rewritten or a change is restored.

`config_stamp_basis` is `BUILT` (stamped when the card was built) or `BACKFILLED_AT_MIGRATION`:
cards that existed when versioning arrived were stamped with the configuration then on record,
the only one there is. Before versioning, labels and bands could be edited in place, so that stamp
is not proof of what the card was built under, and it is labelled so rather than presented as
verified history. No configuration is invented.

Audit of every reader of grading configuration (columns, weights, bands): the gradebook and score
entry (term's resolved revision, validated on write), the settings pages and AI settings tools
(school default), report-card detail, render and PDF (stamp), and summary materialisation (term's
set). The parent portal, student portal, result checker, released-results, parent summaries,
insights, notifications and exports read stored results (totals, letters, remarks, positions) from
assessments and report cards; none reads live columns or bands, and a stored result changes only
through a reviewed change that is blocked while the affected cards are approved or released.

## 11c. Boundary restore

A boundary restore does not blindly put back the previous default and pins. It plans: terms the
change pinned or recalculated go back to what they had; a term that follows the default and was
graded after the change is pinned to the new set (it keeps the bands it was graded under); a term
with no results follows the restored default. It refuses with a reason if the default changed
again, a term moved since, the recalculated grades changed, or cards in the recalculated terms were
approved or released. The plan is part of the preview fingerprint, so a term created, graded or
moved between preview and execute makes the preview stale. Inside the transaction it proves that no
touched term ends up with stored letters that disagree with its bands more than before, or rolls
back. Execution holds the exclusive configuration lock, so a result writer in flight answers
`CHANGE_IN_PROGRESS` instead of interleaving.

## 11d. Database integrity of saved sets

A saved set's bands are never edited or deleted by an ordinary session (trigger, SQLSTATE 23514).
The platform's school-deletion routine is the only exception: it sets `schools.deletion_started_at`
first, the same step-aside `exam_paper_frozen_guard` uses, then removes every row the school owns.
Tenant tables carry `school_id` but no foreign key to `schools`, so deleting a `schools` row by hand
leaves that school's rows behind as orphans; this is how earlier test runs left orphaned bands in
the local database. Specs now clean up with the platform routine, and
`boundary-integrity.spec.ts` verifies deletion, isolation and the guards on populated schools.

## 11e. Legacy migration rehearsal

`scripts/academic-legacy-migration-check.sh` builds a scratch database from every migration before
the academic-flexibility ones, populates a legacy-shaped school (one scheme, in-place-edited bands,
a released report card), applies the new migrations and asserts: one v1 revision, component ids
unchanged, bands joined to one set, scheme pointers set, the legacy card stamped
`BACKFILLED_AT_MIGRATION` and still RELEASED. It creates and drops only its own `legacy_check` database.

## 12. Known limitations

- Boundary-set overrides below term level (session, class, subject) are not built; only term pins exist for boundaries.
- Overrides apply only where no marks exist yet (blocked, with a remedy, otherwise).
- Legacy PATCH/POST/DELETE component endpoints cannot change one column alone (the total must
  stay 100); the editor should use the preview flow.

## 12. Stage 2 — reopening results and report card versions

**Built (this branch):** `RESULT_REOPEN`, a reviewed change over one class arm and term.
`target: "DRAFT"` reopens fully (review, approval and release start again; the arm can be
corrected, rebuilt and recalculated by the existing build); `target: "PRINCIPAL_APPROVED"`
withdraws a release only. A released class is DANGER_ZONE (typed phrase `REOPEN RESULTS`,
reason, password); anything earlier is SIGNIFICANT (acknowledgement). Blockers carry a
remedy: `NO_REPORT_CARDS`, `ALREADY_OPEN`, `NOT_RELEASED`, `ARM_RENDER_IN_FLIGHT`. The
preview is counts only. Stale previews are refused (`PREVIEW_STALE`).

**Versions.** Every reopen (this one and the owner's existing Reopen button) first writes one
immutable `report_card_revisions` row per card that had moved past DRAFT: status, whether it
was released (`was_issued`), the totals, positions, comments, attendance, cumulative rollup,
the grading stamp and, per subject, the grade. The card then moves to the next
`revision_number`. Rows are never edited or deleted (trigger
`report_card_revision_immutable_guard`, school deletion excepted). `GET
/academic-changes/report-cards/:reportCardId/versions` lists them: superseded versions and
the one current version.

The archived version holds the exact data issued: `report_cards.issued_subjects` is frozen at
release, and reopening archives that frozen copy (`subjectsBasis: ISSUED_AT_RELEASE`). A card
released before this existed has no frozen copy and is archived from live data
(`RECONSTRUCTED_AT_REOPEN`), and the version says so. The reason typed at confirmation is kept on
the version. Counts in the preview are for the chosen class arm only. The legacy Reopen button
now needs the same typed phrase, reason and password when a card is released.

**Atomic commit.** READY becomes COMMITTING in one conditional update (status, lease owner,
unexpired lease, no cancel requested). The confirmer's owner/admin standing is re-checked
inside the commit transaction. Proven by `academic-execution-races.spec.ts` (cancel vs commit,
expired lease, takeover, permission revoked after confirmation).

## 13. Historical PDFs

Every render writes `schools/<school>/report-cards/<term>/<student>/r<revision>.pdf` and records
`report_cards.pdf_revision`. A later revision never overwrites an earlier file. Regenerating
the same revision overwrites only its own file. `GET /report-cards/:id/versions/:revision/pdf`
(owner and admin) returns a short-lived URL for the PDF a superseded version had, or the
current one. If a version never had a PDF, or its file is not its own, the answer is 404; no
PDF is ever copied or invented for a revision that did not have one. Cards from before this
change keep their old, revision-less path and stay readable there. A failed render leaves the
earlier revisions' files untouched.

## 14. Grading overrides

An override says "for this scope use that scheme". Resolution is per cell (term, class level,
subject); most specific wins, no ties possible:

| Scope | Weight |
|---|---|
| subject | 8 |
| class level | 4 |
| term (term pin) | 2 |
| academic session | 1 |
| school default | 0 |

Allowed override scopes: session; session + class level; session + subject; term + class level;
term + subject; combinations of those; class level and/or subject alone (school-wide). A term
alone is the existing term pin. A session override applies to terms created later.
`GRADING_OVERRIDE_CHANGE` (`action: SET | REMOVE`, SIGNIFICANT) creates a new revision for the
scope, ends the active override row and writes the next version; history is the recovery path.
Marks already entered in the scope block the change (`SCORES_EXIST_IN_SCOPE`, remedy: move the
marks with Change grading scheme first). Every score write, exam link, sign-off, report card and
reconciliation check resolves by cell; each gradebook row is stamped with the revision it was
entered under (`assessments.grading_revision_id`) and report cards read per-subject columns
from that stamp. `GET /academic-changes/grading-overrides?history=1` lists them.

## 15. Stage 3 reviewed structure changes

| Kind | What it does | Risk | Blockers (each with a remedy) |
|---|---|---|---|
| `ENROLMENT_REASSIGN` | moves students between arms for one term; moves their gradebook rows and draft cards; clears stale positions | ROUTINE, SIGNIFICANT when scores exist | `STUDENT_NOT_IN_SOURCE`, `NOBODY_TO_MOVE`, `TARGET_ARCHIVED`, `RESULTS_NOT_OPEN` (reopen first) |
| `STRUCTURE_ARCHIVE` | archive or restore a class arm or subject; nothing is deleted | ROUTINE / SIGNIFICANT | `ALREADY_ARCHIVED`, `ALREADY_ACTIVE` |
| `TERM_SET_CURRENT` | makes any term (and its session) current, reopening a closed term | SIGNIFICANT | `ALREADY_CURRENT` |
| `STRUCTURE_REMOVE` | removes a class arm, subject, class-subject link, term or session only when nothing depends on it | DANGER_ZONE (`REMOVE FROM SCHOOL`, reason, password) | `HAS_DEPENDANTS` (lists counts; remedy archive or move), `TERM_IS_CURRENT`, `YEAR_IS_CURRENT` |

Dependants are discovered from the live catalog (every foreign key into the table) plus the
plain-text references, so a table added later is counted automatically, and are counted again
inside the commit under the exclusive lock: nothing cascades silently. Over-capacity and
level-change are warnings, never blocks. Marks are never deleted by any of these.

## 16. Scale qualification (grading MIGRATE)

Measured on this build's PostgreSQL **16** (PostgreSQL 18 could not be installed in this
environment: the network policy refuses the package host; PG18 qualification remains the CI
`release-qualification` job's). Opt-in bench: `SCALE_BENCH=1 SCALE_STUDENTS=… pnpm --filter
@school-kit/api exec vitest run src/modules/academic-changes/academic-scale.bench.spec.ts`.

| Gradebook cells (scores) | Before (execute) | After (execute) | Heap growth after |
|---|---|---|---|
| 6,000 (18,000) | 12.2 s | not re-measured | n/a |
| 18,000 (54,000) | 36.4 s, 1,060 MB | 12.9 s | 402 MB |
| 42,000 (126,000) | not run | 28.5 s | 861 MB |

The transaction and the school's exclusive lock last as long as the execute, so a score write
arriving during a commit waits that long (measured wait equals execute time, as designed: the
writer takes the shared lock). Scaling is linear. What it means: a 1,500-student school
migrates in about 13 s; very large ones should use the async mode so the request does not
hold open. Remaining cost is the position pass (`aggregateArmInTx`) and snapshot copying, both
inside the lock. Restart recovery and takeover are covered by `academic-execution.spec.ts` and
`academic-execution-races.spec.ts`; they were not re-measured at scale.

**Not done:** a real `stage()` that moves snapshot copying and the migration plan off the
exclusive lock; staged mass reset, restoration, recalculation and reorganisation handlers.

