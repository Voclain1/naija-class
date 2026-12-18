# Smart Attendance 1.0 backend

Issue #618, Phase A. Staff web and mobile are downstream consumers.

## Existing system audit

- Daily class attendance resolves academic terms by calendar date, restricts teacher access to assigned registers and supports mark and summary operations. Subject attendance has separate teacher and period scope. Report-card attendance and absence notifications depend on the academic register. Gate activity has no write path to either register and silence has no attendance meaning.
- ID cards use the existing server HMAC, a card row scoped to the school and an academic-year validity window. Reissuance/revocation closes the old record. Historical school slugs remain resolvable. Public verification continues to be read-only. Gate eligibility requires an active student or an active staff user and the applicable card session. The credential identifies the holder. Operator confirmation is a supervised control with residual proxy risk.
- Gate hours are separate from payroll and school dates follow Africa/Lagos. School HOLIDAY and BREAK events suppress lateness. Posted term calendars continue governing academic attendance.
- Runtime staff auth, active-user enforcement, tenant transactions and audit logs provide the perimeter. Station grants and attendance-specific permissions limit access further.
- Existing notifications include a class absence pipeline. Gate events do not enter that pipeline. Arrival/departure messages require a later school opt-in, consent and an outbox deduplicated by accepted event ID.
- Ordinary mobile staff writes cannot queue offline. CBT's protected recovery flow is exam-specific. A gate offline queue requires separate enrollment, scoping, revocation and acceptance tests before activation.

## Release gate and dates

The API requires SMART_ATTENDANCE_ENABLED=true plus a school policy with enabled=true before accepting scans. Missing configuration is disabled. School days use Africa/Lagos midnight. Open visits at midnight surface as missing checkout and never carry into the next day or earn assumed hours. Explicit review can correct the previous day. Default weekdays Mon–Fri and separate student/staff arrival thresholds are configurable. School holidays and breaks suppress lateness; access remains recordable. Shift-specific and overnight schedules require a later review.

## API contract 1.0

The common prefix is `/api/v1/smart-attendance`. Every route uses the existing staff sign-in. JSON is UTF-8, UUIDs are normalized to lowercase, instants are ISO 8601 UTC, days are `YYYY-MM-DD`, and no route accepts a supplied school identifier. Use the schemas and DTOs in `packages/types/src/smart-attendance/index.ts`.

| Method and path | Authorization | Input and output |
| --- | --- | --- |
| GET /policy | Owner/admin or presence.read | Policy and platform readiness. A school without a stored policy returns version 0 and disabled. |
| PUT /policy | Owner/admin | Whole policy and expectedVersion. Version 0 creates the first row. Updates increment it. weekdays are ISO 1–7; cutoffs are minutes after midnight in Lagos. Every revision is audited. |
| GET /stations | Staff for mine=true (default), owner/admin for mine=false | Lists enabled assignments for the caller or the bounded administrative list. limit/offset apply. |
| PUT /stations | Owner/admin | Client UUID id, name, operatorId, direction (IN/OUT/BOTH), enabled. Reassignment and disabling update the same station. One named operator per station. |
| POST /lookup | Active station operator | stationId and credential. Returns displayName and holderKind only for visual comparison against the physical card. No photo or directory. |
| POST /scans | Active station operator | stationId, id, direction, credential and identityConfirmed=true. Returns { event, replayed }. identityConfirmed is an operator attestation; scanned credentials are validated again. |
| GET /days | Owner/admin or presence.read | day plus optional holderId/kind. Returns { data, hasMore }. The response includes first arrival, last departure, completed minutes, late minutes and unresolved flags. |
| GET /events | Owner/admin or presence.read | day plus optional holderId/kind/stationId/outcome. Returns { data, hasMore }. Filter ALREADY_IN or NO_OPEN_VISIT for sequence exceptions. |
| POST /events/:id/corrections | Owner/admin or presence.review | New request id, action VOID/IN/OUT and reason code. IN/OUT requires capturedAt within the referenced event's school day and no later than server time. Returns { event, replayed }. |
| POST /exports/events | Owner/admin or presence.export | Same filter fields as GET /events in JSON. Returns an audited, bounded page without credentials or contact data. |

