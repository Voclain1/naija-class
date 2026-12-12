# Frontend handover for Codex — CBT and SchoolKit AI (2026-12)

Everything the UI needs, in one place. Where a type exists it is named; the type is the contract, this page is the map.
Nothing here is production-approved: CBT is not production-ready until deployment, capacity qualification and the
physical laboratory dry run (`docs/runbooks/cbt-go-live.md`) have passed, and every AI/voice switch is off or approval-pending.

## 1. CBT (online objective exams)

### Screens that exist
| Surface | Route | Notes |
|---|---|---|
| Staff list and scheduling | `apps/web` `/teacher/cbt` | create, publish, unpublish, close, delete (draft only) |
| Sitting detail | `/teacher/cbt/[id]` | codes and invigilator sheet link, register, status |
| Invigilator sheet | `/teacher/cbt/[id]/invigilator` | printable: access code, unlock code, register |
| Results | `/teacher/cbt/[id]/results` | marks on read, flags, theory marks, choose-a-computer, gradebook preview/save |
| Lab computer app | `apps/cbt` `/` and `/[slug]` | home (packs on this computer), unlock, sign in, confirm, exam, finish; works offline after unlock |

### Staff API (`/api/v1/cbt`, session auth, `cbt.read` / `cbt.manage`)
`GET papers`, `GET sittings`, `GET sittings/:id`, `GET sittings/:id/candidates`, `GET sittings/:id/invigilator-sheet` (audited),
`POST sittings`, `PUT sittings/:id`, `DELETE sittings/:id`, `POST sittings/:id/publish|unpublish|close`,
`GET sittings/:id/results`, `PUT sittings/:id/theory-marks`, `POST sittings/:id/attempts/:attemptId/choose`, and
**`POST sittings/:id/recover-answers`** (new, below). Types: `packages/types/src/cbt`.

### Lab-computer API (public, no session; `/api/v1/cbt-delivery`)
`GET :slug/packs/:accessCode` (encrypted envelope) and `POST :slug/sittings/:sittingId/answers` (body signed with the
unlock-code-derived key in the `x-cbt-signature` header over the exact bytes). Result per row: `STORED`, `ALREADY_STORED`,
`REJECTED` (+ `NOT_ON_REGISTER` or `UNKNOWN_ANSWER`).

### Sync states the exam app and invigilator panel must show (`apps/cbt/src/lib/sync.ts`)
- `SENT` — everything the school has confirmed.
- `PENDING` with reason `OFFLINE` (waiting for the internet), `NO_KEY` (unlock again to send), `ERROR` (server said no, message shown), `QUEUED` (changed while sending).
- `REJECTED` — the school refused some answers. Never shown as sent. Red alert, reasons in plain words, **Send again** (after the cause is fixed) and **Save a copy**.
- **Local save states (exam screen, `apps/cbt/src/lib/durable-writer.ts`).** The tapped choice shows at once. "Answered" (navigator, count) and "Saved on this computer" follow only a COMMITTED IndexedDB transaction, never the request being accepted. States: `Saving…` while writes are pending; `Saved on this computer.`; and, after a failed or aborted write, a red `role="alert"` (**"This computer cannot save your answers right now."**, do not switch off, tell the invigilator) with **Try saving again**. Writes are ordered, an older copy never overwrites a newer one, and a submitted attempt is never reopened.
- **Finishing.** If the final copy cannot be committed, a manual finish stays on the exam screen with an alert and **Try saving again** (one automatic retry first). If time runs out while storage is failing, the done screen says **"your answers could NOT be saved on this computer"**, hides the "saved" claim, offers **Try saving again**, and sends nothing until a copy is stored. A start that cannot be saved does not begin the exam (the sign-in screen says so).

