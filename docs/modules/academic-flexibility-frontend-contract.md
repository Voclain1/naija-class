# Academic & Results Flexibility 2.0: frontend contract (web and mobile)

For the team building screens. Everything here is built and tested on the API unless marked
**NOT BUILT**. The server enforces every rule below; the UI shows what it is told and never
decides a risk level, a phrase or a blocker. Shared types: `@school-kit/types`
(`packages/types/src/academic-change/*`, `grading/*`, `report-cards/*`). Detail and evidence:
`docs/modules/academic-flexibility.md`.

Audience: owner and admin only (every academic-change route). Mobile does not need to build
these screens now; web first. Mobile may only need the read-only version list and PDF link.

## 1. The one flow every change uses

```
POST /api/v1/academic-changes/preview        body: a proposal (section 3); returns Preview
POST /api/v1/academic-changes/:id/execute    body: Execute; returns Operation
GET  /api/v1/academic-changes/:id            poll status and progress
POST /api/v1/academic-changes/:id/cancel     only before COMMITTING
GET  /api/v1/academic-changes                history (query: status, kind, limit up to 100)
```

**Preview** = `{ operationId, kind, riskLevel, executable, impact, confirmation, confirmationToken, expiresAt }`.
Show `impact.counts`, `warnings`, `consequences`; if `impact.blockers` is non-empty, show each
`message` and `remedy` and disable Confirm (`executable` is false). Never persist or log
`confirmationToken`: it is single use and lives in memory only.

**Confirmation** (`preview.confirmation`): render exactly what it asks for.
`typedPhrase` (text the person types, case-sensitive), `acknowledgementRequired` (checkbox,
sent as `acknowledgedConsequences: true`), `reasonRequired` (3-500 characters),
`reauthenticationRequired` (password field, sent as `currentPassword`; never stored).

**Execute** = `{ confirmationToken, idempotencyKey, typedPhrase?, acknowledgedConsequences?, reason?, currentPassword?, mode?: "SYNC"|"ASYNC" }`.
Generate `idempotencyKey` once per attempt (a retry with the same key returns the same
operation instead of running twice).

Risk levels: ROUTINE (no ceremony), SIGNIFICANT (acknowledge), DANGER_ZONE (phrase, reason,
password). Phrases: `CHANGE GRADING SCHEME`, `RESET ASSESSMENT SCORES`, `RESTORE ACADEMIC SNAPSHOT`,
`CHANGE GRADE BOUNDARIES`, `REOPEN RESULTS`, `REMOVE FROM SCHOOL`.

## 2. States and async

`PREVIEWED` -> (SYNC) `EXECUTING` -> `COMPLETED` | `FAILED`; (ASYNC) `QUEUED` -> `STAGING` ->
`READY` -> `COMMITTING` -> `COMPLETED` | `FAILED`; `CANCELLED` (only before COMMITTING),
`EXPIRED` (preview not used in time), `RESTORED` (its snapshot was restored). Operation fields
to show: `status`, `progress {phase,done,total}`, `attempts/maxAttempts`, `nextAttemptAt`,
`failure {code,retryable}`, `result`, `snapshotId`. Poll `GET /academic-changes/:id` every 2 s
while status is in {QUEUED, STAGING, READY, COMMITTING, EXECUTING}; stop on a terminal state.
Only one change runs per school at a time (409 `CHANGE_IN_PROGRESS`): show a "another change is
running" state with a link to it. A sync change can take about 13 s at 1,500 students; show a
spinner and do not allow a second click. Offer ASYNC for very large schools.

## 3. Proposals (`kind`) and their screens