All list pages default to 50, cap at 100, and cap offset at 10,000. The event history is ordered by append ordinal. Scan and correction key scope is the school. Retry exactly the same event UUID and parameters. Every new operator action needs a new UUID. The scanner assignment earns access only to the scanner routes. Holding a read, review or export permission alone does not confer scanner access. Export authorization is independent of read authorization. Configuration can be staged with the platform gate off. Read access to history remains available when scanning is disabled.

### State, corrections and error handling

- Inside a tenant transaction the server rechecks the active school, user, session, policy, station and credential. School, actor, card, holder and calendar-session rows are shared-locked where applicable. Events use tenant-scoped advisory locks for request and holder. Direction never auto-toggles. Concurrent INs record one arrival and an ALREADY_IN event. OUT without an open IN records NO_OPEN_VISIT. A later fresh IN is valid after a recorded OUT.
- Projection replays recorded visits and corrections in effective timestamp order, using append ordinal as the tie-breaker. Repeated visits sum only their completed pairs. The first projected day fixes the policy revision and cutoff. Days with an ongoing visit expose openSince; after midnight they expose missingCheckout. Null lateMinutes means no applicable cutoff or no check-in. No synthetic attendance, absent statuses or estimated hours.
- Correcting an existing trail appends another event. VOID is allowed once per recorded/correction event and never deletes it. The reviewer can add an IN/OUT at a verified historical time against an existing event. Orphaned transitions caused by edits set reviewRequired. Use the event list to inspect every decision. An entirely missing day with no evidence anchor needs a separately approved manual-entry workflow.
- Error responses use `{ error: { code, message, details? } }`. 401 INVALID_SESSION / USER_INACTIVE; 403 PRESENCE_DISABLED / PRESENCE_SCHOOL_UNAVAILABLE / PRESENCE_STATION_UNAVAILABLE or FORBIDDEN; 404 PRESENCE_CARD_INVALID for forged, wrong-school, unknown or inactive identities, or NOT_FOUND for inaccessible correction targets; 409 PRESENCE_IDEMPOTENCY_CONFLICT, PRESENCE_DIRECTION, PRESENCE_POLICY_CHANGED, PRESENCE_VOID_UNAVAILABLE, PRESENCE_DAY_CHANGED, PRESENCE_CLOCK_REGRESSION or PRESENCE_DAY_LIMIT. Invalid fields and PRESENCE_CORRECTION_TIME use 400. Respect 429 backoff.
- Cards may be submitted as a raw signed code or their exact configured portal /id URL. The server parses the credential locally. It never visits a scanned URL or stores the signed credential in event/audit records. A wrong-school token is rejected even when the HMAC validates. Only the server reads the existing signing key.
- Online timestamps are server times. There is no client timestamp accepted on scan or route that accepts an offline event. Location and device possession are unverified. Station assignment is an authenticated user grant, not hardware attestation.

## Offline and activation gates

A later offline protocol must bind each enrollment to one tenant, user, station and device, with expiring authority and revocation. A local item needs a stable event UUID, direction, captured time and provisional status. Keep only necessary encrypted credential material in a segregated queue, never in general query cache. Remove it after item-level acknowledgment, expire it with approved retention, and quarantine pending items on sign-out or tenant changes. On sync, the server must revalidate the live grant, signed card, card lifecycle, policy and timing window. Drift, revocation, ambiguous chronology and delayed duplicates require explicit review, with bounded batches and per-item outcomes. App restart, stolen-device, partial retry and out-of-order cases must pass before a queue can be enabled. No signing secret may be distributed. Dynamic staff credentials require their own expiring, single-use challenge protocol and supervised validation.

Current limitations include fixed Lagos calendar days, one shared staff arrival schedule, school holiday/break suppression, and day/holder filters without class/role rollups. Calendar and policy changes govern future first visits; existing projections preserve their original cutoff. Pilot sign-off must settle retention, denied/invalid scan monitoring, notification consent, reports and staff shift rules. Automatic parent notifications, payroll, class register reconciliation, device enrollment and mobile alternate credentials are outside this online foundation.

## Migration and recovery