### Rejected-answer recovery (the new authenticated path)
1. On the computer: **Save a copy** produces one or more **signed** files (`kind: "school-kit-cbt-rejected-answers/2"`, `payload` string, `signature`). A computer that lost its unlock key refuses and says to unlock again; there is no unsigned file.
2. Staff with `cbt.manage` import each file: `POST /cbt/sittings/:id/recover-answers`, body = the file as JSON. Response `CbtRecoveryResultDto`: `exportId`, `stored`, `alreadyStored`, `rejected`, and per-student `results`.
3. Errors (`{ error: { code } }`): `CBT_BAD_SIGNATURE` (401: edited, wrong exam or not from an unlocked computer), `RECOVERY_WRONG_SITTING`, `RECOVERY_FILE_INVALID` (409), `SITTING_NOT_PUBLISHED`, 404 for another school's sitting.
4. **UI to build (none exists):** an "Import answers from a computer" panel on the sitting page: file picker (accept several files), upload each, show the per-student table with reasons, and a plain note "importing the same file twice changes nothing". Do not parse or display answers; the file holds opaque ids only.
5. Importing is idempotent and audited (`cbt-sitting.recover-answers`, counts only).

### Other behaviours to reflect
- **Extra time** granted by the invigilator is client-reported; results show flag `EXTRA_TIME` with `extraMinutes`. Other flags: `LATE_START`, `OVER_TIME`, `NOT_SUBMITTED`, `AFTER_CLOSE`, `LEFT_WINDOW`.
- Two computers for one student keep two attempts; the teacher chooses one (`choose`). Show both with device, time received and answered counts.
- Theory marks: one save, validated; gradebook: preview then save (saving twice yields exactly one score per student).
- No answer key is ever sent to a lab computer; do not add one to any response or local store.

### Remaining design and accessibility work (not done)
Import panel (above); invigilator panel layout on small laptops; keyboard-only flow through the unlock and sign-in screens;
focus order and a visible countdown with a polite live-region at 5 minutes and 1 minute; high-contrast check of the red
rejected panel; print stylesheet check of the invigilator sheet; a clearer "which computer counts" comparison table.

## 2. SchoolKit AI

### Insight cards (read-only; `docs/modules/assistant-insights.md`)
A successful insight tool adds `{ kind: "insight"; insight: "finance" | "debtors" | "attendance" | "academic" | "exams"; termId: string | null }`
to the turn's `actions`. The card reads the **same permission-checked endpoint the staff screen uses**:
finance and debtors `GET /dashboard?termId=`, attendance `GET /reports/attendance?termId=`, academic `GET /reports/academic?termId=`,
exams `GET /cbt/sittings` plus the sitting's results link. A 403 shows "your account can't see this". Unknown action kinds are ignored.
Counts of 1 to 4 arrive as the string "fewer than 5" and must not be re-derived. Exam status keeps **not started**, **currently sitting** and **submitted** separate. Money appears only in the card, formatted from kobo at display.

### Voice (`docs/modules/assistant-voice.md` §4, §8.1; everything off, unverified)
`GET /assistant/voice/capabilities` → `connection: "ephemeral-key" | "server-mediated"`. For `server-mediated`,
`POST …/sessions` returns `credential: null`; send the WebRTC offer to `POST …/sessions/:id/connect { sdp }` and use the SDP answer.
Never send or store a call id (`…/call` was removed; error `CALL_EXISTS` = start a new session). Termination: close the peer connection
and microphone locally, then `POST …/end`; a provider-side hang-up is a best-effort server job the UI neither shows nor waits for.
Reconnecting means a new session. A spoken "yes" never approves anything.

### Governance and activation (Super Admin)
Three gates per school, all read every turn: the release for the school's data scope (FICTIONAL or LIVE), the school's switch (platform admin only), and the owner's acceptance of the current AI terms. `GET /platform-admin/schools/:schoolId/assistant` reports each switch and every blocker; never show "AI enabled" while a blocker remains. LIVE stays blocked by `live.allowlist-row`. Steps: `docs/runbooks/assistant-activation.md`.

### Privacy, security, errors
Conversation text lives in browser memory only (never storage, URL, analytics or error reports); cleared on sign-out, account or school change and after 15 minutes idle. Show server error codes as plain sentences; never echo model text as an error. All errors use `{ error: { code, message, details? } }`.
