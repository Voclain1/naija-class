# CLAUDE.md

This file tells Claude Code how School Kit is built. Read it before doing anything in this repo.

## Mandatory parallel development protocol

Before making changes, read [docs/development/parallel-development-protocol.md](docs/development/parallel-development-protocol.md) and complete its preflight. This applies to every agent and human contributor, including existing sessions before their next merge. Use isolated branches, worktrees and test resources; coordinate shared files and migrations; record dependencies, handoffs and exact test evidence; obtain explicit maintainer approval for merges and releases. The protocol supplements all existing hard rules. Its scoped handoff rule controls global documentation ownership during parallel work.

## Project

School Kit — multi-tenant school management platform for Nigerian private schools. Solo build with Claude Code. AI-assisted learning is a first-class feature, not an add-on.

## Read first (in this order)

1. `docs/development/parallel-development-protocol.md` — mandatory preflight and coordination
2. `docs/ARCHITECTURE.md` — system overview
3. This file (`CLAUDE.md`)
4. The relevant `docs/modules/<module>.md` for the work at hand

If the work touches multi-tenancy, money, or AI, also read the "Hard rules" section below carefully — those are the failure modes that will cause real damage.

## Tech stack (exact versions)

- Node.js: 22.x LTS
- pnpm: 9.x
- TypeScript: 5.6+
- Next.js: 15.x (App Router, React Server Components)
- React: 19.x
- NestJS: 10.x
- Prisma: 7.10.1, pinned exactly (upgraded from 5.22 on 2026-10-12, patch to 7.10.1 on 2026-11-02,
  `docs/modules/prisma-7-upgrade.md`). npm's `latest` tag is a Prisma 8
  release candidate, so never `pnpm add prisma@latest`. The client talks to
  Postgres through `@prisma/adapter-pg`; every client is built by
  `createPrismaClient` in `packages/db/src/prisma-client.ts` (pool size 10
  per process by default, `DATABASE_POOL_MAX` clamped to 50, 10 s acquire
  timeout, session statement/lock/idle-in-transaction timeouts —
  `connection_limit` in a URL is ignored). The CLI's
  config, including the migration URL (`DIRECT_URL`) and the seed command, is
  `packages/db/prisma.config.ts`.