| kind | Screen | Key fields | Risk | Blocker codes |
|---|---|---|---|---|
| `GRADING_SCHEME_CHANGE` | Grading settings (editor + "Apply to") | `baseRevisionId`, `components[{label,weight}]` (sum 100; zero weight allowed), `target {SCHOOL_DEFAULT | TERMS [termIds]}`, `existingScores {strategy PRESERVE|MIGRATE|ARCHIVE_AND_RESET, applyToTermIds, mappings, rounding, incompleteMerge}` | ROUTINE / SIGNIFICANT / DANGER_ZONE | see preview |
| `GRADE_BOUNDARY_CHANGE` | Grade boundaries | boundary rows, target terms | as above | see preview |
| `GRADING_OVERRIDE_CHANGE` | "Different scheme for..." (session / class level / subject) | `action SET|REMOVE`, `scope {academicYearId? | termId?, classLevelId?, subjectId?}`, `components` (SET) | SIGNIFICANT | `SCORES_EXIST_IN_SCOPE`, `EXAM_PAPERS_LINKED`, `SCOPE_INVALID`, `OVERRIDE_NOT_FOUND`, `SCHEME_NO_CHANGE` |
| `RESULT_REOPEN` | Results > Reopen / Withdraw release | `termId`, `classArmId`, `target DRAFT|PRINCIPAL_APPROVED`, `note?` | DANGER_ZONE if released, else SIGNIFICANT | `NO_REPORT_CARDS`, `ALREADY_OPEN`, `NOT_RELEASED`, `ARM_RENDER_IN_FLIGHT` |
| `ENROLMENT_REASSIGN` | Class > Move students | `termId`, `fromClassArmId`, `toClassArmId`, `studentIds?` (all if omitted) | ROUTINE / SIGNIFICANT | `STUDENT_NOT_IN_SOURCE`, `NOBODY_TO_MOVE`, `TARGET_ARCHIVED`, `RESULTS_NOT_OPEN` |
| `STRUCTURE_ARCHIVE` | Class / Subject > Archive, Restore | `target CLASS_ARM|SUBJECT`, `targetId`, `action ARCHIVE|RESTORE` | ROUTINE / SIGNIFICANT | `ALREADY_ARCHIVED`, `ALREADY_ACTIVE` |
| `TERM_SET_CURRENT` | Sessions > Make this term current | `termId` | SIGNIFICANT | `ALREADY_CURRENT` |
| `STRUCTURE_REMOVE` | Class / Subject / Term / Session > Remove | `target CLASS_ARM|SUBJECT|CLASS_SUBJECT|TERM|ACADEMIC_YEAR`, `targetId` | DANGER_ZONE | `HAS_DEPENDANTS`, `TERM_IS_CURRENT`, `YEAR_IS_CURRENT` |
| `SNAPSHOT_RESTORE` | Recovery > Restore | via `POST /academic-changes/snapshots/:id/restore-preview` | DANGER_ZONE | `RESTORE_CONFLICT` (with `conflicts`) |