Migration order (2026-12-19 bring-up-to-date): the three Smart Attendance
migrations were renumbered before any production application to
`20270318120000_smart_attendance`, `20270319120000_presence_extensions`
and `20270320120000_classroom_confirmation`, after main's
`20270317120000_staff_attendance` (#648; itself after
`20270316120000_finance_visibility_grants`), so production applies them in
chronological order. `20270321120000_presence_role_grants` then grants
presence permissions (decision 2026-12-19): admin holds
`presence.read`/`presence.review`/`presence.export`; Principal and Head
Teacher hold `presence.read` + `presence.review` (see and correct/review
staff and student gate presence, no bulk export); Vice Principal and
Assistant Head Teacher hold `presence.read` only. Owner holds the
wildcard. Gate arrival never implies classroom attendance, a missing
scan never implies absence, and fingerprint authentication remains
postponed. Merged onto main after staff attendance (#648) under Voclain's
approved sequence (superseding draft #619, renumbered +1 day to avoid the
staff-attendance migration slot); no deployment, production migration or
activation follows from the merge. Virgo Fidelis remains a controlled
tenant with no real session, scan or save without explicit confirmation.


`20270318120000_smart_attendance` adds four independent tenant tables, indexes, tenant-bound station and correction references, FORCE RLS, and runtime privileges. Runtime events can be inserted and read. Normal update/delete is barred. The existing authorized tenant purge can erase a school's gate records when it has marked deletion started. Historical holder IDs are opaque snapshots; new scans validate the live rows under the tenant lock. Roll back by disabling capture and retaining this schema and event history. Never reverse the migration to undo a rollout with recorded events.

## Extension contract 1.1

The v1 routes, payloads and permissions remain unchanged. Additive routes use
`/api/v1/smart-attendance/extensions`. Use the shared `presence*Input` schemas
from @school-kit/types. All data and secret-bearing responses are no-store.
The school toggles and exact platform environment gates
`SMART_ATTENDANCE_OFFLINE`, `SMART_ATTENDANCE_MOBILE`, `SMART_ATTENDANCE_SCHEDULES`
and `SMART_ATTENDANCE_NOTIFICATIONS` default off. The online master switch still applies.

| Method/path | Request and response |
| --- | --- |
| GET /features, PUT /features | Owner/admin. Four boolean flags, plus read-only platform readiness. |
| GET /devices, POST /devices | Owner/admin. List with offset; enroll with stationId and label. Returns deviceId and deviceKey once. Bind the key to the assigned operator's device. |
| POST /devices/:id/revoke | Owner/admin. Disables future grants and prevents accepting unresolved captures from the device. |
| POST /offline/grants | Assigned operator with deviceId/deviceKey and live staff session. Grant id, startsAt, expiresAt, stationId, direction and provisional=true. Grants last eight hours and cannot be silently reissued while an equivalent grant remains active. |
| POST /offline/sync | Same device proof, grantId, and 1–25 distinct UUID items with direction, signed physical credential, identityConfirmed=true, elapsedMs and deviceCapturedAt. Each acknowledgement contains id, status, reason and replayed. |
| GET /offline/reviews, POST /offline/reviews/:id | presence.review or owner/admin. Lists 50 per offset, including device/station and disposition. Accept or reject with a reason code. Reviewer must be someone other than the capturing operator. |
| POST /mobile/credential | Staff session with a valid physical card. Responds with opaque credential and expiresAt. No credential issuance if disabled. |
| POST /mobile/lookup, POST /mobile/scans | Same supervised scanner rules as online; use only the mobile credential and its dedicated routes. |
| GET /schedules, PUT /schedules, PUT /calendar | Owner/admin. Staff-specific, role-specific or school-wide shift rules, then priority. Calendar override can close or open a date. |
| POST /reports/query, POST /reports/export | presence.read or presence.export respectively, or owner/admin. From/to span at most 31 days; optional class level, class arm, staff role, department, holder and exceptions filters. Returns day rows, whole-scope per-day trends, page totals and hasMore. |

### Security and operating decisions

- Treat offline capture as provisional even after sync returns REVIEW. An offline
  clock is never authoritative. Project elapsed monotonic time from the server
  anchor, compare to device time (two-minute tolerance), and reject impossible,
  expired, revoked, foreign-school or invalid cards. Recheck card and authority
  during approval. Replaced or expired credentials fail closed. Do not reset a
  device's monotonic anchor after reboot. Quarantine that queue for supervision.
  Persist a sync acknowledgement per UUID before clearing local data. REVIEW
  and REJECTED have durable server records; RETRY has none and must stay local.
  A session replacement can prevent sync by design. Keep that queue quarantined,
  with authorized supervisor recovery pending; never assign it to another user.
- Keep the device key in platform secure storage and the local queue encrypted
  per tenant/device/operator. Store no signing key. On revoke/sign-out stop
  capturing. Do not autosync queues from a different user or session. A grant
  is an authorization window, never proof of clock integrity or physical presence.
- Supervisor approval chronologically replays accepted events. An OUT waiting
  for an IN remains reviewable on PRESENCE_REVIEW_SEQUENCE. Repeat the exact
  review decision to replay its acknowledgement. Invalid evidence remains in the
  review log. The online correction workflow can resolve already recorded errors.
- A mobile QR is a 45-second random credential bound to the staff session and
  active physical card. Issuing another rotates the former. An assigned scanner
  cannot redeem their own credential. Consumption and the supervised event
  commit together. Retry with the original scan id. Physical cards remain usable.
- Scheduled shifts preserve the start date across midnight and accept a paired
  departure through the stored shift end plus two hours. Clock times use Lagos.
  Capture does not close an open shift automatically or infer payroll. Prior
  calendar-day projections remain intact. Staff IDs outrank roles; higher
  priorities win within scope, then UUID resolves ties. Whole-scope trend counts
  are observed presence only. Historical class filters use term enrollment;
  staff role and department use current records, not historical HR snapshots.
- Gate notices use the existing deduplicated guardian push dispatcher with
  quiet hours. Only freshly committed, online student events are eligible.
  The worker rechecks the school opt-in, link, correction/supersession and
  15-minute freshness gate. Offline approvals and backfills never notify.
  The existing dispatcher is best effort after commit; a process interruption
  can miss a notice. No paid messaging channel is involved.
- Apply `20270319120000_presence_extensions` after the v1 migration. It adds
  nullable shift snapshot columns and separate tenant tables. Existing records
  are preserved. Turn off the added capabilities to recover, preserving
  pending reviews and accepted attendance. Device, queue and notice retention
  require pilot approval. No frontend offline queue or production activation is included.

## Attendance reads and downloads 1.2

Muse can adopt these routes independently. Existing v1.0 and v1.1 handlers
and response shapes are unchanged. The prefix is `/api/v1/smart-attendance/read`;
query schemas and named identity DTOs are exported by @school-kit/types.
All responses use no-store.

| Route | Authorization and shape |
| --- | --- |
| GET /dashboard?day=YYYY-MM-DD | Owner/admin or presence.read. Returns day, a STUDENT and STAFF group (checkedIn, inside, late, completedMinutes, missingCheckout, reviewRequired), and sequenceExceptions. Server aggregates the selected school day, including its shifts where applicable. Empty groups are zero. It never infers academic attendance or absences from gate silence. |
| GET /days, GET /events | Existing day or event query schema and permission. Adds person with displayName, nullable classLevel/classArm, staffRoles as id/name pairs; event rows also carry actorDisplayName. |
| POST /reports | Existing bounded report query and read permission, with person on each row. Trends and pagination retain v1.1 semantics. |
| GET /offline-reviews?offset=0&id=optional-uuid | Owner/admin or presence.review. Same queue or a single filtered item, with person, operatorDisplayName and reviewerDisplayName. |
| GET /operators?search=...&offset=0 | Owner/admin only. Returns up to 50 active school staff with id and displayName and hasMore. The general staff directory requires user.read and exposes more profile fields than the station assignment needs. |
| POST /exports/days.csv, POST /exports/events.csv | Owner/admin or presence.export. Both accept inclusive from/to of at most 31 days, kind and holderId. Days also accepts the report scope filters. Events accepts stationId and outcome. No limit or offset parameters. CSV attachment in UTF-8, with deterministic order and no ambiguous partial result. |

For CSV, the database snapshot is read once per request. The server reads
at most 10,001 rows to detect an oversized result. If it exceeds 10,000, it
returns HTTP 413 PRESENCE_EXPORT_TOO_LARGE before starting a download.
Narrow the scope and retry. A successful download contains all matching
rows and writes an audit record with filters and row count. CSV names and
labels are escaped and spreadsheet formulas neutralized.

Identity data is limited to names and attendance context. Class labels come
from school-scoped enrollment for the recorded day and use the most recent
term start if terms overlap. They are not immutable histories of class
transfers or renames. Staff roles are current. Missing records produce null
names and empty roles. Birth dates, addresses, contact information, account
permissions, QR secrets and other academic or HR records are excluded.
Scanner assignment alone grants none of these routes.

## Phase 1 access discovery and classroom confirmation (2026-12-16)

Product direction: two distinct checkpoints. Gate scanning records arrival and
departure at an authorised station; classroom confirmation is the form
teacher's register record for their assigned class. They are separate records:
gate arrival never implies classroom attendance, and a missing scan never
implies absence. Fingerprint authentication is postponed; the existing signed
student ID-card QR credential is the card for both checkpoints.

| Route | Authorization and shape |
| --- | --- |
| GET /access | Any active staff session. Returns the caller's server-resolved capabilities: `administer` (system owner/admin), `overview` (owner/admin or presence.read), `review`, `export`, `gateStations` (enabled stations assigned to the caller — empty means no gate scanning, whatever the role), `classroomArms` (the form teacher's assigned active arms; every active arm for owner/admin, capped at 500), plus school `enabled` and `platformEnabled`. Clients use this for navigation instead of guessing from role names. |
| GET /classroom/:classArmId?day=YYYY-MM-DD | The arm's form teacher, or owner/admin. A subject teacher of the arm gets 403; anyone else (including presence.read holders and gate operators) gets 404 so the arm stays invisible. `day` defaults to the Africa/Lagos school day and must fall inside a term. Returns the arm, term and roster with, per student, the classroom register mark (`classroomStatus`, `confirmedByName`, `confirmedAt`; null = not confirmed yet) beside the separate gate record (`gateArrivedAt`, `gateLateMinutes`; null = no gate arrival recorded). Neither record is inferred from the other. |