- PostgreSQL: 18.x (with `pgvector` extension)
- Redis: 7.x
- Expo SDK: 57.x (React Native 0.86.x, React 19.2.x — upgraded from SDK 52 in
  Phase 6 / Slice 1, 2026-08-15. SDK 52 was the last SDK on React 18, so this
  is also what aligned `apps/mobile` with the monorepo's React 19.)
- Tailwind CSS: 3.4+
- shadcn/ui: latest
- Anthropic SDK (`@anthropic-ai/sdk`): latest
- Better Auth: latest
- BullMQ: latest

When upgrading any of these, update this file in the same PR.

## Monorepo layout

```
apps/
  web/      Next.js — admin + teacher, base path /staff (served at app.schoolkit.ng/staff
            and at each school's <code>.schoolkit.ng/staff, docs/modules/school-hosted-apps.md)
  portal/   Next.js — parent portal (Phase 4), own Vercel project + deploy
  cbt/      Next.js — online exams on school lab computers (docs/modules/cbt.md),
            offline-first, calls the API's public cbt-delivery routes directly
  mobile/   Expo — parent + student
  api/      NestJS — backend
packages/
  db/       Prisma schema and client
  types/    Shared TypeScript types and Zod schemas
  ui/       Shared React components
  ai/       Claude prompts, RAG helpers, evals
  config/   Shared tsconfig, eslint, tailwind presets
docs/
  ARCHITECTURE.md
  modules/  Per-module specs (one per Phase or feature)
infra/      Terraform / Pulumi
```

## Naming conventions

| Thing | Convention | Example |
|---|---|---|
| Files | `kebab-case.ts` | `students.controller.ts` |
| Classes | `PascalCase` | `StudentsController` |
| Functions / variables | `camelCase` | `getStudentById` |
| Constants | `SCREAMING_SNAKE_CASE` | `MAX_FILE_SIZE` |
| DB tables | `snake_case`, plural | `students`, `class_arms` |
| DB columns | `snake_case` | `school_id`, `created_at` |
| Prisma models | `PascalCase`, singular | `Student`, `ClassArm` |
| API routes | `kebab-case`, plural | `/api/v1/students`, `/api/v1/class-arms` |
| React components | `PascalCase.tsx` | `StudentCard.tsx` |
| Env vars | `SCREAMING_SNAKE_CASE` | `ANTHROPIC_API_KEY` |
| Test files | sibling, `.spec.ts` or `.test.ts` | `attendance.service.spec.ts` |
| Git branches | `<phase>/<module>` | `phase-2/attendance` |

## Hard rules — never do these

### Multi-tenancy

- **Never query without a `school_id` filter.** Use `getTenantPrisma(schoolId)` from `packages/db/src/tenant-client.ts`. Raw SQL must `SET LOCAL app.current_school_id` first.
- Never expose any ID from one school to a user from another. Re-validate `school_id` against the JWT on every endpoint that takes an ID in the path or body.
- Never log full user PII in production. Email, phone, BVN, NIN all get redacted by the logger; if you bypass the logger you're doing it wrong.
- **Runtime DB role must NOT have SUPERUSER or BYPASSRLS.** Postgres silently skips RLS policies for privileged roles, even with FORCE ROW LEVEL SECURITY. The runtime app connects as `app_user` (no privileges beyond SELECT/INSERT/UPDATE/DELETE on `public`). Migrations connect as `school_kit` via `DIRECT_URL`. If `DATABASE_URL` is ever changed to a privileged role, the RLS spec must fail loudly — this is a feature, not a bug.

### Money

- Never use `Float` or `Number` for money in the DB or in TypeScript. Money is `Int` (kobo) in the DB and `bigint` in TS. Format to naira only at the display layer.
- Never compute fees, discounts, or balances in the frontend. The frontend displays what the API returned, full stop.
- Every payment-mutating action goes through `FinanceService` and writes to `audit_logs`. No exceptions, including admin overrides.
- Store orders (2026-11-11, `docs/modules/store-orders.md`): a student's order is
  billed through student charges, or a store invoice issued by
  `InvoiceGenerationService.issueChargesInvoiceInTransaction`, and paid through
  the ordinary payments path. Staff and walk-in counter takings are recorded on
  the order (method, reference, audited), never as a payment row. That is D4 in
  the module doc and **awaits the owner's confirmation**; do not add other money
  paths to the Store.

### Auth

- Never trust the JWT subject alone for mutations. Re-fetch the user (and verify `is_active`) on every write.
- Never include secrets, BVN, full passwords, or OTP codes in any log, error message, or response body.
- Never roll your own crypto. Use Better Auth primitives.

### Consent

- Every consent tick is recorded with the version of the wording it showed
  (`SCHOOL_CONSENT_VERSION`, `PARENT_CONSENT_VERSION` in
  `packages/types/src/legal`, `docs/modules/data-protection.md`). Never change
  what someone agrees to without bumping the version, which asks them again.
- Links to the legal pages come from `LEGAL_URLS`, never a typed URL.

### AI

- Never auto-finalise AI output for grades, report card comments, or behaviour records. There is always a teacher-approval gate.
- Never send student PII (full name, address, DOB, contact info) to the LLM **for derived features** — comments, summaries, insights, tutoring. Use opaque IDs and class-level context (e.g. "JSS2 student") only. The single exception is the named-prompt allowlist below; it is an allowlist of *prompt names*, not a category, and nothing joins it without its own sign-off.
- Every call to `claudeClient.messages.create` must log to the `ai_generations` table: model, prompt name + version, input/output tokens, latency, cost estimate, success/error.
- Per-school monthly token budget enforced before the call, not after.

**The PII-bearing prompt allowlist (approved 2026-08-20; second row approved
2026-10-16; third row approved 2026-11-08, scoped as stated in it).** Exactly
three prompts are permitted to send student PII to the model:

| Prompt name | Feature | Why the PII *is* the payload (or, for the third row, why it is accepted) |
|---|---|---|
| `student-list-extraction` | Smart Student Import (`docs/modules/smart-student-import.md`) | The feature transcribes a register the school already holds and already has the data in. Opaque IDs are not merely worse here — there is nothing to make opaque, because the transcription is the product. |
| `assignment-feedback` | AI-drafted marking feedback (`docs/modules/phase-9.md` §12, CP4b) | The child's typed answer is what is being marked; there is nothing to make opaque. Mitigated, not exempted: the renderer itself removes the student's names and admission number and every classmate's name before the text is built, and nothing else about the child is sent (the class level only). Optional at every level: the platform's switch, the school's own switch (off by default), and the teacher's button. |
| `help-assistant` | Help and settings assistant for staff (`docs/reviews/agentic-implementation-plan.md` §3.6, FD-5) | **Not the payload — incidental, and accepted as a residual.** The assistant needs no personal data and staff are asked not to give it any. A staff member may still type or paste some. Mitigated, not exempted: before the model, per-school detectors block names on the school's own roster, phone numbers, email addresses, long ID-like numbers, full dates and pasted rows; a standing notice asks for none; the assistant's tools return school settings and guide sections only (the FD-3b gate). What the detectors miss reaches the model: this row accepts that residual for this prompt only. Optional at every level: the platform's switch, the school's own switch (off by default), and the staff member's choice to ask. **Narrowly scoped (owner, 2026-11-08):** for a limited pilot only; no school may have it switched on until the provider, privacy, legal and consent work is complete, the evaluations pass, and the owner has selected the pilot schools (`docs/reviews/agentic-f16-f17-approval-brief.md`). |

Two rules bind every prompt on this list, and they are what make membership
survivable:

1. **The transcribed data is never retained by the model path beyond the
   single request.** No storage object, no queue payload, no cache. See D3 in
   the module doc.
2. **The extraction never writes to a student record without explicit human
   confirmation.** Same gate as D15's report comments.

**How rule 1 applies to `help-assistant`, the only conversational prompt on
this list** (approved 2026-11-08). "The single request" is one request to the
conversation API. The conversation is held only in the staff member's browser
memory (never browser storage), cleared on sign-out, on any change of account
or school, and after 15 minutes without activity, and resent with each
request. The server keeps it only while handling that request, re-checks all
of it with the detectors, stores no question or reply text, and puts it in no
queue, cache, log, error report or analytics event. No prompt caching covers
it. The model provider receives it on each request, under its API data terms.
Rule 2 holds as written, with this clarification (2026-11-08): the assistant
cannot modify school operational records. Usage, security and execution
metadata are still recorded, without question or reply text.

**This is an allowlist of prompt names, deliberately — not a new
category.** The distinction is load-bearing: a category ("transcription
features", "onboarding features") is something a future prompt could argue
itself into during review. A named list cannot be joined by accident — adding
a second row is a visible edit to this file, and the eval suite pins the list
so an unlisted prompt carrying PII fails CI rather than shipping. If a future
feature needs this, it earns its own row and its own sign-off. Do not
generalise this table into a rule.

**`AIInteractionLog` (`ai_interaction_logs`, shipped Phase 1 / Slice 12) vs
`AIGeneration` (`ai_generations`, not yet built — Phase 5) are deliberately
two different tables, not a naming drift to reconcile** (resolved 2026-07-26,
closing the blocker tracked in `docs/deferred.md`). `AIInteractionLog` is a
session/interaction **content** record — `sessionRef` groups rows into a
conversation or feature-level interaction, `studentId` is nullable
(teacher-driven sessions have no student), `payload` is a loose, PII-free
JSON envelope. `AIGeneration` is the per-call **cost/compliance ledger** the
hard rule above mandates — one flat, typed row per `claudeClient.messages.create`
call (model, prompt name + version, token counts, latency, cost, success/
error), shaped for the budget-enforcement query that rule requires, not for
holding conversation content. A single tutor session (one `AIInteractionLog`
group) will span multiple underlying calls, each logged separately to
`ai_generations`. Do not rename or merge one into the other. `AIGeneration`'s
exact schema — including the cost-estimate currency/unit decision — is still
owned by Phase 5's own plan-first; see `docs/deferred.md` for the draft.

### Invoice assistant task (2026-11-08)

`billing-run-planner@1` (`docs/modules/assistant-billing.md`) is NOT on the
PII allowlist. Its user message is a fixed task sentence; its two read tools
return counts only. The original staff request, record IDs, school-entered
labels, student identities and financial figures never reach the model. The
server resolves class scope locally and requires clarification for unsupported
instructions. Explicit human approval is a separate, permission-checked endpoint
using the existing invoice service. `assistant-billing` is off by default; no
pilot or legal decision is implied by the implementation. Do not reuse the
help-assistant exception for this task or broaden it into general write access.

### Reviewed student intake (2026-11-09)

`docs/modules/student-intake-proposals.md`. Prepare, review, then confirm a batch
of up to 200 students through a server-owned `workflow_proposals` row. **No
model call**, and it is NOT on the PII allowlist: student rows never reach a
model, and the help-assistant exception does not cover them. Confirm recomputes
the preview's fingerprint inside the write transaction. The students, their
enrolments, the audit rows and the COMPLETED marker commit together, so a retry
returns the outcome instead of writing twice. Row data is cleared on completion
or expiry; nothing sends invitations or notifications. `student-intake` is off
by default. Do not register it as an assistant tool without its own decision.

### Fee reminder campaigns (2026-11-09)

`docs/modules/reminder-campaigns.md`. A reviewed selection of debtors becomes a
campaign with a journal (`reminder_campaign_sends`) of planned sends, using
the existing fee-reminder templates and rails. **No model call**; not on the
PII allowlist. Each send is claimed and committed before the provider call; a
claim whose answer is lost becomes UNKNOWN and is **never retried
automatically**. Do not add automatic retries of UNKNOWN sends, and do not
claim exactly-once delivery: provider idempotency has not been verified. The
journal stores ids and states only, never contacts, text or amounts.
`reminder-campaigns` is off by default and gates the reviewed flow only.
Since 2026-12-18 (owner-approved) `POST /finance/debtors/remind` also queues
through the same journal as an `origin=LEGACY_REMIND` campaign and answers
with queued counts and skip reasons, never "sent"; it is not behind the
switch, keeps `finance.debtors.remind` alone, includes payment plans, has no
quiet-hours hold or SMS price re-approval, and dedupes a student already
journalled inside the window (`REMINDER_DEDUPE_WINDOW_MINUTES`) so a second
click cannot text a family twice. Do not reintroduce a synchronous send path
for fee reminders, and do not put the legacy endpoint behind the switch
without the owner's word: that would stop the standing reminder button for
every school with the switch off.
### Reviewed student corrections (2026-11-09)

`docs/modules/student-corrections.md`. Batch corrections to existing students'
first, middle and last name, date of birth, gender and email only, through a
`workflow_proposals` row (kind `student-correction`). **No model call**; not
on the PII allowlist. Records are found by id, never by name. Confirm locks
the affected students, recomputes the before/after fingerprint and writes
every update, its value-free audit and the COMPLETED marker in one
transaction. Do not widen the field list (admission numbers, status,
enrolment, guardians, credentials, health, behaviour, grades, money, deletion
keep their own paths). `student-corrections` is off by default.

### SchoolKit Assistant workspace (2026-11-09)

`docs/modules/assistant-workspace.md`. One staff panel over the four reviewed
workflows above (invoices, reminder campaigns, intake, corrections) plus guide
search. **No model call**; NOT on the PII allowlist, and the `help-assistant`
exception does not cover it. Requests are routed by the deterministic
`routeAssistantRequest` in the browser; only structural hints prefill
controls, and every write still needs the workflow's own server preview and
explicit approval. The conversation lives in browser memory only (never
storage, URLs, analytics or error reports). `capabilities.modelRouting` is
hard-wired unavailable: a model-backed router needs its own allowlist row and
sign-off, or a design that never sends request text. `assistant-workspace` is
off by default.

**Model orchestration (2026-11-09), BUILT BUT NOT APPROVED.** The
`assistant-orchestrator` prompt (`docs/modules/assistant-workspace.md`,
"Model orchestration") runs one budgeted, ledgered tool turn per request. It
is **NOT on the PII allowlist above**. Staff-typed operational text can carry
personal data the detectors miss, so it needs its own row and sign-off; the
proposed wording is in the module doc, for the owner. Until then:
- `ASSISTANT_ORCHESTRATOR_APPROVAL` stays `"pending"`. Since 2026-11-22 it is
  the LIVE release's `live.allowlist-row` check rather than the whole runtime
  gate (see "AI governance" below), so no school holding real records can use
  the prompt in production;
- the `assistant-model-routing` switch is off for every school;
- the evals pin both.

What it may never do, approved or not:
- **No approval tool.** Tools may read or PREPARE a reviewable preview, and the
  registry refuses any tool named like an approval or an execution; approval
  stays the person's control on the server's preview.
- **Labels and counts only.** Tools return labels and counts, never names,
  contacts, money or ids.
- **Detectors first.** Every message passes the per-school detectors, every
  turn, before the model. Roster names are replaced by opaque markers first
  (named student lookup); the server resolves them, and names and records go
  to the browser only.
- **Nothing stored.** No conversation text is stored.

Do not reuse the help-assistant exception for it.

**Controlled activation (owner, 2026-11-10).** The platform admin alone
switches the Assistant on or off, per school, through the audited
`PATCH …/features`; it is off by default, including for new schools, and a
school cannot switch it on. This approves who holds the switch, not any
data-processing term. `GET /platform-admin/schools/:schoolId/assistant`
reports each switch and whether it is actually working, with every blocker;
never show a switch as "AI enabled" while a blocker remains. In production,
switching `assistant-model-routing` on is refused unless the release for that
school's data scope is authorised. Do not add a school-side control, a
default-on, or a bypass of the release for a "test" school: a test school is a
FICTIONAL school under the FICTIONAL release (below). Steps:
`docs/runbooks/assistant-activation.md`.

**AI governance (2026-11-22), `docs/modules/assistant-ai-governance.md`.**
Model calls for a school need all three, read on every turn with no cache:
1. **The release for the school's data scope** (`FICTIONAL` or `LIVE`,
   `schools.ai_data_classification`, set by the platform admin only and only
   while the school holds no student or guardian records). The requirements
   are code (`packages/ai/src/release/ai-release-requirements.ts`). An
   engineering check is `verified` only with a spec that names it in a test
   title (`[release-check:<id>]`), and `ai-release-requirements.spec.ts`
   enforces that. Attestations are facts only a person can confirm, recorded
   by the platform admin through the audited API, never in code. Authorising
   needs every requirement met; revoking is the immediate kill switch. The
   LIVE release includes `live.allowlist-row` (AO-1 above), so it stays
   blocked until the owner's row is added. Never mark a check verified
   without its test, and never record an attestation in code or a migration.
2. **The school's switch**, set only by the platform admin.
3. **The school owner's acceptance of the current AI terms**
   (`SCHOOL_AI_TERMS_VERSION` in `packages/types/src/assistant/governance.ts`;
   versioned and hashed like the consent rule). Accepting never activates
   anything; withdrawing stops the next turn and ends voice sessions.

Enforced in production always, elsewhere only with `AI_RELEASE_ENFORCEMENT=on`.
Before any provider: roster names become markers; the school's actual
names, admission numbers, emails and phone numbers are matched by value
(`provider-egress-guard.ts`) in messages, tool results, the outgoing history
and speech text; and Sentry drops every `/assistant/` request body. Do not
weaken any of these to make a pilot work. The evidence-based report is
`docs/security/assistant-ai-security-report.md`.

### SchoolKit Assistant voice (2026-11-21), BUILT BUT NOT APPROVED

`docs/modules/assistant-voice.md`. Realtime voice is a second interface to the
SAME assistant: the browser streams audio over WebRTC to a speech provider in a
**transcription-only** session (a per-session credential the API mints for under
a minute), and each final transcript goes through
`AssistantOrchestratorService.turn` unchanged. The provider never reasons or
calls a tool. It has **no tool, prompt or approval of its own**: a spoken "yes"
or "approve it" is answered with "tap Approve on the card" and calls no model,
and the speech endpoint speaks only text the server wrote for that turn
(HMAC-bound). `assistant_voice_sessions` holds ids, counts and billed seconds
only, never audio, transcripts, replies or credentials.

Audio reaches the speech provider before any detector, so voice needs its own
CLAUDE.md row (proposed wording in the module doc) and the orchestrator's row
first. Until then:
- `ASSISTANT_VOICE_APPROVAL` stays `"pending"`, and the API refuses voice in
  production and refuses switching `assistant-voice` on there;
- the `assistant-voice` switch is off for every school;
- the evals pin the constant.

Do not add a voice-only tool, a spoken approval, a speech endpoint that accepts
client text without the server's token, or a browser `SpeechRecognition`
fallback. Cost controls (monthly seconds reserved at start, per-school
concurrency, idle and maximum length, per-session reconnect and speech caps)
are in the module doc; do not remove one to make a demo work.

### Git

- Never commit to `main`. Every change goes through a PR (bundled — see Git conventions).
- Never commit `.env`, `.env.*`, secrets, `dist/`, `.next/`, `node_modules/`, or generated Prisma client.
- `.env.example` is committed and stays in sync with required keys.

## Coding patterns

### Prisma column types in raw SQL

When writing raw SQL (migrations with SECURITY DEFINER functions, custom queries via `$queryRaw`):
- Prisma `String @id` → PostgreSQL `TEXT`, not `uuid`
- Prisma `DateTime` → `TIMESTAMP(3)` (3-digit ms precision; matches Prisma's default)
- Prisma `DateTime @db.Date` → PostgreSQL `DATE` (no time-of-day) — use this for calendar dates: academic year start/end, term start/end, student `dateOfBirth`, enrollment `enrolledAt`-as-date, etc. Reserve plain `DateTime` for true moments (`createdAt`, `updatedAt`, `acceptedAt`, `withdrawnAt`-as-event). The semantic difference matters because `DATE` doesn't store a timezone and avoids the "midnight in which zone?" trap when an admin in Lagos sets "term ends 2026-07-31" — the row stores the date, full stop. Convention established in Phase 1 / Slice 1 (2026-05-22); subsequent Phase 1 slices follow.
- **Time of day** (a wall-clock time with no date: a bell period's start/end) → Prisma `Int`, PostgreSQL `INTEGER`, **minutes since midnight in the school's wall-clock time** (`490` = 08:10), with a `CHECK (0 <= start < end <= 1440)`. **Not** `@db.Time`: Prisma maps `TIME` to a JavaScript `Date` pinned to 1970-01-01, which serialises with a `Z` and reintroduces the "midnight in which zone?" trap the `DATE` rule above exists to avoid. Integer minutes are zone-free, ordered and checkable in SQL; format once, at display (`formatMinuteOfDay` in `@school-kit/types`). Weekdays alongside them are ISO (1 = Monday … 7 = Sunday) and are derived from a date only via `isoWeekday`. Convention established in Phase 8 / CP3 (2026-09-14, `docs/modules/phase-8.md` §17 D27).
- Prisma `Boolean` → `BOOLEAN`
- Prisma `Int` → `INTEGER`
- Prisma `Json` → `JSONB`

If you need a uuid column specifically, declare it in Prisma as `String @id @db.Uuid`. Check `prisma migrate dev --create-only` and inspect the generated SQL before assuming.

### package.json `exports` maps are exhaustive

When adding an `exports` map to a shared package (`packages/config`, etc.), 
list every export the package needs to provide — not just the new ones. 
Exports maps are exhaustive: any path NOT listed becomes inaccessible 
to consumers. Symptoms include tsconfig `extends` silently falling back 
to TypeScript's defaults (producing misleading errors about 
esModuleInterop and similar). Always verify with `pnpm typecheck` 
after touching exports maps.

### SECURITY DEFINER functions — index

SECURITY DEFINER SQL functions bypass RLS by running with the privileges of the function owner (the migration role, `school_kit`). They are the only legitimate escape hatch from FORCE RLS for the runtime role (`app_user`), so they are load-bearing security primitives — treat every one as you would a piece of auth code, not as a generic helper.

Discipline for every function in this category:

1. Owned by the migration role; runtime role has EXECUTE only (PUBLIC revoked).
2. `SET search_path = public, pg_temp` pinned in the function body.
3. Returns scalars / opaque ids only — never a full row, never PII the caller didn't supply.
4. Has a header comment in the migration explaining (a) **why** SECURITY DEFINER is needed, (b) what fields it returns, and (c) what fields are **deliberately NOT** returned.
5. Added to the inventory below in the same PR that introduces it.

| Function | Migration | Purpose | Deliberately omits |
|---|---|---|---|
| `messaging_resolve_termii_school(account, reference)` | `20270106120000_shared_termii_routing` | Finds a single tenant by exact authenticated provider account and SMS reference before applying that tenant’s RLS. Ambiguous references return no match. | Contacts, content, credentials, financial data, and delivery IDs. |
| `auth_check_signup_uniqueness(email, phone)` | `20260515000000_add_signup_uniqueness_function` | Distinguishes `EMAIL_TAKEN` vs `PHONE_TAKEN` at signup (FORCE RLS strips P2002 target). | Row ids, names, school_id — returns only two booleans. |
| `auth_resolve_session(token_hash)` | `20260516000000_add_auth_lookup_functions`; return shape extended `20261007120000_platform_admin_school_lifecycle` | AuthGuard session lookup pre-tenant; resolves bearer token to `{ session_id, user_id, school_id, expires_at, user_is_active, school_suspended, session_revoked_at }`. `school_suspended` (2026-10-07) is the platform-admin suspension of the whole school, returned beside the person's own signal so the guard can answer `SCHOOL_SUSPENDED`. | `password_hash`, email/phone/names, roles/permissions. |
| `auth_lookup_user_for_login(email)` | `20260516000000_add_auth_lookup_functions` | Login service user lookup pre-tenant; returns `{ user_id, school_id, password_hash, is_active, access_version }`. | phone, names, role grants, session rows. |
| `auth_resolve_invitation_by_token_hash(token_hash)` | `20260517000000_invitation_names_and_lookup` | Public invitation endpoints (GET /invitations/:token, POST /invitations/:token/accept) resolve a token hash to `{ invitation_id, school_id, email, role_key, first_name, last_name, invited_by, expires_at, accepted_at }` before withTenant() can apply. | `token_hash`, `phone`, `created_at` — caller already has the token; phone is Phase-4 territory; created_at is read tenant-scoped from the pending-invitations list. |
| `create_audit_log_partition(p_year, p_month)` | `20260628000000_phase_3_slice_3_audit_partitioning` | Called by `PartitionService` at startup and on the monthly cron; creates the named monthly child partition of `audit_logs`. `app_user` cannot `CREATE TABLE` directly; this runs as `school_kit`. | Returns VOID. Table name derived from integer arithmetic only; quoted via `%I` in the function body — no caller input reaches the DDL string. |
| `encrypt_bvn(p_bvn_plaintext)` | `20260708010000_phase_3_slice_12_bvn_encryption_functions` | Wraps `pgp_sym_encrypt` for staff BVN capture (`BvnService.captureBvn`). `pgp_sym_encrypt`/`pgp_sym_decrypt` have EXECUTE revoked from PUBLIC in the same migration, so this is the only path to producing BVN ciphertext. Pure crypto primitive — no table access, no school_id/user_id params; the row UPDATE stays ordinary `app_user` SQL under `withTenant`/RLS. | Nothing beyond the ciphertext — there is no row here. |
| `decrypt_bvn(p_bvn_encrypted)` | `20260708010000_phase_3_slice_12_bvn_encryption_functions` | Wraps `pgp_sym_decrypt` for `BvnService.revealBvn`. Same PUBLIC-revoked pgcrypto primitive as above. | Nothing beyond the plaintext BVN string — the service layer (not this function) is responsible for auditing every call and never logging the return value. |
| `auth_resolve_guardian_session(token_hash)` | `20260716000000_phase_4_slice_2_guardian_auth`; return shape extended `20261002120000_guardian_portal_deactivation`, again `20261007120000_platform_admin_school_lifecycle` | Portal AuthGuard-equivalent session lookup pre-tenant; resolves bearer token to `{ session_id, guardian_id, school_id, expires_at, portal_enabled, school_suspended }` (`school_suspended` added 2026-10-07, as for staff). `portal_enabled` (`portal_disabled_at IS NULL`, added 2026-10-02) is the guardian's revocation signal, re-read per request — the school's switch for a parent's portal access. RETURNED rather than filtered in the `WHERE`, like staff `user_is_active`, so the guard can answer `USER_INACTIVE` ("contact the school") instead of an `INVALID_SESSION` that would send the parent to a sign-in that cannot work. Same name as the student resolver's `portal_enabled`, because it is the same idea. | `password_hash`, email/phone/names, and `portal_disabled_at` itself (the guard needs the boolean; the date is admin-facing, read under RLS). `guardian_sessions` has no `school_id` column (mirrors staff `sessions`); `school_id` comes from the join to `guardians`. |
| `auth_lookup_guardians_for_login(email)` | `20260716000000_phase_4_slice_2_guardian_auth` | **Multi-row**, unlike every other lookup function in this table. `Guardian.email` is unique only per-school (Decision C), so the same email can match guardians at multiple schools; the login service tries `argon2.verify` against each returned `password_hash` in turn (interim strategy, option ii, approved 2026-07-16 — see `docs/modules/phase-4.md` slice 2 plan-first). Returns `{ guardian_id, school_id, password_hash }` per match. Since 2026-10-02 (`20261002120000_guardian_portal_deactivation`, `WHERE` only — return shape unchanged) a guardian whose portal access the school switched off is excluded **in SQL**: left in, it would still take part in the password loop and could turn a parent's sign-in at their other school into `AMBIGUOUS_GUARDIAN_ACCOUNT`; absent, it fails exactly like a wrong password, the staff rule. | phone, names, `email_verified` (redundant — always true whenever `password_hash` is set). |
| `auth_resolve_guardian_invitation_by_token_hash(token_hash)` | `20260716000000_phase_4_slice_2_guardian_auth`; `WHERE` clause extended `20260916120000_guardian_invitation_revoke` | Public guardian portal invitation-accept endpoints resolve a token hash to `{ invitation_id, school_id, guardian_id, first_name, last_name, email, invited_by, expires_at, accepted_at }` before `withTenant()` can apply. Since 2026-09-16 a **revoked** invitation (`revoked_at IS NOT NULL`, stamped by an admin's revoke or by a resend) returns no row, filtered in the function's own `WHERE` — the same treatment `auth_resolve_student_invitation` gives liveness, so a link already in a parent's inbox is dead as a property of the function rather than a check each caller must remember. `accepted_at`/`expires_at` stay in the return shape so the accept page can still say "already used" versus "expired". Unlike the staff equivalent, contact fields are read via a join to `guardians` — `guardian_invitations` stores no redundant copies (Decision: option b, new parallel table, not a reuse of `invitations`). | `token_hash`, `phone`, `created_at`. |
| `auth_lookup_user_for_password_reset(email)` | `20260724000000_password_reset_tokens` | `POST /auth/forgot-password` looks up a user by email pre-tenant to `{ user_id, school_id, is_active }`. Deliberately separate from `auth_lookup_user_for_login` even though both key off email — that function returns `password_hash`, which forgot-password has no reason to ever hold. | `password_hash`, phone, names. |
| `auth_resolve_password_reset_token(token_hash)` | `20260724000000_password_reset_tokens` | `POST /auth/reset-password` resolves a token hash to `{ reset_id, user_id, school_id, expires_at, used_at }` before `withTenant()` can apply — same chicken-and-egg problem as invitation accept. | `token_hash`, email, names — the reset form has nothing to pre-fill. |
| `platform_admin_resolve_session(token_hash)` | `20260802000000_platform_admin`; return shape extended `20261002120000_guardian_portal_deactivation` | PlatformAdminGuard's session lookup. Deliberately reuses the same `sessions` table every staff session lives in — the security boundary is the returned `is_platform_admin` column, re-read from `users` on every request, not a separate credential system. Returns `user_is_active` since 2026-10-02: before it, a staff account switched off with `is_active = false` kept its cross-tenant platform access, because this guard never read the column. The guard now refuses it with a 401 `USER_INACTIVE`, ahead of the 403 for a live non-admin session. | `school_id` (platform-admin identity is cross-tenant by definition), `password_hash`, email/phone/names. |
| `platform_admin_list_schools()` | `20260802000000_platform_admin`; return shape extended `20260807000000_platform_admin_school_provisioning`, again `20260809000000_add_school_early_access_granted_at`, again `20260814000000_platform_admin_ai_toggle`, again `20260825120000_platform_admin_staff_mobile_visibility`, again `20261006120000_platform_admin_roster_slug_budget_owner`, again `20261007120000_platform_admin_school_lifecycle`, again `20261013120000_smart_import_switch`, again `20261013130000_school_plans`, again `20261014120000_school_sms_sender`, again `20261203120000_school_feature_switches`, and again `20270302120000_school_internal_test_school` | Cross-tenant school roster for the platform-admin dashboard: `{ school_id, name, slug, created_at, is_active, student_count, staff_count, has_owner, owner_invite_pending, owner_invite_expires_at, early_access_granted_at, ai_enabled, ai_monthly_token_budget, staff_mobile_enabled, suspended_at, smart_import_enabled, plan, student_cap_override, students_on_roll, sms_sender_id, sms_sender_status, feature_switches, is_internal_test_school }` (`is_internal_test_school` added 2026-11-28, the read for `PATCH …/internal-test`, `docs/technical-seo.md`: the operator-set classification of SchoolKit's own test/demo/QA tenancies behind `schoolSearchEligibility` (operator-only, reason required and audited, never auto-classified from slug or `ai_data_classification`; maintainer amendment 2026-12-13), surfaced so the flag is not a blind write; it clears the omissions column on the same test as `staff_mobile_enabled` — platform status about the tenancy, set by the operator, never the school's own configuration. `feature_switches` added 2026-11-06, the read for `PATCH …/features`, `docs/modules/feature-switches.md`: operator-set status about the tenancy, like `ai_enabled`; the SMS pair added 2026-10-11, the read for `PATCH …/sms-sender`, `docs/modules/school-identity.md` slice 2; plan, student_cap_override and students_on_roll added 2026-10-11 for plans, `docs/modules/plans.md`; `smart_import_enabled` added 2026-10-11, Smart Student Import's own per-school switch; `suspended_at` added 2026-10-07 — operator-set status about the tenancy, and the read for `POST …/suspend`). Aggregate counts only. **2026-10-06 revisited the omissions column explicitly** (`docs/modules/platform-admin.md` D1, D2, D4): `slug` came in because two schools share a name and this is the list an operator picks from before a write (slugs are public — students type one to sign in); `ai_monthly_token_budget` came in because `PATCH …/ai-budget` now writes it, and a write with no read is the blind-write gap; `has_owner` is a boolean about the tenancy that lets the dashboard offer an owner-invitation resend after the invitation has expired. `staff_mobile_enabled` (added 2026-08-25) is the per-school staff mobile rollout gate, surfaced for the same reason `ai_enabled` was — so `PATCH /platform-admin/schools/:schoolId/staff-mobile` is not a blind write — and clearing the omissions column on the same test: operator-set platform status about the tenancy, not the school's own configuration. Worth recording WHY it could not wait: the enable direction had an accidental substitute proof, since a successful staff mobile login is impossible while the flag is false (it is re-read at both password acceptance and challenge completion, returning `403 STAFF_MOBILE_DISABLED`), but a DISABLE had none — "nobody logged in" is not an observation, so a failed disable was indistinguishable from a successful one. A kill switch verifiable only in the direction that GRANTS access is the wrong way round. The dashboard renders this column read-only, deliberately unlike the AI toggle beside it: enablement runs through the one-school rollout rail (dry run plus an exactly-matching `--confirm-school-id`), and a one-click row toggle would quietly undo that friction. `ai_enabled` (added 2026-08-14) is the per-school AI kill switch, surfaced so `PATCH /platform-admin/schools/:schoolId/ai` isn't a blind write; it clears the omissions column on the same reasoning as `early_access_granted_at` — platform status about the tenancy, set by the operator, not the school's own configuration. `ai_monthly_token_budget` and `parent_summary_enabled` deliberately stay out: the first is spend configuration, the second is the school's own opt-in. The two `owner_invite_*` columns (added 2026-08-07) surface whether a school was provisioned via `POST /platform-admin/schools` and hasn't been accepted yet — deliberately not a new `SchoolStatus` value; see that PR's plan-first note. `early_access_granted_at` (added 2026-08-09) is a pure marker for future paid-tier grandfathering — nothing reads it to make a decision; it is commercial *status about the tenancy* (same category as `is_active`/`owner_invite_pending`), not the school's own financial configuration, which is why it doesn't breach the omissions column. | address, phone, email, primaryColor, logoUrl, onboardingStep, ndprConsent, Paystack fields, `parent_summary_enabled` — none of this is "basic metadata"; the school's own financial/config detail is out of this surface's scope. (`slug` and `ai_monthly_token_budget` were in this column until 2026-10-06 — see the purpose column.) |
| `platform_admin_list_users(school_id?)` | `20260802000000_platform_admin` | Cross-tenant (or single-school, when `p_school_id` is given) staff-account roster: `{ user_id, school_id, first_name, last_name, role_names, created_at, last_login_at, is_active }`. | email, phone, `password_hash`, totp*/bvn* fields, and — deliberately — `is_platform_admin` itself, so this read surface can't double as a way to enumerate who else holds platform-admin access. |
| `platform_admin_check_owner_email_available(email)` | `20260807000000_platform_admin_school_provisioning` | Pre-write availability check for `POST /platform-admin/schools` (school provisioning — the surface's first write). Returns `{ is_available, reason }`, checking both `users.email` (global uniqueness) and any live `owner`-role `invitations` row for that email across all schools. | Row ids, names, school_id — returns only a boolean and a discriminator string. |
| `platform_admin_list_paystack_setup_requests()` | `20260815000000_paystack_assisted_setup` | The platform operator's cross-tenant queue of schools awaiting a Paystack subaccount: `{ request_id, school_id, school_name, business_name, status, submitted_at, contact_name }`. Cross-tenant by definition ("every pending request, all schools") against a FORCE-RLS table whose policy keys off a single-school GUC — same constraint as the two list functions above. `business_name`/`contact_name` are not omission violations: the first is the school's own trading name shown to parents at Paystack checkout, the second identifies who to call; both are what make a row recognisable at a glance. | `account_number`, `bank_name`, `account_name`, `contact_email`, `contact_phone` — every banking/contact field. This list renders on page load for every pending request whether or not the operator is acting on one, so account numbers here would spread through logs, browser memory, and anything on screen on every visit. Revealing them is a separate, individually-audited call (`paystack-setup.reveal`) that runs under an ordinary GUC — **deliberately not a second SECURITY DEFINER function**, since once this list resolves a `school_id` a tenant exists and RLS governs the read normally. Mirrors `BvnService.revealBvn`. |
| `auth_resolve_student_session(token_hash)` | `20260815120000_phase_6_slice_3_student_portal_auth`; return shape extended `20261007120000_platform_admin_school_lifecycle` | StudentAuthGuard's session lookup — the third principal (staff, guardian, student). Resolves a bearer token to `{ session_id, student_id, school_id, expires_at, student_status, portal_enabled, school_suspended }` (`school_suspended` added 2026-10-07 — the third authority, the PLATFORM's, beside the school's and the guardian's). Returns **two** authority signals, deliberately: `student_status` is the SCHOOL's judgement about enrolment, `portal_enabled` (`password_hash IS NOT NULL`) is the GUARDIAN's about credentials. Neither subsumes the other — a parent switching off their child's account must not alter enrolment, and a school withdrawal must not depend on a parent acting. The guard refuses on either, which also makes guardian deactivation authoritative even if the session-row DELETE did not take effect. | `password_hash` itself (only the derived boolean leaves the DB); first/last name, DOB, photo, address, phone, email, blood group, medical notes, admission number. The guard runs pre-tenant and attaches its result to the request — this is the most PII-dense row in the schema and almost none of it is the guard's business. |
| `auth_lookup_student_for_login(school_slug, admission_number)` | `20260815120000_phase_6_slice_3_student_portal_auth` | Student login's pre-tenant lookup. Both `schools` and `students` must be read before a tenant is known: the caller supplies a school SLUG, so even the GUC's value is one of the things this resolves. **Single-row by construction** — `schools.slug` is globally unique and `students` carries `UNIQUE(school_id, admission_number)`. Deliberately does NOT copy `auth_lookup_guardians_for_login`'s multi-row shape or its argon2-verify loop: that exists only because `Guardian.email` is per-school unique, is documented as interim, and students cannot reproduce the ambiguity. Returns `{ student_id, school_id, password_hash, student_status, activated_at }`; `activated_at` is for AUDIT ONLY and must never change the response, since a divergent message is the enumeration leak this surface is most exposed to. | Names, DOB, contact details, medical notes — a login attempt is UNAUTHENTICATED, and admission numbers are sequential while school slugs are public, so returning PII here would hand it to anyone who can guess. Also the school's name/branding: nothing pre-auth needs it, and it would confirm a slug exists. |
| `auth_resolve_student_invitation(token_hash)` | `20260815120000_phase_6_slice_3_student_portal_auth`; return shape extended `20260831120000_student_password_recovery` | Resolves the single-use portal invitation a GUARDIAN issues for their child, for the two public endpoints a child hits before holding any credential. **Liveness is enforced in SQL, not in the service**: the WHERE clause requires `accepted_at IS NULL AND revoked_at IS NULL`, which is the enforcement point for both of D26's guarantees — single-use (an already-accepted token, e.g. a forwarded screenshot, resolves to nothing) and burnable (deactivation stamps `revoked_at` and this function stops returning it in the same transaction). In the service layer a future second caller could forget it, and "single-use" would become a convention rather than a property. Expiry is deliberately NOT in the WHERE clause — `expires_at` is returned so the caller can distinguish EXPIRED from INVALID, matching every other resolver here. `purpose` (added 2026-08-31) is the one field this function returns that is not about liveness or identity: it discriminates a first ACTIVATION from a guardian-mediated PASSWORD_RESET so the acceptance transaction can write the correct audit action. It is safe to return pre-auth for the same reason `expires_at` is — it describes the token the caller already holds, not the child it belongs to. | `token_hash` (the caller holds it); `issued_by`; `accepted_at`/`revoked_at` (never non-NULL in a returned row). And **the student's name** — the sharpest omission here: the accept page would read better as "Set a password for Adaeze", but this endpoint is public and takes an attacker-supplied token, so a name turns a leaked or brute-forced token into a disclosure of which child it belongs to. The page says "your password"; the child knows who they are. |
| `auth_lookup_guardians_for_password_reset(email)` | `20260827000000_guardian_password_reset` | `POST /portal/forgot-password`'s pre-tenant lookup. **Multi-row**, like `auth_lookup_guardians_for_login` and for the same root cause (`Guardian.email` is unique only per school, Decision C) — but for a sharper reason: login disambiguates candidates by verifying the supplied password against each, and forgot-password has **no secret to disambiguate with**, so it must not try. Returns `{ guardian_id, school_id, school_name }` per portal-enabled match; the caller issues one token per account and mails each separately with its school named. Filters `password_hash IS NOT NULL` **in SQL, not in the service** — a guardian who was never invited (or whose access was revoked by clearing the hash) must not be able to obtain a password through recovery, which would make this an activation backdoor around the invitation flow. Since 2026-10-02 it also filters `portal_disabled_at IS NULL` (`WHERE` only), for the mirror-image reason: recovery must not become a REactivation backdoor around the school's decision to switch a parent off. | `password_hash` — the whole reason this is separate from `auth_lookup_guardians_for_login` rather than a reuse of it, exactly as `auth_lookup_user_for_password_reset` is kept apart from `auth_lookup_user_for_login`. Also names, phone, `email_verified`. |
| `auth_resolve_guardian_password_reset_token(token_hash)` | `20260827000000_guardian_password_reset` | `POST /portal/reset-password` resolves a token hash to `{ reset_id, guardian_id, school_id, expires_at, used_at }` before `withTenant()` can apply. Liveness is deliberately NOT in the `WHERE` clause (unlike `auth_resolve_student_invitation`): both `used_at` and `expires_at` are returned so the service can distinguish "already used" from "expired" — different, actionable messages. Single-use is still enforced atomically at the UPDATE, never by trusting this read. | `token_hash` (the caller holds it), and — the sharpest omission — the guardian's **name and email**. This endpoint is public and takes an attacker-supplied token; returning contact details would turn a leaked or brute-forced token into a disclosure of whose account it opens. Same reasoning as `auth_resolve_student_invitation`. |
| `auth_resolve_web_handoff_token(token_hash)` | `20260923140000_web_handoff_tokens` | `POST /auth/web-handoff/exchange` resolves the single-use, 60-second token the APP minted so a browser can trade it for a session of its own — pre-tenant, because the browser arrives with a token and no school. Returns `{ handoff_id, user_id, school_id, session_id, expires_at, used_at }`. Liveness is deliberately NOT in the `WHERE`: `used_at`/`expires_at` are returned so the caller can tell the cases apart, and single-use is enforced atomically at the UPDATE, never by trusting this read (same shape as `auth_resolve_guardian_password_reset_token`). | `token_hash` (the caller holds it), and **anything about the person** — no name, no email, no role. This endpoint is PUBLIC and takes an attacker-supplied token; a name would turn a guessed token into a disclosure of whose account it opens. |

**SECURITY DEFINER inventory audit (Phase 3 / Slice 12, 2026-07-08):** reviewed
all 5 pre-existing functions for consolidation when the count crossed the
"past 5" trigger. **Decision: keep all 5 as-is, no consolidation.** Each has a
deliberately narrow, non-overlapping return shape tailored to one caller
(`auth_lookup_user_for_login` returns `password_hash`, which the other three
auth functions correctly never see; `create_audit_log_partition` is a
different domain — DDL, not an RLS pre-tenant lookup). Merging any of them
would either widen a return row beyond what its caller needs or require a
branching "which entity type" argument — both weaken the "returns scalars
only, narrow to the one caller's need" discipline this table exists to
enforce. A dedicated `auth_service` schema/role (the other option
`docs/deferred.md` floated) was also rejected for this PR: it touches every
existing call site in the login/session path, unacceptable blast radius for a
refactor that isn't required to reduce count, only to review it.

The refactor actually delivered: **`apps/api/src/__tests__/security-definer-inventory.spec.ts`**
is a mechanical conformance gate, run on every CI pass, that queries `pg_proc`
for every function with `prosecdef = true` and asserts each one (a) appears in
the spec's `SECURITY_DEFINER_FUNCTIONS` constant — the single source of truth
this table and the spec both point at, so a new SD function added without
updating both fails loudly; (b) is owned by `school_kit`; (c) has
`search_path=public, pg_temp` pinned; (d) has EXECUTE revoked from `PUBLIC`
and granted to `app_user`. This replaces "if it grows past 5, refactor" — a
human-memory threshold — with a standing gate that holds at any count.
Table-review cadence: revisit this table's shape every +3 functions; the
conformance spec itself never needs a count bump.

**Phase 4 / Slice 2 (2026-07-16):** added three functions for guardian portal
auth (`auth_resolve_guardian_session`, `auth_lookup_guardians_for_login`,
`auth_resolve_invitation_by_token_hash`'s guardian equivalent) — count moves
7 → 10, crossing the "+3" cadence trigger set at the Slice 12 audit (due at
8). The shape review itself has not been done yet — flagged as due, not
completed, in this PR. `auth_lookup_guardians_for_login` is also a shape
outlier worth specific attention at that review: it's the only function in
this table that returns multiple rows rather than zero-or-one, a direct
consequence of Decision C's per-school (not global) email uniqueness for
guardians. Documented as an interim strategy — see its own row above and the
migration's header comment — pending a real fix (e.g. a school selector in
the portal login flow) at a later slice.

**Phase 0 gap closed (2026-07-24):** added two functions closing out the
forgot/reset-password flow that Phase 0 specced but never built
(`auth_lookup_user_for_password_reset`, `auth_resolve_password_reset_token`)
— count moves 10 → 12, further past the "+3" cadence trigger that was
already flagged as due at 8 during Phase 4/Slice 2 and still hasn't
happened. Still not done by this PR either — flagged again, not resolved.
Both new functions follow the narrow-single-caller discipline the Slice 12
audit settled on: neither reuses `auth_lookup_user_for_login`'s wider
`password_hash`-bearing return shape, even though the lookup key (email) is
the same.

**Platform super-admin (2026-08-02):** added three functions for the new
internal, read-only, cross-tenant admin surface — count moves 12 → 15,
further past the "+3" cadence trigger set at the Slice 12 audit (due at 8,
already flagged again at 12, still not done by this PR either). This PR's
three functions follow the narrow-single-caller discipline directly:
`platform_admin_resolve_session` deliberately omits `school_id` (the one
function in this table whose subject is cross-tenant by definition, not
tenant-scoped), and both list functions omit every field outside the
approved "names, signup dates, status, basic counts" scope (no financial
data, no student PII beyond basic metadata, no phone/BVN).

**Platform super-admin school provisioning (2026-08-07):** added one
function, `platform_admin_check_owner_email_available` — count moves 15 →
16, further past the "+3" cadence trigger set at the Slice 12 audit (due at
8, already flagged again at 12 and 15, still not done). This is the
surface's first WRITE (`POST /platform-admin/schools`: super-admin supplies
a school name + owner email, the API creates the `School` row and an
`owner`-role `Invitation`, and the invitee gets a real email reusing the
existing Invitation/accept/session machinery unchanged — no changes to
`invitations.service.ts` were needed). The write itself needed no new
SECURITY DEFINER function: `School`/`Invitation` creation reuses
`AuthService.signupOwner`'s exact pattern (`basePrisma.$transaction` + raw
`SET LOCAL app.current_school_id`), the same division of concerns as every
other function in this table — SECURITY DEFINER is only for the pre-tenant
availability read, which both `users` and `invitations` being under FORCE
RLS makes otherwise unanswerable before a tenant (and therefore a GUC)
exists. `platform_admin_list_schools`'s return shape also changed in this
PR (see its own row above) — a DROP + CREATE, not a count-changing addition,
since it's the same function name.

**Early-access marker (2026-08-09):** `platform_admin_list_schools()`'s return
shape changed a third time (adding `early_access_granted_at`) — a DROP +
CREATE of the same function name, **not** a count-changing addition. Count
stays at 16. Verified against a live database after applying the migration:
owner `school_kit`, `prosecdef = true`, `search_path=public, pg_temp` pinned,
EXECUTE granted to `app_user` only with PUBLIC absent, and
`SELECT count(*) FROM pg_proc WHERE prosecdef` returning exactly 16.

**Per-school AI toggle (2026-08-14):** `platform_admin_list_schools()`'s return
shape changed a fourth time (adding `ai_enabled`) — a DROP + CREATE of the same
function name, **not** a count-changing addition. Count stays at 16. The new
`PATCH /platform-admin/schools/:schoolId/ai` endpoint needed no SECURITY
DEFINER function of its own, for the same reason `PATCH …/early-access`
didn't: `schools` is the one table with no RLS policy (it IS the tenant table
every other policy keys off), so a single-column `basePrisma.school.update`
plus an audit row is both sufficient and consistent with what this module
already does. SECURITY DEFINER is only ever needed here for pre-tenant *reads*
against FORCE-RLS tables.

**Paystack assisted setup (2026-08-15):** added one function,
`platform_admin_list_paystack_setup_requests` — count moves 16 → 17. The
initiative deliberately adds only one: the banking-detail reveal runs as an
ordinary `basePrisma.$transaction` + `SET LOCAL app.current_school_id` read
once the list has resolved a `school_id`, the same division of concerns
`createSchool` established (SECURITY DEFINER only for the *pre-tenant* read).
That keeps every account-number read inside RLS and individually audited,
rather than widening a SECURITY DEFINER return shape to carry banking data.
Verified against a live database after applying the migration: owner
`school_kit`, `prosecdef = true`, `search_path=public, pg_temp` pinned,
EXECUTE granted to `app_user` only with PUBLIC absent, `SELECT count(*) FROM
pg_proc WHERE prosecdef` returning exactly 17, and the RLS boundary itself
exercised as `app_user` (no-GUC read returns 0 rows; a school-A GUC sees only
school A; a cross-tenant INSERT is rejected by the policy's WITH CHECK; the
SD function returns both tenants' rows in the same session where the direct
select returns none).

**The "+3" cadence review is now DONE (2026-08-15)** — first carried out
since it was set at the Slice 12 audit, having been flagged as due at 8 and
missed at 12, 15 and 16. Outcome: **no consolidation**, same verdict and same
reasoning as the original audit. The 17 functions fall into four
non-overlapping families — pre-tenant auth lookups (7), pre-tenant guardian
auth (3), platform-admin cross-tenant reads (4, now including this one), and
domain primitives that aren't RLS escapes at all (`create_audit_log_partition`,
`encrypt_bvn`, `decrypt_bvn`). Every function still has exactly one caller and
a return shape narrowed to that caller's need; merging any two would either
widen a return row or require a "which entity type" branch argument, both of
which weaken the discipline the table exists to enforce. The real gate remains
`security-definer-inventory.spec.ts`, which holds at any count. Next review
due at 20.