Blockers always carry `remedy`: show it as the next action ("Archive it instead", "Reopen
results first"), ideally as a button that starts the remedy change.

Proposal examples:

```json
{ "kind": "GRADING_OVERRIDE_CHANGE", "action": "SET",
  "scope": { "classLevelId": "…", "subjectId": "…" },
  "components": [ { "label": "Midterm Test", "weight": 30 }, { "label": "Examination", "weight": 70 } ] }

{ "kind": "ENROLMENT_REASSIGN", "termId": "…", "fromClassArmId": "…", "toClassArmId": "…", "studentIds": ["…"] }

{ "kind": "STRUCTURE_REMOVE", "target": "CLASS_ARM", "targetId": "…" }
```

## 4. Reads

| Path | Use |
|---|---|
| `GET /grading-scheme?termId=&classLevelId=&subjectId=` | The scheme that applies to that cell. `resolvedFrom` is `SCHOOL_DEFAULT | TERM_PIN | OVERRIDE`, with `overrideId`, `resolvedForClassLevelId`, `resolvedForSubjectId`. Use it in score entry, so the columns shown match the subject and class being scored. |
| `GET /grading-scheme/revisions`, `GET /grading-scheme/presets` | Version history; presets (Midterm 30 + Exam 70, CA1 20 + CA2 20 + Exam 60, CA 40 + Exam 60, ...). |
| `GET /academic-changes/grading-overrides?history=1` | Active overrides (and ended ones with `history=1`), with version, scope, reason. Show inheritance: subject > class level > term > session > school default. |
| `GET /academic-changes/snapshots`, `GET /academic-changes/snapshots/:id` | Recoverable snapshots. Never expire automatically; show `expiresAt` only if set. |
| `GET /academic-changes/report-cards/:reportCardId/versions` | Report card versions: `currentRevision`, `versions[{revisionNumber,state CURRENT|SUPERSEDED,status,issued,archivedAt,reason,operationId}]`. |
| `GET /report-cards/:id/versions/:revision/pdf` | Owner/admin. `{ url }` for that revision's PDF. 404 means that version never had one: say "no PDF was produced for this version", do not retry. |
| `GET /report-cards/:id/pdf` | The current PDF (unchanged). |

Score entry and gradebook rows now carry `gradingRevisionId` per subject; report-card subject
rows (`ReportCardSubjectRowDto.gradingRevisionId`) may differ from one another. Render each
subject's own columns; do not assume one column set per card.

## 5. Compatibility changes the UI must handle

- Legacy `PUT/POST/PATCH/DELETE /grading-scheme/components...` and the boundary endpoints answer
  409 `ACADEMIC_CHANGE_REQUIRES_REVIEW` with the impact when the change is not ROUTINE: move to
  the reviewed flow.
- Legacy `POST /report-cards/arm/reopen` now requires, when any card is released:
  `typedPhrase: "REOPEN RESULTS"` and `reason` (>= 3 characters), and `currentPassword`.
  Missing -> 409 `DANGER_ZONE_CONFIRMATION_REQUIRED` / 403 `REAUTHENTICATION_REQUIRED`. Prefer
  the reviewed `RESULT_REOPEN`.
- Score writes into a column that does not belong to the cell's scheme are refused. The error
  names the column; reload `GET /grading-scheme` for the cell.
- PDF files are now per revision. A report card's `pdfRevision` equals the revision the file was
  produced for; during a re-release it can lag (`pdfStatus` PENDING/GENERATING).

## 6. Error codes to handle

`ACADEMIC_CHANGE_REQUIRES_REVIEW`, `PREVIEW_EXPIRED`, `PREVIEW_ALREADY_USED`, `PREVIEW_STALE`
(preview again), `PREVIEW_BLOCKED`, `CONFIRMATION_TOKEN_INVALID`, `CONFIRMATION_PHRASE_MISMATCH`,
`ACKNOWLEDGEMENT_REQUIRED`, `REASON_REQUIRED`, `REAUTHENTICATION_REQUIRED`, `CHANGE_IN_PROGRESS`,
`CHANGE_BLOCKED`, `RESTORE_CONFLICT`, `EXECUTION_FAILED` (rolled back; nothing changed),
`DANGER_ZONE_CONFIRMATION_REQUIRED`, plus the blocker codes in section 3.

## 7. Screen inventory

Web (staff app): Grading settings editor with presets and "Apply to" (school default, chosen
terms, class level, subject); Overrides list with inheritance explanation and history; Preview /
Confirm dialog (shared by every kind: counts, warnings, consequences, blockers with remedies,
phrase, reason, password); Operation status page (progress, retry state, cancel, failure
code); History list (limit up to 100, filters status and kind); Snapshot list and Restore preview with conflicts; Results > Reopen /
Withdraw release (per class arm); Report card Versions drawer (current and superseded, issued
badge, PDF per revision); Class > Move students (multi-select, capacity and level warnings);
Class / Subject Archive and Restore; Sessions > Make this term current; Remove with dependants
list and "archive instead".

Mobile: none required now. Optional later: read-only version list and PDF link for owner/admin.

## 8. Not built (do not design screens that assume these)

Promotion reversal; boundary overrides below term level; reviewed editing of class levels,
class-subject links and teacher assignments (existing direct screens remain); changing an
override where marks already exist (blocked by design; use Change grading scheme to migrate
marks first); automatic snapshot expiry (retention is configurable, nothing is purged).