Classroom confirmation writes arrived in Phase 2 (next section); the
existing daily register (`POST /attendance/mark`, same form-teacher gate)
remains available and authoritative for corrections. Traditional
subject/class attendance is unchanged. No route here accepts a school
identifier; all responses are no-store.

## Phase 2 classroom QR and quick-roster confirmation (2026-12-16)

Classroom confirmation writes connect to the Phase 1 surface. The same
signed student ID-card credential used at the gate confirms classroom
attendance; there is no second identity, QR format or issuance workflow.
Confirmation is a register write with provenance, gated by the same
platform switch and school policy as gate scanning (`PRESENCE_DISABLED`
otherwise); the traditional register stays universal either way.

| Route | Authorization and shape |
| --- | --- |
| POST /classroom/:classArmId/confirm-qr | The arm's form teacher, or owner/admin (subject teacher 403, anyone else 404, as Phase 1). Body: client UUID `id`, `credential`, optional `day`. A scan is present-tense: `day` must be the Africa/Lagos today (`CLASSROOM_SCAN_DAY` otherwise). Returns one confirmation result (below). |
| POST /classroom/:classArmId/confirm-roster | Same authorization. Body: batch UUID `id`, 1–200 distinct `studentIds`, optional `day` (earlier day inside the term allowed, never future). Returns per-student results plus outcome counts; one student's conflict never blocks the rest. Opening the roster confirms nobody — selection and review are client steps before this call. |