**Student portal auth (2026-08-15):** added three functions —
`auth_resolve_student_session`, `auth_lookup_student_for_login`,
`auth_resolve_student_invitation` — count moves **17 → 20**. The slice
plan-first anticipated two; the third follows from D26 replacing
guardian-typed passwords with a single-use invitation token, since a child
opening that link has no session and no school context. Verified against a
live database after applying: all three `prosecdef`, owned by `school_kit`,
`search_path=public, pg_temp` pinned, EXECUTE granted to `app_user` with
PUBLIC absent, `SELECT count(*) FROM pg_proc WHERE prosecdef` returning
exactly 20, and the RLS boundary exercised as `app_user` — no-GUC reads
return 0 rows, a school-A GUC sees only school A (0 school-B rows leaked)
and vice versa, cross-tenant INSERTs are rejected by `WITH CHECK` on both
new tables **with a valid GUC set**, and a control insert under the correct
GUC succeeds so those rejections are not passing for the wrong reason.

**The "+3" cadence review was due at 20 and HAS NOW BEEN DONE** — see the
review immediately below, carried out 2026-08-16 after five consecutive
flags went unactioned (8, 12, 15, 16, 19).

**THE "+3" CADENCE REVIEW IS DONE (2026-08-16), at count 20.** Performed
against `pg_proc` — actual signatures and return shapes read from a live
database, not from this table's description of them. Sixth time it was due;
first time since the count-16/17 review that it was actually carried out.

