# Fee reminder campaigns (durable backend)

Status: backend built on 2026-11-09 (branch `agentic/reminder-campaigns`).
The `reminder-campaigns` switch is off for every school and gates the
reviewed flow only; nothing about that flow is enabled or approved for a
pilot. Since 2026-12-18 (owner-approved) the legacy
`POST /finance/debtors/remind` also queues through this journal, as an
`origin=LEGACY_REMIND` campaign, for every school whether the switch is on
or off. That is the standing reminder button, not a pilot.

The brief is `docs/reviews/reminder-campaign-backend-brief.md`, on the
frontend branch.

## What it does

A bursar's reviewed selection of debtors becomes a **campaign**. The steps:

1. **Prepare.** The server resolves the explicit selection and computes each
   student's balance, exclusions and reachable channels. It returns a preview
   with a fingerprint.
2. **Confirm.** One request creates the campaign and a **journal** of planned
   sends, in one transaction. Repeating it returns the same campaign.
3. **Send.** A worker works through the journal in bounded batches:
   - It re-checks each student's debt and plan just before that student's sends.
   - It **claims** each send and commits the claim, then calls the provider.
   - It records the outcome after the provider answers.
4. **Read.** The requester reads progress and a per-send outcome at any time.
5. **Halt or resume.** The requester can halt; the switch halts everything.
   Resuming is explicit and sends only what was never attempted.

Messages use the existing fee-reminder templates (`fee-reminder@1`,
`buildReminderHtml` and `buildReminderSms`) and the existing rails:

- email to every linked guardian with a usable address;
- one push-or-SMS per child, push first.

**No model is involved.** The feature is not on the PII allowlist, and nothing
reaches an AI log.

`POST /finance/debtors/remind` keeps its request DTO (at most 50 ids) and is
not behind the switch, but it no longer sends inside the request: it
journals planned sends as a `LEGACY_REMIND` campaign and answers with queued
counts. See "Legacy queue" below.

## Legacy queue: `POST /finance/debtors/remind` (2026-12-18)

The one-click reminder button (web debtors/reminders pages when the switch
is off, staff mobile) queues through the same journal instead of sending
synchronously in the request. One transaction:

1. re-checks `finance.debtors.remind`, an active account and a live school
   (the endpoint's old terms: `finance.debtors.read` is **not** required);
2. resolves eligibility with the campaign preview rules, with
   `includePaymentPlans: true` and `overdueOnly: false` — the endpoint
   always reminded students on payment plans, and queueing must not
   silently change who gets reminded;
3. applies the dedupe window (below);
4. journals the planned sends as one `LEGACY_REMIND` campaign (no proposal),
   flags `schools.reminder_work_pending`, and audits
   `reminder-campaign.queue-legacy` with counts and ids only.

No provider is called inside the transaction. Sending starts after commit
through the same worker: claim committed before the provider call, outcome
recorded after, a lost answer becomes `UNKNOWN` and is **never retried
automatically**. Exactly-once delivery is not claimed, on either path.

**The switch decision.** `reminder-campaigns` (off by default, including
`FEATURES_DISABLED=reminder-campaigns`) gates the **reviewed flow only**:
prepare/refresh/confirm/resume/reapprove of `REVIEWED` campaigns, and the
worker halting a reviewed campaign when it goes off. It does not gate the
legacy endpoint, its worker batches, or reading/halting/resuming a legacy
campaign. Putting the legacy endpoint behind the switch would stop the
standing reminder button for every school that has it off, which is every
school today. The emergency stops for legacy reminders are the ones that
always existed: Settings → Notifications channel switches, removing
`finance.debtors.remind`, suspending the school, and the messaging
emergency controls on the SMS rail.

**Where legacy terms differ from reviewed terms**, deliberately, because
they are the endpoint's old behaviour:

| Term | Reviewed | Legacy queue |
|---|---|---|
| Switch | required to start/resume | never |
| Permissions | read + remind | remind alone |
| Payment plans | excluded unless included | always included |
| Quiet hours 21:00–06:00 | held until 06:00 | no hold: a person pressed the button (`quiet-hours.ts`) |
| SMS price rise | halts for re-approval | no re-approval; texts stay under the `FEE_REMINDER` spend authorisation schools already hold, not `REMINDER_CAMPAIGN` |
| Frequency interval | worker skips `FREQUENCY_LIMIT` | deduped at queue time instead (below); the attempt is still marked so a later reviewed campaign respects the interval |

Everything else is shared: templates, channel rules, suppressed addresses,
push-before-SMS, eligibility re-checked before each send (a balance paid
after queueing is `SKIPPED`, and the message quotes the balance at send
time), halt/resume, and per-send outcomes.

**Response contract** (`SendRemindersResult`, breaking change): there is no
`sent` and no `NOT_DELIVERED` — the request answers before any provider is
called, so it cannot honestly report delivery.

```json
{
  "queued": 2, "queuedSends": 5, "campaignId": "<uuid>",
  "skipped": 3,
  "skippedBy": { "NO_BALANCE": 1, "NO_GUARDIAN": 1, "NO_CONTACT": 0,
                 "NOT_FOUND": 0, "ALREADY_QUEUED": 1, "NO_CHANNEL": 0 },
  "noChannel": false
}
```

- `queued` counts students with at least one journalled send in this
  request; `queuedSends` counts journal rows. `queued + skipped` is the
  request's student count, repeats included, and `skippedBy` sums to
  `skipped` (including the no-channel case, which previously left the
  reasons at zero).
- `campaignId` is null when nothing was queued. Otherwise the requester can
  read per-send outcomes at `GET /finance/reminder-campaigns/:campaignId`
  with the switch off; the DTO carries `origin` and a null `proposalId`.
- Skip reasons: `NO_BALANCE`, `NO_GUARDIAN`, `NO_CONTACT` as before;
  `NOT_FOUND` for an id that is not a student of this school (previously
  folded into `NO_BALANCE`); `ALREADY_QUEUED` for the dedupe window;
  `NO_CHANNEL` when no channel could be tried (`noChannel: true`, nothing
  journalled).
- An unknown `termId` is now 404, not a page of `NO_BALANCE` skips.
- `reminderResultText` says "Reminders queued for N students. Not queued:
  …". Web and mobile callers were updated in the same change; an old mobile
  build will misread the new shape, so API, web and mobile ship together.

**Dedupe / second-click protection.** A student with a send journalled
inside the window — any origin, status `PENDING`, `SENDING`, `ACCEPTED` or
`UNKNOWN` — is skipped `ALREADY_QUEUED` and nothing new is journalled for
them. The window is `REMINDER_DEDUPE_WINDOW_MINUTES` (15), widened to the
school's configured campaign frequency interval when that is longer. A
repeat inside one request counts the same way. `FAILED` sends (the provider
refused; nothing went out) and `SKIPPED` sends do not block a fresh queue.
Queueing is serialised per school+term with a transaction advisory lock,
and a reviewed confirm takes the same lock, so two simultaneous clicks —
or a click racing a confirm — cannot both pass the check. The reviewed
flow itself is not deduped: a person reviewed that selection, and may
confirm a reminder for a student the legacy button queued minutes earlier.
After the window, pressing again is a deliberate new reminder; for an
`UNKNOWN` send the family should be checked first, as the campaign limits
text says.

## Endpoints

The base path is `/api/v1/finance/reminder-campaigns`. Every route needs
`finance.debtors.remind`. Inside its own transaction, the service also
requires:

- `finance.debtors.read`;
- an active account;
- a live school;
- for prepare, refresh, confirm and resume, the school's `reminder-campaigns`
  switch.

Only the requester can read, confirm, halt or resume their own proposal or
campaign; anyone else gets 404. Whether a second person should approve is not
decided. A `LEGACY_REMIND` campaign is read, halted and resumed on legacy
terms instead: `finance.debtors.remind` alone, and no switch for resume.

### `GET /availability`

Returns `{ "enabled": false }`.

### `POST /proposals` (prepare)

```json
{
  "clientRequestId": "1c3f0b0e-8d1b-4b1e-9a55-0f2b8a0c5d11",
  "termId": "<uuid>",
  "studentIds": ["<uuid>", "<uuid>"],
  "options": { "includePaymentPlans": false, "overdueOnly": false }
}
```

- Between 1 and 500 unique `studentIds`.
- `options` defaults to the values shown.
- `clientRequestId` is a UUID made once per reviewed selection and reused on
  retries. The same id with a different body returns 409
  `REMINDER_REQUEST_ID_REUSED`.

Response, 200 (`ReminderCampaignProposalDto`):

```json
{
  "id": "<uuid>", "status": "PENDING", "previewHash": "<64 hex>",
  "expiresAt": "2026-11-09T10:30:00.000Z", "createdAt": "…",
  "termId": "<uuid>", "termLabel": "2026/2027 · First Term", "templateVersion": "fee-reminder@1",
  "options": { "includePaymentPlans": false, "overdueOnly": false },
  "channels": { "email": { "enabled": true, "configured": true },
                "sms": { "enabled": true, "configured": true, "sender": "SCHOOLKIT" },
                "push": { "enabled": false } },
  "counts": { "selected": 5, "eligible": 2, "plannedSends": 5,
              "excluded": { "NOT_FOUND": 0, "NO_BALANCE": 1, "ON_PAYMENT_PLAN": 1, "NOT_OVERDUE": 0, "NO_GUARDIAN": 1, "NO_CONTACT": 0 } },
  "batchErrors": [],
  "batchWarnings": [{ "code": "SHARED_GUARDIANS", "message": "1 guardian has more than one selected child …" }],
  "canConfirm": true,
  "students": [
    { "studentId": "<uuid>", "name": "Ada Okafor", "admissionNumber": "A1", "classLabel": "JSS 1 · JSS 1A",
      "balance": 5500000, "invoiceCount": 2, "earliestDueDate": "2026-10-01",
      "onPaymentPlan": false, "overdue": true, "eligibility": "ELIGIBLE",
      "planned": { "emailGuardians": 2, "mobile": "SMS_ONLY" } }
  ],
  "dataCleared": false, "campaignId": null,
  "limits": "Accepted means the email or SMS provider … took the message. It does not prove delivery …"
}
```

- `balance` is in kobo, summed by the server over the term's open invoices.
  Term and supplementary invoices give one row per student, not one per
  invoice. The frontend shows it, never computes it.
- Students are matched by id only, never by name.

**Eligibility, per student:**

| Value | Meaning |
|---|---|
| `ELIGIBLE` | Will be reminded |
| `NOT_FOUND` | Not a student of this school |
| `NO_BALANCE` | Owes nothing this term |
| `ON_PAYMENT_PLAN` | A plan covers any open invoice; excluded unless `includePaymentPlans` |
| `NOT_OVERDUE` | Only with `overdueOnly`: the student has no `OVERDUE` invoice |
| `NO_GUARDIAN` | No guardian is linked |
| `NO_CONTACT` | No usable email and no push or SMS route |

**Batch errors** (they block confirmation): `TERM_NOT_FOUND`, `NO_CHANNEL`,
`NOTHING_TO_SEND`.

**Batch warnings:**

| Code | Meaning |
|---|---|
| `QUIET_HOURS_HOLD` | Sending waits until 06:00 |
| `SMS_SENDER_SCHOOLKIT` | The school's own sender name is not approved, so SMS shows SchoolKit |
| `EMAIL_UNAVAILABLE` | Email is off or not set up |
| `SMS_UNAVAILABLE` | SMS is off or not set up |
| `SHARED_GUARDIANS` | A guardian of several selected children gets one reminder per child |

No provider price is quoted, and no delivery is promised.

### `GET /proposals/:id`

Returns the same DTO. Once the proposal is confirmed: `status: "CONFIRMED"`,
`campaignId` set, `students: []` and `dataCleared: true`.

### `POST /proposals/:id/refresh`

Body: `{ "clientRequestId": "<new uuid>" }`. Builds a new preview from the
same selection and options, and retires the old one. A retry with the same id
returns the same new preview. A confirmed proposal returns 409
`REMINDER_ALREADY_CONFIRMED`; a cleared one returns 409
`REMINDER_PREVIEW_EXPIRED`.

### `POST /proposals/:id/confirm`

Body: `{ "previewHash": "<the reviewed hash>" }`. Returns 200 with a
`ReminderCampaignDto` (below). A repeat returns the same campaign.

| 409 code | Meaning |
|---|---|
| `REMINDER_PREVIEW_MISMATCH` | Not this proposal's hash |
| `REMINDER_PREVIEW_STALE` | A balance, plan, contact, channel or setting changed; refresh |
| `REMINDER_PREVIEW_EXPIRED` | Past `expiresAt`, or retired by a refresh |
| `REMINDER_PREVIEW_BLOCKED` | The preview has batch errors |

Nothing is sent before a successful confirm.

### `GET /:campaignId`

```json
{
  "id": "<uuid>", "proposalId": "<uuid>", "termId": "<uuid>",
  "status": "RUNNING", "haltReason": null, "templateVersion": "fee-reminder@1",
  "createdAt": "…", "haltedAt": null, "completedAt": null, "heldForQuietHours": false,
  "counts": { "PENDING": 2, "SENDING": 0, "ACCEPTED": 3, "SKIPPED": 0, "FAILED": 0, "UNKNOWN": 0, "NOT_REQUESTED": 0 },
  "students": [
    { "studentId": "<uuid>", "name": "Ada Okafor", "admissionNumber": "A1",
      "sends": [
        { "guardianId": "<uuid>", "slot": "EMAIL", "channelUsed": "EMAIL", "outcome": "ACCEPTED", "reason": null, "finishedAt": "…" },
        { "guardianId": "<uuid>", "slot": "MOBILE", "channelUsed": "SMS", "outcome": "UNKNOWN", "reason": "PROVIDER_NO_ANSWER", "finishedAt": "…" }
      ] }
  ],
  "limits": "…"
}
```

`status` is `RUNNING`, `HALTED` or `COMPLETED`. `haltReason` is one of:

- `HALTED_BY_REQUESTER`;
- `FEATURE_OFF`;
- `SCHOOL_UNAVAILABLE`;
- `CONFIRMER_ACCESS_REVOKED` (the confirmer's access was removed or their
  account deactivated);
- `NO_CHANNEL`.

**Outcomes:**

| Outcome | Meaning | Reasons |
|---|---|---|
| `ACCEPTED` | Resend, Termii, or SchoolKit's own app-alert queue took it. **Not** delivery, and never a read. | `QUEUED_FOR_APP` for push |
| `SKIPPED` | Deliberately not sent | `NO_BALANCE`, `ON_PAYMENT_PLAN`, `NOT_OVERDUE`, `CHANNEL_OFF`, `NO_CONTACT`, `EMAIL_SUPPRESSED`, `GUARDIAN_UNLINKED`, `NO_ROUTE` |
| `FAILED` | The provider refused it; nothing was sent | `PROVIDER_*`, `INVALID_PHONE` |
| `UNKNOWN` | It may have gone out. **Never retried automatically.** Check with the family before sending again. | `PROVIDER_NO_ANSWER`, `PROVIDER_HTTP_5xx`, `INTERRUPTED`, `PUSH_QUEUE_NO_ANSWER`, `SEND_ERROR` |
| `NOT_REQUESTED` | The campaign is halted and this was never attempted | |
| `PENDING` / `SENDING` | Still to do, or in flight now | |

### `POST /:campaignId/halt`

Stops the campaign before its next send. A send already in flight finishes and
is recorded. Calling it again changes nothing.

### `POST /:campaignId/resume`

Explicit recovery, and the only way a halted campaign restarts:

- It needs the switch on (403 otherwise) and the person's access re-checked.
- It sends only `PENDING` sends. `UNKNOWN` and `FAILED` sends stay as they are.
- It returns 409 `REMINDER_CAMPAIGN_NOT_HALTED` for a finished campaign.
- On a running campaign it changes nothing.

## Guarantees and limits

- **Confirmation is exactly once.** The proposal row is locked, the
  fingerprint is recomputed, and the campaign, its journal and the proposal's
  COMPLETED marker commit together.
- **No send is attempted twice by SchoolKit.** Each journal row has a unique
  `(campaign, student, channel, guardian)`. A row is claimed (`SENDING`) and
  committed before the provider call. Claims use `FOR UPDATE SKIP LOCKED`,
  so concurrent workers never share one.
- **Lost answers are reported, not repeated.** A claim still `SENDING` after
  the 10-minute lease becomes `UNKNOWN` (`INTERRUPTED`), and `UNKNOWN` is never
  retried. A whole batch claimed together turns `UNKNOWN` together, even the
  sends that never reached the provider, because the journal cannot tell which
  did. That is conservative by design. If a late answer arrives for its own
  claim, it is recorded.
- **Exactly-once delivery is not claimed.**
  - A Resend `Idempotency-Key` (`reminder-send/<id>`) is passed, as the SDK
    documents.
  - Resend's and Termii's official docs could not be read from this build
    environment, so no safety property rests on either provider's idempotency
    or status APIs. Termii gets no key.
  - Push outcomes mean "queued for the app", not delivered.
- **Eligibility is re-checked just before each student's sends are claimed.**
  A balance paid, or a plan added, after confirmation means `SKIPPED`. The
  message quotes the balance at send time, as the existing button does.
- **Before every batch**, the worker re-checks the confirmer's active status
  and `finance.debtors.read` and `finance.debtors.remind`, the school, the
  switch (including `FEATURES_DISABLED`) and the channel settings. A failure
  halts the campaign. Halted campaigns never restart without `resume`.
- **Quiet hours:** no reviewed campaign sends between 21:00 and 06:00 Lagos;
  sends wait until 06:00, because a campaign may still be running hours
  later. A legacy-queued campaign has no hold, as the one-click endpoint
  never had (`quiet-hours.ts`): a person pressed the button.
- **Channel rules are the existing ones:**
  - email follows Settings → Notifications and Resend's configuration;
  - suppressed addresses are skipped;
  - push or SMS is decided by `NotificationDispatchService`, push first;
  - SMS goes under the school's approved sender name, or SchoolKit's.
- **Siblings** are reminded separately, one reminder per child.

## Execution

Sending starts in-process right after confirm, resume or a legacy queue. A
scheduled runner (`ReminderCampaignRunnerService`, every 2 minutes, at most
20 batches of 10 students per campaign per tick) continues running campaigns
after a restart or a quiet-hours hold, and respects `SCHEDULED_JOBS=off`.
It lists schools whose stored switch is on **or** whose
`schools.reminder_work_pending` flag is set. The flag is set in the
transaction that queues/confirms/resumes a campaign and cleared by the
runner, under the school row lock, when no campaign is `RUNNING`. It exists
because the campaign tables are FORCE RLS — a cross-tenant listing cannot
read them without a SECURITY DEFINER function (none is added) — and because
legacy campaigns must be recoverable for schools with the switch off. The
same pattern as `academic_work_pending`.

If the switch is turned off, reviewed campaigns stop being processed: the
next worker pass that reaches one marks it `HALTED` (`FEATURE_OFF`), and no
new reviewed send starts either way. If the switch is turned on again, the
campaign is resumed only by an explicit `resume`. Legacy campaigns are
unaffected by the switch in either direction.

## Data and retention

- **`workflow_proposals`**, kind `fee-reminder-campaign`: the preview, with
  names and balances, while it is pending. Cleared at confirmation or expiry,
  or by the hourly `WorkflowProposalsSweeperService`.
- **`reminder_campaigns`**: one row per campaign, holding ids, state, options
  and timestamps. `origin` is `REVIEWED` or `LEGACY_REMIND`; `proposal_id`
  is null for legacy campaigns.
- **`reminder_campaign_sends`**: the journal. It holds ids, slot, channel used,
  outcome, reason, timestamps and the provider's message id. It stores **no**
  contact detail, message text or amount; those are read when sending and
  held only in memory.
- Both campaign tables have FORCE RLS with `tenant_isolation`. Sends link to
  campaigns with `ON DELETE CASCADE`, and both are removed with the school.
  No SECURITY DEFINER function is added; the count stays 23.
- **Open decision, recorded once:** no retention period has been set for
  campaign and send metadata. It is kept like `audit_logs` until the owner
  decides.
- **Audit:** `reminder-campaign.prepare`, `.confirm`, `.queue-legacy`,
  `.halt`, `.resume` and `.complete`, with counts and ids only.
  Worker-initiated halts and completion carry no user. (The legacy endpoint
  wrote no audit row before 2026-12-18; queueing now does.)
- **Logs** carry ids, counts and reason codes only.

## Frontend integration (`frontend/reminder-campaign-workflow`)

1. **Start.** `GET …/availability`. If it is off, use the sequential
   `POST /finance/debtors/remind` flow: each batch now queues server-side
   and answers with queued counts (see "Legacy queue"). A lost response is
   deduped per student for 15 minutes, so it cannot double-text a family,
   but the run still stops at the uncertain batch so the person sees where
   it stopped.
2. **Prepare.**
   - Apply the filters client-side as now, then send the explicit `studentIds`
     (up to 500) with a fresh `clientRequestId`.
   - Render the review from the response's `students`, `counts`,
     `batchWarnings` and `limits`.
   - Show each `eligibility` reason, and `balance` as returned.
   - Enable Confirm only when `canConfirm` is true.
3. **Confirm.**
   - `POST …/proposals/:id/confirm` with `previewHash`.
   - On a timeout, `GET …/proposals/:id`: if `campaignId` is set, it was
     confirmed. Never prepare again on a timeout.
   - On `STALE` or `EXPIRED`, call `refresh` with a new UUID and review again.
4. **Progress.**
   - Poll `GET …/:campaignId` every few seconds while `status` is `RUNNING`.
   - Show `heldForQuietHours`.
   - The page can be left and reopened from the campaign id; the server keeps
     the state.
   - Drop the `beforeunload` warning for campaign runs, since the server
     continues.
5. **Results.**
   - Group by student and show each send's `outcome` and `reason`.
   - Show `UNKNOWN` prominently: "may have been sent, check before sending
     again".
   - `ACCEPTED` is "sent to the provider", never "delivered".
6. **Halt and resume.**
   - Halt: `POST …/:campaignId/halt`.
   - Resume (only when `HALTED`): `POST …/:campaignId/resume`. Explain that it
     sends only what was never attempted.

Types are in `@school-kit/types`, from `finance/reminder-campaign.dto.ts`:

- schemas: `prepareReminderCampaignSchema`, `confirmReminderCampaignSchema`,
  `refreshReminderCampaignSchema`;
- DTOs: `ReminderCampaignProposalDto`, `ReminderCampaignDto`;
- `REMINDER_CAMPAIGN_CONFLICT_CODES` and `REMINDER_CAMPAIGN_LIMITS`.

## Rollout and rollback

- Migration `20261210120000_reminder_campaigns` is additive: two new tables.
- Migration `20270308120000_legacy_reminder_queue` is additive: campaign
  `origin`, nullable `proposal_id`, `schools.reminder_work_pending`, and a
  dedupe index. It must land before or with the code that queues legacy
  reminders; the previous build ignores the new columns.
- Turn on `reminder-campaigns` for one school at a time
  (`PATCH /platform-admin/schools/:id/features`) to pilot the reviewed flow.
  The legacy queue needs no switch and no per-school enablement.
- Kill the reviewed flow platform-wide with
  `FEATURES_DISABLED=reminder-campaigns`. This does **not** stop
  legacy-queued reminders; see the switch decision above.
- Rollback of the reviewed flow: turn the switch off. Running reviewed
  campaigns halt (`FEATURE_OFF`) and existing outcomes stay readable.
  Rollback of the legacy queue is a code rollback; any campaign still
  `RUNNING` at that point needs the worker, or a manual halt, to finish or
  stop it, and its journal stays readable either way.
- Ship API, web and mobile together: the legacy response shape changed
  (`sent`/`NOT_DELIVERED` removed), and an old mobile build will misread it.
- Before rollout, confirm the SMS producer authorisations
  (`MESSAGING_LEGACY_SMS_AUTHORIZATIONS`) still name `FEE_REMINDER` for
  schools that text reminders: legacy-queued SMS keeps that producer on
  purpose, so no new authorisation is needed, but a school authorised only
  for `REMINDER_CAMPAIGN` would lose legacy SMS.

## Tests

`apps/api/src/modules/reminder-campaigns/reminder-campaigns.service.spec.ts`
runs against real PostgreSQL as `app_user` with fake providers:

- the preview, exclusions, duplicate invoices and siblings;
- the journal sending each slot once;
- tenant and requester boundaries;
- refusal after permission removal, deactivation, suspension or the switch
  going off;
- a running campaign halting on revocation, deactivation or suspension;
- stale preview and refresh;
- a balance paid and a plan added mid-run;
- concurrent confirms and concurrent workers;
- a crash after sending (UNKNOWN after the lease, never re-sent);
- a crash before claiming;
- a lost provider answer and a provider refusal;
- channel changes, push before SMS, and no channel;
- quiet hours;
- the kill switch and explicit resume;
- requester halt and resume;
- idempotent prepare and the scheduled runner;
- the AI-import boundary;
- the legacy queue: switch off, nothing sent inline, payment plans
  included, second-click/concurrent dedupe, UNKNOWN never re-queued inside
  the window, FAILED re-queueable, no-channel classification, unknown term
  404, remind-only access, no quiet-hours hold, no price-approval strand,
  and runner recovery with the switch off.

Browser integration is not tested here; it belongs to the frontend PR.

## Class scope (2026-11-09)

`options.classArmIds` (optional, 1–20 class IDs) on prepare. When given, only
students **enrolled this term in one of those classes** are eligible; any other
selected student is `OUT_OF_SCOPE`. The scope is part of the request hash and
the preview fingerprint, and it is recomputed inside the confirm transaction,
so the server enforces it whatever the browser filtered. It is by class ID:
two levels can both have an arm called "A". `DebtorDto` now carries
`classArmId` and `classLevel`, so a debtor list can be filtered by identity.
Without the option, behaviour is unchanged.