The server validates the signed credential (raw code or portal /id URL,
parsed locally, never visited or stored), the card's school, lifecycle
(cancelled/replaced), academic-year validity window, holder kind, student
status, roster eligibility for the arm and term, and the caller's
form-teacher authority — in that order, inside the tenant transaction with
the card/student rows shared-locked as at the gate. Unlike the gate's
deliberately opaque refusal, classroom feedback names the failure, because
the caller is the class's own teacher holding the physical card:
`REJECTED` outcomes carry `CARD_REVOKED`, `CARD_REPLACED`, `CARD_EXPIRED`,
`CARD_NOT_STUDENT`, `STUDENT_INACTIVE`, `WRONG_CLASS` or `NOT_ON_ROSTER`;
a malformed/forged credential is `CLASSROOM_CARD_INVALID` and another
school's genuine card is `CLASSROOM_CARD_WRONG_SCHOOL` (both audited, no
ledger row — there is no trusted student to attach one to).

**Provenance.** `attendance_records.source` is `MANUAL_REGISTER`,
`STUDENT_QR` or `QUICK_ROSTER`; migration
`20270320120000_classroom_confirmation` backfills existing marks to
`MANUAL_REGISTER`, and manual marking (including corrections) restamps
`MANUAL_REGISTER`. The register and classroom DTOs expose the source.
`classroom_confirmation_events` is the append-only ledger: school, student
(nullable only for a rejected non-student card), arm, term, school day,
source, actor, card id (QR only), outcome, reason, resulting register
status, idempotency key, batch id and server timestamp. Runtime role is
SELECT/INSERT only with the tenant-purge delete pattern of
`presence_events`; register corrections never rewrite it.