**Verdict: NO consolidation. The current shape is correct — and for the
session family, consolidation would be an active security regression.**

The 20 functions fall into five non-overlapping families:

| Family | Count | Members |
|---|---|---|
| Session resolvers | 4 | `auth_resolve_session`, `auth_resolve_guardian_session`, `auth_resolve_student_session`, `platform_admin_resolve_session` |
| Invitation / token resolvers | 4 | staff, guardian and student invitations, plus `auth_resolve_password_reset_token` |
| Pre-tenant credential lookups | 4 | `auth_lookup_user_for_login`, `..._for_password_reset`, `auth_lookup_guardians_for_login`, `auth_lookup_student_for_login` |
| Platform-admin cross-tenant reads | 5 | 3 list functions, `..._check_owner_email_available`, `auth_check_signup_uniqueness` |
| Domain primitives (not RLS escapes) | 3 | `create_audit_log_partition`, `encrypt_bvn`, `decrypt_bvn` |

**The session family is the strongest consolidation candidate on paper, and
it must never be consolidated.** All four take an identical signature
(`p_token_hash text`) and return overlapping shapes, which is exactly what a
"merge these" instinct keys on. The reason to refuse is stronger than the
"it would widen a return row" argument the previous two audits used:

The three principal session tables are **separate tables** — `sessions`,
`guardian_sessions`, `student_sessions`. Today, a student's bearer token
presented to the staff `AuthGuard` resolves to **nothing**, because
`auth_resolve_session` reads only `sessions`. Cross-principal token confusion
is *structurally impossible*. A consolidated resolver would `UNION` across
all three, making every token resolvable at every guard, and the boundary
would survive only if each caller remembered to check a returned
`principal_type`. That converts an impossibility into a convention — the same
trade this codebase already refused for `basePrisma` and for the Anthropic
client, and the wrong direction for the one boundary separating a child's
session from a staff member's.