**Conflict policy — never silently overwrite.** No mark: create `PRESENT`
with the confirmation source (`CONFIRMED`). `PRESENT`/`LATE` already
marked: `ALREADY_CONFIRMED`, mark and source untouched. `ABSENT`/`EXCUSED`
already marked: `CONFLICT`, mark untouched; the teacher corrects through
the traditional register. Every outcome is ledgered.

**Idempotency and concurrency.** The QR client UUID is the ledger id and
idempotency key; an exact retry replays the stored outcome
(`replayed: true`), reuse for a different card/arm/actor is
`CLASSROOM_IDEMPOTENCY_CONFLICT`. Quick-roster keys are `batchId:studentId`
under the batch lock; replaying the batch returns stored per-student
outcomes, reusing the batch id for different students conflicts. A
per-student-day advisory lock plus `SELECT … FOR UPDATE` on the register
row serializes concurrent confirmations: exactly one `CONFIRMED`, the rest
`ALREADY_CONFIRMED`.

**Lagos school day.** `resolveTermForDate` now resolves "today" as the
Africa/Lagos day, so the 00:00–01:00 Lagos window no longer reads as a
future date across register reads/writes, subject attendance and classroom
confirmation. Future Lagos days remain refused.

Mobile: the classroom screen scans with the camera (manual code fallback),
shows distinct visual/haptic feedback per outcome, and offers quick-roster
selection of unmarked students only, with review before confirming. A
network failure keeps the exact request for retry and never shows a
confirmation the server has not made; there is no offline classroom queue.
Phase 3 reconciliation builds on the separate gate/register fields and the
ledger. Rollback: disable capture and retain the column and ledger; never
reverse the migration once events exist.

## Recovery and delivery assessment

- **Offline queues.** A stored server item can already be reviewed after the
  original scanner signs out. Replaying an acknowledged UUID is safe while
  the device and original session can still submit. Items that exist only on
  the device remain unavailable to the server after the original session
  terminates. Keep them encrypted and quarantined, and never substitute a
  different session or silently discard them. The next pilot increment needs
  an explicit recovery intake bound to the original grant and device proof,
  approved by a second supervisor, recording custody and original event IDs.
  It must import to REVIEW, recheck tenant, holder, revocation frontier and
  capture bounds, and deduplicate against any previously synced server item.
  Distinguish a recoverable local queue from a wiped device with no copy.
  This sprint adds named review reads and leaves recovery authorization intact.
- **Guardian delivery.** The current commit-to-dispatch gap can lose notices
  before the existing delivery claim is created. A failure after claiming
  delivery can leave outcome uncertain. Implementing a durable outbox is a
  separate change: enqueue one tenant-bound intent per eligible online event
  inside its database transaction, claim with bounded leases, and retain
  attempts and operator-visible terminal states. Before enqueue and send,
  recheck opt-in, freshness, latest event, guardian link and channel preference.
  Retry established pre-send failures only. An ambiguous provider result
  needs evidence-based resolution or expiry without another send. Existing
  provider dedupe cannot prove delivery across that boundary. No new dispatch
  or queue is enabled by this read-only extension.