The other families are unmergeable on plainer grounds: `auth_lookup_student_
for_login` takes a different key entirely (`slug` + `admission_number`, not
email); `auth_lookup_guardians_for_login` is multi-row; the student
invitation resolver is deliberately far narrower than the staff and guardian
ones (no name, no email — it backs a PUBLIC endpoint taking an
attacker-supplied token) and filters liveness in its own `WHERE`; and
`auth_lookup_user_for_password_reset` exists precisely so the reset path
never sees `password_hash`.

**The review's real finding is not about merging — it is that the four
session resolvers DISAGREE ABOUT REVOCATION, and two of them cannot revoke
at all:**

| Resolver | Revocation signal returned |
|---|---|
| `auth_resolve_student_session` | `student_status` **and** `portal_enabled` — school-side and guardian-side, both re-read per request |
| `auth_resolve_session` (staff) | `user_is_active` |
| `auth_resolve_guardian_session` | **none** — `Guardian` has no `is_active`; clearing `password_hash` is the only lever, and it does not invalidate a live session |
| `platform_admin_resolve_session` | **none** — no platform-admin deactivation flow exists |

Slice 3 made this sharper rather than causing it: students now have the
strongest revocation story in the system, and the two principals with the
*most* access — a parent, and a cross-tenant platform admin — have the
weakest. A guardian whose account should be cut off keeps a working session
for up to 30 days.

**Recommended, not done here** (out of slice 3's scope, and both are small):
add an `is_active`-equivalent to `Guardian` and return it from
`auth_resolve_guardian_session`; return `user_is_active` from
`platform_admin_resolve_session`. Logged in `docs/deferred.md`.
**Both DONE 2026-10-02** — see "Guardian portal deactivation" below. All four
session resolvers now return a revocation signal.

Also noted and deliberately NOT acted on: the invitation resolvers are
inconsistently named (`auth_resolve_invitation_by_token_hash` and
`auth_resolve_guardian_invitation_by_token_hash` carry a `_by_token_hash`
suffix; `auth_resolve_student_invitation` does not). Renaming would touch
every call site and the conformance spec's pinned name list, for zero
behavioural gain. Recorded so the inconsistency reads as known rather than
accidental.

**Staff mobile visibility (2026-08-25):** `platform_admin_list_schools()`'s
return shape changed a fifth time (adding `staff_mobile_enabled`) — a DROP +
CREATE of the same function name, **not** a count-changing addition. Count
stays at 20 and the next review stays due at 23. Verified against a live
database after applying the migration: owner `school_kit`, `prosecdef = true`,
`search_path=public, pg_temp` pinned, EXECUTE granted to `app_user` with PUBLIC
absent (`proacl` shows only `school_kit=X` and `app_user=X`), the new column
present in `pg_get_function_result`, and `SELECT count(*) FROM pg_proc WHERE
prosecdef` returning exactly 20.

**Guardian portal password recovery (2026-08-27):** added two functions —
`auth_lookup_guardians_for_password_reset`, `auth_resolve_guardian_password_reset_token`
— count moves **20 → 22**. Both belong to families the 2026-08-16 review
already mapped (pre-tenant credential lookups; invitation/token resolvers),
and both were written narrower than the neighbour they sit beside rather than
reusing it: the lookup never returns `password_hash`, and the resolver returns
no name or email.

The recovery path deliberately did NOT reuse the staff `password_reset_tokens`
table, for the same reason this table's own session-family review refused to
merge the four session resolvers: separate tables make cross-principal token
confusion **structurally impossible** rather than conventional. A staff reset
token presented to `POST /portal/reset-password` resolves to nothing, because
the guardian resolver reads only `guardian_password_reset_tokens`. (There is
also a plain structural reason — `password_reset_tokens.user_id` is a NOT NULL
FK to `users`, so a guardian id cannot go in it without weakening that
constraint.)

Verified against a live database after applying the migration: both
`prosecdef = true`, owned by `school_kit`, `search_path=public, pg_temp`
pinned, EXECUTE granted to `app_user` with PUBLIC absent (`proacl` shows only
`school_kit=X` and `app_user=X`), `SELECT count(*) FROM pg_proc WHERE
prosecdef` returning exactly 22, and the new table's RLS enabled AND forced
with its `tenant_isolation` policy present.

**Student password recovery (2026-08-31):** `auth_resolve_student_invitation`'s
return shape changed for the first time (adding `purpose`) — a DROP + CREATE of
the same function name, **not** a count-changing addition. Count stays at 22 and
the next review stays due at 23. The migration re-applies the same
`SET search_path = public, pg_temp`, `REVOKE ALL ... FROM PUBLIC` and
`GRANT EXECUTE ... TO app_user` the original CREATE carried, so
`security-definer-inventory.spec.ts` remains the conformance gate on all four
properties. Note the DROP + CREATE pattern is load-bearing here: a bare
`CREATE OR REPLACE` cannot change a function's `RETURNS TABLE` shape, and
dropping resets the grants, which is why they are restated rather than assumed.

**Guardian invitation revoke (2026-09-16):** `auth_resolve_guardian_invitation_by_token_hash`
gained `AND gi.revoked_at IS NULL` in its `WHERE` clause, alongside a new
nullable `guardian_invitations.revoked_at` column — the table's first revoke
path, added for admin resend/revoke. **Return shape unchanged**, so this was a
`CREATE OR REPLACE`, not a DROP + CREATE, and the existing REVOKE/GRANT carry
over; count stays at 22 and the next review stays due at 23. Proven at the SQL
level by `guardians.service.spec.ts` ("a revoked token stops resolving in SQL",
"resend kills the previous link in SQL"), which call the real function with the
real token hash before and after. `security-definer-inventory.spec.ts` still
passes on all four properties.

**Web handoff sign-in (2026-09-23):** added one function,
`auth_resolve_web_handoff_token` — count moves **22 → 23**, exactly the
cadence trigger the 2026-08-16 review set.

**THE "+3" CADENCE REVIEW IS DONE (2026-09-23), at count 23.** Performed
against `pg_proc` on a live database, not against this table's description of
itself: all 23 `prosecdef` functions owned by `school_kit`, each with
`search_path=public, pg_temp` pinned and EXECUTE revoked from PUBLIC and
granted to `app_user` — the four properties
`security-definer-inventory.spec.ts` gates on every CI run, which passed.

**Verdict: NO consolidation, and the new function belongs where it is.**

The 23 fall into the same five families the last review mapped. This one joins
"invitation / token resolvers", now five members (staff, guardian and student
invitations, the guardian password-reset token, and this). All five share the
signature `(p_token_hash text)`, and that similarity is again what a "merge
these" instinct keys on — and again the reason to refuse is that **the tables
are separate on purpose**: a password-reset token presented to the handoff
exchange resolves to nothing, because this function reads only
`web_handoff_tokens`. Merging them would make every token resolvable at every
endpoint, leaving the boundary to rest on each caller remembering to check a
returned `kind` — converting an impossibility into a convention, the trade
this codebase has now refused four times.

One property worth carrying to the next review: this is the FIRST token
resolver whose row is consumed by a REDIRECT rather than a form. Its TTL is 60
seconds rather than hours, and its `used_at` is written in the same
transaction that creates the session. If another short-lived handoff is ever
added, those two properties — not the signature — are what it should copy.

**Guardian portal deactivation (2026-10-02):** closes the revocation gap the
2026-08-16 review found. Migration `20261002120000_guardian_portal_deactivation`
adds `guardians.portal_disabled_at` (a timestamp scoped to PORTAL access, not
an `is_active` on the guardian, who stays the child's contact) and changes four
functions, adding none:

| Function | Change | How |
|---|---|---|
| `auth_resolve_guardian_session` | returns `portal_enabled` | DROP + CREATE, grants restated |
| `platform_admin_resolve_session` | returns `user_is_active` | DROP + CREATE, grants restated |
| `auth_lookup_guardians_for_login` | excludes switched-off accounts | `CREATE OR REPLACE` (`WHERE` only) |
| `auth_lookup_guardians_for_password_reset` | excludes switched-off accounts | `CREATE OR REPLACE` (`WHERE` only) |

The revocation table above now reads, for every principal: student →
`student_status` + `portal_enabled`; staff → `user_is_active`; guardian →
`portal_enabled`; platform admin → `user_is_active` + `is_platform_admin`.
Verified against a live database after applying: all four owned by
`school_kit`, `prosecdef = true`, `search_path=public, pg_temp` pinned, `proacl`
showing only `school_kit=X` and `app_user=X`, the new columns present in
`pg_get_function_result`, and `SELECT count(*) FROM pg_proc WHERE prosecdef`
returning exactly 23. Both guards are proven at the HTTP boundary by specs that
fail with the check removed (`guardian-portal-access.spec.ts`,
`platform-admin-access.spec.ts`).

**Platform-admin tools, slice 1 (2026-10-06):** `platform_admin_list_schools()`'s
return shape changed a sixth time (adding `slug`, `has_owner`,
`ai_monthly_token_budget`) — a DROP + CREATE of the same function name, grants
restated, **not** a count-changing addition. The new writes (`PATCH …/ai-budget`,
owner-invitation resend/cancel) needed no SECURITY DEFINER function: `schools`
has no RLS policy, and the invitation writes run under the school's own GUC in
one `basePrisma.$transaction`, the `createSchool` pattern. The owner-email
availability check reuses `platform_admin_check_owner_email_available`, called
inside that transaction so it sees the just-ended invitations.

**Platform-admin tools, slice 2 — school lifecycle (2026-10-07):** four
functions change shape and none is added; count stays 23. The three principal
session resolvers each gain `school_suspended` (DROP + CREATE, grants
restated), so the revocation table now reads: student → `student_status` +
`portal_enabled` + `school_suspended`; staff → `user_is_active` +
`school_suspended`; guardian → `portal_enabled` + `school_suspended`; platform
admin → `user_is_active` + `is_platform_admin` (deliberately no school signal —
cross-tenant, and the API refuses to suspend a school holding a platform
admin). `platform_admin_list_schools()` gains `suspended_at` (7th revision).
Deleting a school needed no SECURITY DEFINER function: it runs as ordinary
`app_user` DELETEs under the school's own GUC, child-before-parent over the FK
graph, so RLS bounds every statement to that one school
(`apps/api/src/modules/platform-admin/school-deletion.ts`).

**Smart Import switch (2026-10-11):** `platform_admin_list_schools()` gains
`smart_import_enabled` (8th revision, DROP + CREATE, grants restated) so
`PATCH …/smart-import` is not a blind write. Operator-set status about the
tenancy, like `ai_enabled`. No function added; count stays 23.

**School plans (2026-10-11):** `platform_admin_list_schools()` gains `plan`,
`student_cap_override` and `students_on_roll` (9th revision, migration
`20261013130000_school_plans`, DROP + CREATE, grants restated), the read for
`PATCH …/plan` and each school against its cap. The plan is operator-set
status; `students_on_roll` is an aggregate count. No price or billing field
exists. Count stays 23.

**School SMS sender name (2026-10-11):** `platform_admin_list_schools()` gains
`sms_sender_id` and `sms_sender_status` (10th revision, migration
`20261014120000_school_sms_sender`, DROP + CREATE, grants restated), the read for
`PATCH …/sms-sender`. Operator-decided status about the tenancy; the name itself
is public, printed on every SMS the school sends. The school's own request
(`POST /schools/me/sms-sender`) needs no function: it is an ordinary write under
the school's GUC. Count stays 23, verified with `SELECT count(*) FROM pg_proc
WHERE prosecdef` after applying.

**Feature switches (2026-11-06):** `platform_admin_list_schools()` gains
`feature_switches` (11th revision, migration
`20261203120000_school_feature_switches`, DROP + CREATE, grants restated), the
read for `PATCH …/features`. The column is JSONB on `schools`, which has no RLS,
so the operator's write needs no function. Count stays 23, verified after
applying with `SELECT count(*) FROM pg_proc WHERE prosecdef`, and `proacl`
showing only `school_kit=X` and `app_user=X`
(`docs/modules/feature-switches.md`).

**School website (2026-10-22):** no function added or changed; count stays 23.
The public pages resolve the school from its code (`resolveSchoolCode`) and then
read under that school's GUC, and SchoolKit's report queue reads a count on
`schools` (no RLS), `website_open_reports`, rather than every school's
`school_website_reports` (`docs/modules/school-website.md`).

**Getting started and the console redesign (2026-10-30):** no function added
or changed; count stays 23. The platform admin's Getting started list reads
`schools` (no RLS), then each school's counts, owner and setup reminders under
that school's own GUC, one school at a time (`docs/modules/activation.md`).

**Subjects by class (2026-11-02):** no function added or changed; count stays
23. The new `subject_hides` table is under FORCE RLS like every tenant table, and
the backfill in `20261202130000_subjects_by_class` sets `app.current_school_id`
for each school in turn rather than reading across tenants
(`docs/modules/subjects-by-class.md`).

**Next review due at 26.**

**Current count: 23.**

### ESM module resolution

- Workspace packages (`packages/*`) compile to `dist/`. Their `package.json` `main`/`types`/`exports` fields point at compiled output, never at `src/`.
- TypeScript `module: Node16`, `moduleResolution: Node16` in each workspace package's `tsconfig.json`.
- Relative imports inside `.ts` source files use `.js` extensions — TypeScript preserves them; Node ESM requires them.
- Generated code (the Prisma client) is TypeScript written into `packages/db/src/generated/prisma/` (gitignored) and compiled into `dist/` with the rest of the package (Prisma 7's `prisma-client` generator, `moduleFormat = "cjs"`). Import it only through `@school-kit/db`.
- - Tests pass under Vitest+SWC's permissive resolution; runtime AND CI use 
  Node ESM's strict resolution. If a package builds clean but runtime fails 
  with `ERR_MODULE_NOT_FOUND`, either the package is misconfigured, or 
  `dist/` doesn't exist yet — locally that's a missing `pnpm build`, in CI 
  it's a missing "Build workspace packages" step before the failing step. 
  Tests passing isn't proof of correct module resolution — Vitest+SWC 
  tolerates missing `dist/` by walking workspace symlinks to `.ts` source. 
  Any tooling that uses Node ESM directly (`tsx`, plain `node`, Next.js' 
  server runtime, `prisma db seed`) will surface the gap.
- Config files for CSS/build tooling (`tailwind.config.ts`, `postcss.config.mjs`, etc.) must also be ESM in an ESM project. Use top-of-file `import` rather than `require()` even when the tool's docs show `require()` examples — those examples assume CommonJS. Tests don't catch this because the CSS pipeline only runs on real browser routes; the symptom is `ReferenceError: require is not defined` at the first request that triggers a Tailwind compile.
- **The reverse case: an ESM-only package consumed from `apps/api`, which compiles to CommonJS.** `packages/config/tsconfig.node.json` sets `module: CommonJS` (NestJS needs it for decorator metadata), so in `apps/api` a plain `await import("pkg/x.mjs")` is downlevelled to `require()` and dies with `ERR_REQUIRE_ESM` at runtime. **Vitest does not reproduce this** — its SWC pipeline handles ESM natively, so the specs pass while the built API throws on the first request. The mirror image of the gap above, and the same lesson: tests passing is not proof of correct module resolution. Worse, the standard `new Function("s", "return import(s)")` bridge that fixes the compiled build *fails under Vitest* ("A dynamic import callback was not specified"), because the runner evaluates modules in a VM with no dynamic-import callback. Neither loader works in both places. `apps/api/src/modules/curriculum/parsing/document-parser.ts` carries the pattern that does: try the Function bridge (production), fall back to a plain dynamic import (Vitest). If you add an ESM-only dependency to `apps/api`, copy that shape — and verify by `require()`-ing the compiled `dist/` output, which is the only check that exercises the real path.
- CJS-only npm packages (no `"type": "module"`, no `"exports"` map, single `module.exports = X`) work fine via `import x from "pkg"` thanks to Node's CJS interop — `x` resolves to `module.exports`. If a package instead does `module.exports.foo = ...` (named exports) the default import gives you the *namespace object*, and you either destructure (`import { foo } from "pkg"`) or use `import * as pkg`. Inspect `node_modules/<pkg>/index.js` once when adding a new dependency; the project standardises on the simplest form that works.

### NestJS module structure

Every module lives in `apps/api/src/modules/<module-name>/`:

```
attendance/
  attendance.module.ts
  attendance.controller.ts
  attendance.service.ts
  attendance.repository.ts        # only if Prisma calls get complex
  dto/
    mark-attendance.dto.ts
    get-attendance.dto.ts
  guards/
    can-mark-attendance.guard.ts
  attendance.service.spec.ts
```

DTOs are Zod schemas in `packages/types`, validated by a global `ZodValidationPipe`.

### Next.js routes

App Router with route groups for role-based layouts:

```
src/app/
  (marketing)/        Public marketing pages
  (auth)/             Login, signup, password reset
  (admin)/            Admin + owner UI (shared layout)
    dashboard/
    settings/
  (teacher)/          Teacher UI
    classes/
    gradebook/
  api/                Edge functions only if absolutely needed
```

Server components by default. Add `'use client'` only when needed (forms, interactive state, hooks).

### Server actions vs API

- NestJS REST API for everything with business logic, transactions, or cross-cutting concerns (auth, audit, AI calls).
- Next.js server actions only for trivial form submits that proxy to the API.
- Mobile and web both hit the same NestJS endpoints. No duplicated logic.

### Error handling

- All API errors extend `BaseError` from `packages/types/src/errors.ts`
- Response shape: `{ error: { code: string, message: string, details?: unknown } }`
- Frontend uses `@tanstack/react-query` with a global error handler that shows a toast and routes 401s to login.

### Tests

- Unit tests for services with business logic (grading, fee calc, attendance %).
- Integration tests for controllers with mocked Prisma.
- E2E (Playwright) for critical user flows: signup → onboard → first student → first payment.
- Run: `pnpm test` (all), `pnpm test:e2e`, `pnpm test:watch`.

**Resolved 2026-07-25 — CI's `e2e (Playwright)` job no longer needs the
`--admin` merge workaround.** From 2026-06-27 through 2026-07-25 it timed
out on every push, and every PR merged via `gh pr merge --admin` as routine
practice. Root cause was NOT the logout→re-login flow (an earlier hypothesis
here, since disproven by real local reproduction) — it was
`acceptInvitation()` bypassing the `sk_session` cookie-setting proxy route
entirely, so every invitation-accept hard-navigation got silently bounced
back to `/login` by `middleware.ts`, and the e2e spec's `waitForURL` (no
per-call timeout) burned the full 180s test budget every time. Full writeup
and fix verification in `docs/deferred.md`. If `e2e (Playwright)` starts
failing again, it is NOT automatically this same issue — investigate fresh
rather than assuming a recurrence.

**CI structure (2026-11-27, `docs/reviews/ci-performance-2026-11-27.md`).** `ci.yml` is parallel
jobs, not one serial one: `changes` (which jobs a pull request needs; `scripts/ci/changes.py`
skips only what it positively recognises, an unknown file runs everything, and pushes to main,
the nightly schedule and manual runs always run everything) → `static` (lint, typecheck,
web/portal/cbt unit tests) · `api-test` in 6 shards, each with its own PostgreSQL 18 (proved by
`scripts/ci/db-init.sh`, which fails on any other major) · `build` (web, portal, cbt, once) →
`e2e-test` in 5 Playwright shards. Two aggregate jobs keep the names `lint + typecheck + test + build`
and `e2e (Playwright)`: branch protection and `release.yml`'s "CI is green" gate read those names, so
never rename them. A new spec file needs nothing (shards split by file); a new workspace that needs
tests needs a line in `scripts/ci/changes.py` and a test in `test_changes.py`. Coverage is a nightly
job. The real-stack release qualification is its own workflow (`release-qualification.yml`).

### Next.js route groups vs URL segments

- Route groups: folders wrapped in parens like `(auth)`, `(admin)`. 
  Organise files without affecting the URL. The folder name is stripped.
  - `app/(admin)/dashboard/page.tsx` → URL `/dashboard`
  - `app/(auth)/login/page.tsx` → URL `/login`
- Real URL segments: plain folder names without parens.
  - `app/onboarding/3/page.tsx` → URL `/onboarding/3`
- When `docs/modules/*.md` specifies a URL path, the folder structure 
  must match that path literally. If the spec says `/onboarding/3`, 
  the folder is `onboarding/3` — NOT `(onboarding)/3`.
- Tests don't catch this. Only the browser does. Verify visually 
  when introducing any new route.

  ### Dev overlay vs production error boundaries

Next.js dev mode shows a red error overlay BEFORE `global-error.tsx` renders.
This is a dev tool, not a bug. To verify the production error boundary,
either dismiss the overlay (press Esc), or run `pnpm build && pnpm start`
to test against the production server. In prod, errors go straight to
`global-error.tsx` and `Sentry.captureException` fires from inside that
boundary's useEffect.

## Design system

**Visual/UX overhaul initiative (started with the admin dashboard rebuild,
2026-07-26).** `apps/web` shipped on stock, unmodified shadcn/ui defaults
(pure white background, near-black slate primary, no dark mode) up to this
point — the tokens below are the first real brand identity applied, starting
with `apps/web/src/app/(admin)/dashboard`. Other pages restyle in later
passes; until then they keep the shadcn defaults.

**Color tokens** (source hex — the shadcn `hsl(var(--x))` HSL conversions
live in `apps/web/src/app/globals.css`, which is the values source of truth;
this table documents the decision, not a second copy of the numbers):

| Name | Hex | Role |
|---|---|---|
| Paper | `#F7F5EF` | `--background` / `--card` — warm cream, not stark white |
| Ink | `#13262E` | `--foreground` — body text on Paper |
| Deep Emerald | `#0E5C43` | `--primary` (light mode) — progress bars, links, active nav |
| Bright Emerald | `#3FB68B` | `--primary` (dark mode only — better contrast on a dark surface than Deep Emerald) |
| Gold Spark | `#E0A52E` | `--secondary` — used sparingly (one metric's progress bar, a summary row), not a second primary |

**Visual refresh (2026-10-19):** `docs/modules/app-visual-refresh.md`.
The Paper canvas remains; content cards and popovers are white in light mode,
with quieter green-grey borders and muted surfaces. Dark-mode surfaces remain
Ink-derived. Web and portal use **DM Sans** for body, headings and numerals;
mobile uses **Hanken Grotesk** throughout. Existing `font-serif` / `fonts.serif`
callers are compatibility aliases to the sans display treatment, so inline
legacy headings receive the same look. Font tokens must remain on BODY,
where next/font's variables exist, never on `:root`.

This refresh is presentation only: no navigation, workflow, copy, permissions,
API contracts, calculations or form behaviour changes. Existing responsive
layouts, reduced-motion handling and print behaviour remain authoritative.

**No accent borders — anywhere (owner's decision, 2026-10-02).** No thick or
coloured edge on one side of a box: no emerald stripe for "unread", no red edge
for a concern, no gold rule beside a quote — on web, portal, mobile, or in HTML
the API renders (receipts). When a box needs to say something, **tint its
background** instead — unread announcements, a concern versus a commendation, a
warning figure — and say it in words too: a "New" badge, a coloured "Concern"
label, amber text on the figure. The tint is for the eye, the word is for
anyone who cannot tell two backgrounds apart. Enforced by `apps/web/src/no-accent-borders.spec.ts`, which scans every
UI workspace for the Tailwind, React Native and CSS forms; a plain 1px
`border-l`/`border-r` (table gridlines, split-button dividers) is allowed.

**"Groups" API shape — the single-school-now/multi-campus-later pattern.**
`Branch` has existed in the schema since Phase 0 (full CRUD, RLS, permissions)
but no operational table (`Student`, `Enrollment`, `Invoice`, `AttendanceRecord`,
`TeacherProfile`) carries a `branchId` — multi-campus is a real future feature,
not built yet. Rather than adding `branchId` speculatively, any dashboard/
report endpoint that would eventually break down by campus returns a generic
`{ groupId, label, ... }[]` shape instead of a flat object — see
`DashboardCollectionGroupDto` in `packages/types/src/dashboard/admin-dashboard.dto.ts`.
Today `groupId` is a `ClassLevel.id` (the closest real breakdown dimension for
a single-campus school); when multi-campus ships, the same query re-keys on
`Branch.id` with zero frontend contract change. Apply this pattern to any
future per-school-structure aggregation before reaching for a flat shape.

**Permission naming for work that isn't a numbered Phase.** Not everything is
Phase-1-through-5 — this initiative isn't Phase 5 (that's reserved for the AI
layer, see `docs/deferred.md`) and Phase 4 is already closed. Permissions for
cross-cutting initiatives like this one get their own descriptively-named
constant (e.g. `ADMIN_DASHBOARD_PERMISSIONS`) spliced into `ALL_PERMISSIONS`,
rather than being force-fit into an adjacent phase's array.

**Real logo upload (2026-07-26), replacing the raw URL text field the school
logo had shipped with since Phase 0** — see `docs/deferred.md` for the full
history of that gap (the spec named logo upload as the ONE upload feature
Phase 0 had to ship; the shipped code silently substituted a URL text field
instead, and that substitution was never tracked anywhere until this fix).
Two conventions this established, worth reusing for any future "small,
frequently-displayed branding/media asset" case:
- **Serving pattern**: `GET /schools/me/logo-url` returns `{ url }` in
  ordinary JSON (Bearer-authenticated, works exactly like any other
  `apiFetch` call), and the frontend sets that URL directly as an `<img
  src>`. This deliberately avoids two more complex alternatives: (a) making
  the object *actually* public in R2 (a real bucket-policy/CORS change we
  didn't want to make to the storage layer we'd just finished hardening),
  and (b) a `fetch()` + blob-URL dance (unnecessary — a plain `<img src>` /
  `window.open()` browser-native resource load is NOT subject to CORS the
  way `fetch()`/XHR are, so a presigned URL works directly with zero CORS
  configuration; `getExpenseReceiptUrl` already relied on this same fact via
  `window.open()`, this just extends it to `<img>`). TTL is long (1 hour)
  relative to receipts' 15 minutes — a logo is displayed for the life of a
  session, not fetched once for a single click-through.
- **Extension-bearing storage key**: unlike `expense-receipt` (extensionless
  — its Content-Type travels as upload-time object metadata only), a key
  meant to work correctly in **dev** (the filesystem driver) needs a real
  file extension, because `FilesystemStorageDriver.put()` discards the
  `contentType` it's given entirely (no metadata sidecar) and
  `DevStorageController` can only recover the right `Content-Type` from the
  path extension. `{ kind: "school-logo"; ext: "png" | "jpg" | "webp" }` is
  the template — see `storage.types.ts`'s header comment on that key for the
  full reasoning, including why a re-upload with a *different* extension
  needs an explicit `storage.delete()` of the old object first (an
  extension-bearing key doesn't self-overwrite the way expense-receipt's
  extensionless one does).

## Adding a new module

1. Read or write `docs/modules/<module>.md` (purpose, entities, endpoints, screens, tests).
2. Add Prisma models to `packages/db/prisma/schema.prisma`.
3. Run `pnpm db:migrate -- --name add_<module>`.
4. Add RLS policies in `packages/db/prisma/policies/<module>.sql` and apply them.
5. Create the NestJS module skeleton in `apps/api/src/modules/<module>/`.
6. Add DTOs in `packages/types/src/<module>/` with Zod schemas.
7. Implement the service test-first.
8. Implement the controller with auth + RBAC guards.
9. Add API client functions in `packages/types/src/api/<module>.ts`.
10. Build web UI in `apps/web/src/app/(role)/<module>/`.
11. Build mobile UI in `apps/mobile/src/screens/<module>/` if user-facing for parents/students.
12. Add at least one E2E test for the happy path.
13. Update `docs/modules/<module>.md` with anything that changed.
14. Update `docs/onboarding-guide.md` (it is also the in-app **Getting started
    guide**) for anything a school would see differently. **Owner's standing
    rule (2026-10-19): after every build, before starting the next, update the
    onboarding guide and the docs**, unless the change touches nothing they
    describe. After editing the guide, run `pnpm --filter @school-kit/ai
    help-index` and commit the result: the help assistant's index is built
    from it, and CI fails when the two differ (FD-5a).

## Dev commands

```bash
# First-time setup
pnpm install
cp .env.example .env
pnpm db:up                    # postgres + redis in docker
pnpm db:migrate
pnpm db:seed

# Daily dev
pnpm dev                      # all apps via Turborepo
pnpm dev:api                  # api only
pnpm dev:web                  # web only
pnpm dev:mobile               # expo

# Database
pnpm db:migrate -- --name <name>
pnpm --filter @school-kit/db generate   # after a migration: Prisma 7's migrate no longer generates
pnpm db:reset                 # nuke and re-seed
pnpm db:studio                # Prisma Studio

# Quality
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e

# AI evals
pnpm ai:eval                  # run prompt eval suite (required before any prompt PR merges)
```

**Turbo on Windows.** If a root command (`pnpm dev:api`, `pnpm typecheck`)
exits at once with code `3221225781` (`0xC0000135`, `STATUS_DLL_NOT_FOUND`),
Windows could not load a DLL the `turbo` binary needs; nothing in this repo is
at fault. Install the current Microsoft Visual C++ Redistributable (x64) and
open a new terminal. Until then, run the command inside the workspace instead
(`pnpm --filter @school-kit/api dev`), which skips Turbo.

**API tests and `.env`.** `apps/api`'s tests load the repo-root `.env` in
`apps/api/vitest.config.ts`, the same file `AppModule` reads, and a variable
already set in the shell wins. `pnpm test` from the root or from `apps/api`
behaves the same; there is no `dotenv` wrapper. `VITEST_COVERAGE=1` adds a
coverage summary (CI sets it; `apps/api` and `apps/web` only).

## Git conventions

- Branches: `<phase>/<module>` e.g. `phase-2/attendance`, or `fix/<short>`.
- Commits: conventional commits (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`).
- PR title: scope + summary, e.g. `feat(attendance): daily marking with SMS alert`.
- Squash on merge. Since 2026-10-18 (the owner's rule) one PR carries what
  used to be two or three slices: bundle related slices rather than opening a
  PR per slice.

## Environment variables

Documented in `.env.example`. Critical:

```
DATABASE_URL
REDIS_URL
BETTER_AUTH_SECRET
BETTER_AUTH_URL
ANTHROPIC_API_KEY
PAYSTACK_SECRET_KEY
PAYSTACK_PUBLIC_KEY
TERMII_API_KEY
TERMII_SENDER_ID
TERMII_BASE_URL
RESEND_API_KEY
R2_ACCOUNT_ID
R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY
R2_BUCKET
SENTRY_DSN_API
NEXT_PUBLIC_SENTRY_DSN
SENTRY_ENVIRONMENT
NEXT_PUBLIC_POSTHOG_KEY
NEXT_PUBLIC_POSTHOG_HOST
POSTHOG_API_KEY
POSTHOG_HOST
PLAN_ENFORCEMENT
WEB_BASE_URL
PORTAL_BASE_URL
RESULT_PIN_HMAC_KEY
PORTAL_PROXY_SECRET
SESSION_COOKIE_DOMAIN
RESEND_WEBHOOK_SECRET
SCHOOL_ADDRESS_DOMAIN
SCHOOL_ADDRESSES_LIVE
VOICE_PROVIDER
VOICE_OPENAI_API_KEY
AI_RELEASE_ENFORCEMENT
CLAMAV_HOST
```

Never commit. Never log. Test keys and live keys are different env files.

`WEB_BASE_URL` — the API can hold a `WEB_BASE_URL` env var when constructing
user-facing URLs (invitation accept links, password reset links, etc.). The
API never follows these URLs; it only constructs them for delivery. Production
must set this explicitly; dev defaults to `http://localhost:3001`.

`PORTAL_BASE_URL` — same purpose as `WEB_BASE_URL`, for guardian portal
invitation accept links (`POST /guardians/:id/invite`). Production must set
this explicitly to `https://portal.schoolkit.ng`; dev defaults to
`http://localhost:3002` (apps/portal's dev port, D9 in phase-4.md §7).

`RESULT_PIN_HMAC_KEY` — the server secret result-checker PINs are hashed
under (`docs/modules/phase-8.md` D56). **The API refuses to start in
production without it** (`apps/api/src/modules/result-checker/result-pin-key.ts`),
so it must be set on the `school-kit-api` Fly app (`flyctl secrets set
RESULT_PIN_HMAC_KEY=$(openssl rand -hex 32) -a school-kit-api`) before the
first deploy that carries it — the lesson of the `PORTAL_BASE_URL` miss below,
turned from a silent failure into a loud one. Only the API app needs it; the
render worker never loads the PIN module. Dev and test use a fixed
non-production key. Rotating it voids every unredeemed PIN. Since 2026-10-18 it
also derives each admission application's private tracking link
(`apps/api/src/modules/admissions/admission-tracking.ts`, under a label of its
own), so rotating it also ends every family's tracking link.

`PORTAL_PROXY_SECRET` — shared by `school-kit-portal` (Vercel) and
`school-kit-api` (Fly), the **same value on both**. The portal's server routes
use it to sign the family's address (`apps/portal/src/lib/client-ip-signature.ts`)
so the API's per-address rate limits key on each family, not on Vercel; the API
honours the forwarded address only when the signature verifies and is under
five minutes old (`apps/api/src/common/auth/forwarded-client-ip.ts`). Unset or
shorter than 32 characters on EITHER side means every portal request is keyed
on the proxy, as before — never an error — so the two deploys need not be
simultaneous. After setting it on Vercel, run `vercel env ls` (see the
recreated-project note below): a secret on only one side silently does nothing.

`SESSION_COOKIE_DOMAIN` — the Domain of the staff web app's HttpOnly
`sk_session` cookie, set on `school-kit-web` (Vercel) only, to `schoolkit.ng`.
**The page never holds the staff session token** (2026-10-05): the browser
sends the cookie straight to the API at `api.schoolkit.ng`, and `AuthGuard`
accepts it only when the request's Origin is `CORS_ORIGIN`, or (since
2026-10-23) a school's own address for a session of **that same school**
(`apps/api/src/common/auth/staff-session-token.ts`, `auth.guard.ts`). That
Origin rule is the CSRF defence, since sibling `*.schoolkit.ng` apps are
same-site to the browser. At a school's address the parents' pages and the
staff area share one origin, so an injection bug in either reaches the other;
treat portal XSS as staff-session XSS. Bearer tokens keep working for every other client. Empty in
development: a host-only cookie on `localhost` already reaches `localhost:4000`.
A Vercel production build **refuses to start** unless both are true
(`apps/web/session-cookie-config.mjs`):
- this variable is set;
- `NEXT_PUBLIC_API_URL` is an https address under it.

Otherwise every member of staff would be signed out on the next click. The
switch-over steps are in `docs/runbooks/web-session-cookie.md`. Never put the
token back in a response body or in page state.

`RESEND_WEBHOOK_SECRET` — the signing secret (`whsec_…`) of the Resend
webhook at `POST /api/v1/webhooks/resend` (2026-10-18,
`docs/modules/phase-9.md` §17.12). Set it on `school-kit-api` only. Point
the Resend dashboard's webhook at that URL for `email.delivered`,
`email.bounced` and `email.complained`. Unset, the route answers 503 and
announcement emails show as "sent" but never "delivered". Without it, bounced
and complained addresses are not suppressed automatically. Announcement emails
still go out. Rotating it in Resend means setting it again here.

`SCHOOL_ADDRESS_DOMAIN` / `SCHOOL_ADDRESSES_LIVE` — school web addresses,
`<code>.schoolkit.ng` (2026-10-22, `docs/modules/school-addresses.md`). On
`school-kit-api`: the first (`schoolkit.ng`) lets each school's address call
the API, never with credentials (`common/school-origin.ts`); the second, `on`
only once the wildcard DNS and certificate work, makes the links we send and
print use the school's address (`common/school-site-url.ts`). The portal
needs `NEXT_PUBLIC_SCHOOL_ADDRESS_DOMAIN` and `NEXT_PUBLIC_WEB_URL`. The steps,
for Vercel now and the VPS later, are in `docs/runbooks/school-addresses.md`.
The address is `schools.slug`; old codes live in `school_previous_addresses`
and keep working, so resolve a code with `resolveSchoolCode`
(`common/slug/school-code.ts`), never `school.findUnique({ where: { slug } })`.

Since 2026-10-23 schools work from that address
(`docs/modules/school-hosted-apps.md`): parents at `<code>.schoolkit.ng/parents`
(the portal, rewritten by its middleware), staff at `<code>.schoolkit.ng/staff`
(the portal forwards `/staff` to `school-kit-web`, whose base path is
`/staff`). `school-kit-web` needs `NEXT_PUBLIC_SCHOOL_ADDRESS_DOMAIN` too. Build
every link to a parent or member of staff with `parentSiteUrl` /
`staffSiteUrl` (`common/school-site-url.ts`), never from `PORTAL_BASE_URL` or
`WEB_BASE_URL` directly. In `apps/web`, any path Next does not prefix itself
(fetch to our own `/api`, `window.location`, files in `public/`) goes through
`withBasePath` (`src/lib/base-path.ts`).

`CORS_ORIGIN_CBT` / `NEXT_PUBLIC_CBT_URL` — online exams (`docs/modules/cbt.md`).
The first is the exam app's origin (`https://cbt.schoolkit.ng`), allowed by
the API alongside the web and portal origins. It is set on whichever Fly app
the exam app calls: `school-kit-cbt` in production, or `school-kit-api` as the
fallback. The second is set on `school-kit-web` and is the address printed on
the invigilator sheet. Unset, a production build prints `https://cbt.schoolkit.ng`
and development `localhost:3003`, so it only needs setting if the address ever
changes. `CORS_ORIGIN_CBT` is not set in production yet. `docs/runbooks/cbt-go-live.md` says when, with the rest of
the exam service (`API_MODE=cbt-delivery`, `apps/api/fly-cbt.toml`).

`PLAN_ENFORCEMENT` — `warn` (default) or `enforce`, on `school-kit-api` only
(`docs/modules/plans.md` D3). Under `warn`, which early access runs, nothing is
blocked and schools near their plan's student limit see a notice. Under
`enforce`, adding students past the limit is refused with 403
`PLAN_STUDENT_LIMIT`, and Free schools lose the report-card extras (D5:
custom templates/colours/fields and AI comment drafts; standard identity,
positions and cumulative results remain free (revised 2026-11-06)). Any other
value reads as `warn`. The render worker does not need it: each render job
carries the API's value.

`CLIENT_IP_HEADER` / `SCHEDULED_JOBS` — for the move to a VPS
(`docs/runbooks/vps-migration.md`, 2026-10-21). `CLIENT_IP_HEADER` names the
header the per-client rate limits read; empty means Fly's `fly-client-ip`,
and self-hosted it is `x-real-ip`, which Caddy overwrites. Never name a
header a caller can set. `SCHEDULED_JOBS=off` registers none of the API's
`@Cron` jobs. It exists only for a rehearsal on a copy of production, whose
rows hold real families' contacts, and stays empty everywhere real.

`FEATURES_DISABLED` — on `school-kit-api` only (2026-11-06,
`docs/modules/feature-switches.md`). A comma-separated list of per-school
feature keys (`FEATURE_KEYS` in `@school-kit/types`), or `*`, switched OFF for
every school whatever the platform admin has set. Empty means no override; a
name the build does not know is ignored and logged, never read as `*`. Read
once at start. Every feature switch is off for every school by default, so
this is the platform-wide kill, not the way features are switched on.

`POSTHOG_API_KEY` / `POSTHOG_HOST` — server-side PostHog from the API
(2026-10-10, `apps/api/src/observability/posthog.ts`). The same project key
as the web app's `NEXT_PUBLIC_POSTHOG_KEY`, set as a Fly secret on
`school-kit-api` only. Unset means no client is built and nothing is sent,
like Sentry's DSN. Events carry opaque ids and field shapes only (today:
`validation_rejected`), never a body, a message or a name.

`WHATSAPP_CLOUD_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID` / `WHATSAPP_ALERT_TO` /
`WHATSAPP_BOOKING_TEMPLATE` — SchoolKit's own WhatsApp alerts to the team
through Meta's WhatsApp Cloud API (2026-10-26, `common/whatsapp/whatsapp-cloud.ts`),
today one per setup-call booking (`docs/modules/onboarding-call.md`). All unset
means nothing is sent and nothing fails. Never to a school or a family. Steps in
`docs/runbooks/whatsapp-alerts.md`; on the VPS they live in `API_ENV_FILE`.
`ONBOARDING_CALL_ALERT_EMAIL` is where booking emails go (default
hello@schoolkit.ng).

`API_PUBLIC_URL` — the API's own public address, for the click and "stop" links
in setup reminders (2026-10-30, `docs/modules/activation.md`). Empty means
`https://api.schoolkit.ng` in production and `http://localhost:4000` in
development; set it only if the API's address changes. Every link is signed
under `RESULT_PIN_HMAC_KEY`, so rotating that key also ends old reminder links.

`VOICE_PROVIDER` / `VOICE_OPENAI_API_KEY` and the other `VOICE_*` limits —
SchoolKit Assistant voice (2026-11-21, `docs/modules/assistant-voice.md`), on
the API only. Empty `VOICE_PROVIDER` means no provider: voice reports
`PROVIDER_NOT_CONFIGURED` and never fakes audio. The key never reaches a
browser. Every limit is clamped in `voice.config.ts`. Setting a key does not
switch anything on: the approval and the per-school switch still apply.

`CLAMAV_HOST` / `CLAMAV_PORT` — optional ClamAV daemon for Direct Bank Transfer proof
uploads (2026-12-01, `docs/runbooks/direct-bank-transfer.md`). Empty means the
built-in structural scan only; set but unreachable means proofs are held, never waved
through. Direct Bank Transfer's only writers of the school's bank destination are
`SchoolsService.patchMe` and `BankTransferSettingsService`, both via
`bank-transfers/bank-destination-change.ts` (password re-check, checkout supersession);
`bank-destination-writers.spec.ts` fails if a third appears.

`AI_RELEASE_ENFORCEMENT` — `on` forces the SchoolKit Assistant's release and
school-terms gates outside production (`docs/modules/assistant-ai-governance.md`).
Production always enforces them, whatever this says. Leave it unset in
development; the governance tests set it themselves.

`TERMII_BASE_URL` — unlike Paystack's fixed `api.paystack.co`, Termii's API
base URL is **per-account** (dashboard-assigned), not a global constant.
`.env.example` defaults to `https://api.ng.termii.com` (the commonly-
documented Nigeria-region value), but this must be confirmed against the
actual provisioned account before any production SMS send — see
`docs/modules/phase-4.md` §8 D6 for the research trail. `TermiiService`
(`apps/api/src/common/termii/termii.service.ts`) reads it via `ConfigService`
with that same default, so a missing env var doesn't break dev/test, only a
wrong one silently misroutes production sends.

**There is no isolated staging environment (confirmed 2026-07-16).** `deploy-
staging.yml` and the `STAGING_*` GitHub secret names (`STAGING_DATABASE_URL`,
`STAGING_DIRECT_URL`, etc.) are a naming convention, not a separate
infrastructure tier — this project has exactly one Neon project/branch
(`school-kit-prod`), one `school-kit-api` Fly app, and one `school-kit-
render-worker` Fly app (see `docs/runbooks/neon-prod-setup.md` — the only
provisioning runbook, note its own title). Every "staging" deploy is a
production deploy against the same database real schools' data lives in.
`SENTRY_ENVIRONMENT=staging` is the only thing that distinguishes a
"staging" event from a "prod" one in Sentry — a label, not a boundary.
Practical consequence: `deploy-staging.yml`'s auto-rollback-on-smoke-failure
only rolls back the Fly API release, not a migration that already ran — so
there is no soak period protecting real data from a bad migration. Treat
every migration's RLS/SECURITY DEFINER correctness accordingly. (This note
is docs-only — the `STAGING_*` secret names and the `deploy-staging.yml`
filename are intentionally NOT being renamed/restructured as part of this
fix; that's a separate, larger change if ever done.)

**On a VPS since 26 October 2026.** `docs/runbooks/vps-migration.md` moved
the API, render worker, web, portal and database off Fly, Vercel and Neon onto
one server (`infra/vps/`). Every merge that passes `ci` deploys there through
`deploy-vps.yml`, and Vercel is disconnected (owner, 2026-10-26). Settings
the notes above put "on `school-kit-api` (Fly)" or "on Vercel" now live in the
GitHub secrets `API_ENV_FILE`, `WEB_ENV_FILE` and `PORTAL_ENV_FILE`
(`docs/runbooks/vps-migration.md`); read the Fly, Vercel and Neon notes above
as history.

**Routine releases (2026-11-27, `docs/runbooks/automated-release.md`).** A release is a
manifest (`infra/vps/release/release_tool.py`): every image by `@sha256` digest, every migration
with its checksum and a class (additive / data / breaking). `release.yml` (manual only; automatic
deployment is NOT switched on) builds only the units whose inputs changed, and
`infra/vps/release/release.sh` runs the release on the server, detached, as a resumable phase
machine under one lock: preflight, drain, restore point (a verified dump when maintenance is
needed), migrate, switch only the changed services, acceptance, local rollback or fix-forward.
Hard rules for anyone editing it: it only ever creates, stops or recreates `api`, `render-worker`,
`web`, `portal` and `cbt` (`--no-deps --no-build --pull never`, never `down`, `--remove-orphans`,
a prune, or a volume operation); PostgreSQL, Redis, the pinned scheduler (`ops-pinned`), the
stopped original `ops`, `backup.env` and every Caddy site that is not School Kit's are re-checked
unchanged after every phase; rollback uses only images already on the server and is refused after a
breaking migration; a schema release needs an owner approval bound to the manifest's hash; acceptance
is read-only and never starts a payment or a message. Release scripts are run FROM FILES, never fed through a pipe or heredoc, and every
subprocess has its standard input closed (`exec </dev/null`; the incident of 2026-11-27: a `docker compose exec -T` swallowed the
rest of a heredoc-fed deployment script, bash hit end-of-file and exited 0 with production still in maintenance); an apply that
ends without a recorded outcome is a FAILURE (exit 9) even if it exited 0, and COMPLETE exists only with its durable acceptance
record; Caddy files are changed only after a durable recovery record exists, and route-group numbering is normalised (never ignored)
when comparing routing. Review findings of 2026-11-28 are rules too: `maintenance off` runs the readiness gates and is refused over an
unfinished release; rollback closes ingress and drains writers before it stops anything, and a failed stop is never ignored; Caddy
recovery repairs only a pending-intent, same-inode, strict-prefix write and never overwrites an unrelated edit; COMPLETE needs
`acceptance/<id>.json` matching the release id and manifest checksum everywhere (adopt, NOOP, resume, status, poller); an unreadable
Caddy admin endpoint fails release acceptance; every route is accounted for before maintenance, with upstreams resolved against Docker (unknown and dynamic ones fail closed, and no decision covers a writer); Caddy's bind mounts are verified (source, device, inode, content) before any change in every state, an unverifiable mount blocks mutation; adopt and NOOP run full internal and edge acceptance and the record lists the checks that ran. It coexists with, and refuses to run during,
`ops-tools/cutover.sh`; its data is in `deployments/`, never `release/`. Changing any of it means
running `scripts/release-qualification/run.sh` (real PostgreSQL 18, Redis, Caddy and a local
registry; the `release-qualification` workflow does it) and updating the runbook.

**Recreating a Vercel project does NOT carry over its environment
variables (confirmed 2026-07-17).** `school-kit-portal` was deleted and
recreated during Slice 1 CP2 troubleshooting (to fix a stuck Root
Directory/Build Command setting) — the new project silently started with
zero environment variables. `NEXT_PUBLIC_API_URL` was missing for 5+ days
before it surfaced as a real bug: the guardian-invite manual test's
accept-invite page 500'd with `ECONNREFUSED 127.0.0.1:4000`, because the
portal's Next.js proxy route fell back to its local-dev default with no
production API URL configured. Nothing caught this earlier because the
portal's own health check (`GET /api/health`) doesn't call the API at all —
only routes that actually proxy to `apps/api` would ever have exposed the
gap. **Always run `vercel env ls` on a project immediately after recreating
it**, and don't assume "the build succeeded" or "the health check passed"
means env vars survived.

The `PORTAL_BASE_URL` Fly secret being missed entirely during the Slice 2
migration pass (added to `.env.example`/CI, never actually set via `flyctl
secrets set` on the running `school-kit-api` app, so `POST /guardians/:id/
invite` built accept URLs pointing at `localhost:3002` in production) is
the same failure category, on the other platform: config added to the repo
but never verified against the actual deployed environment. Both bugs
shipped invisibly past CI, both were only caught by an end-to-end manual
test, not by any automated check — worth remembering when a slice touches
either platform's config surface.

## When asking Claude Code for help

Open with the relevant spec. Example:

> Read `docs/modules/attendance.md` and `CLAUDE.md`, then implement the daily attendance endpoint in `apps/api/src/modules/attendance/`. Write the service spec first, then the implementation. Don't touch the UI yet.

Avoid pasting the whole codebase — Claude Code reads what it needs. Keep each prompt scoped to a single concern.

## Things this file does not cover yet

These get added as decisions are made:

- Subscription billing (invoicing schools). Plans and student caps are decided and built, not billed: `docs/modules/plans.md`
- Offline sync strategy for mobile
- WhatsApp Business API approval state
- Curriculum content licensing
- Specific PII fields covered by NDPR redaction

