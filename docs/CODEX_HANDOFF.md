# Codex handoff

**Purpose:** School Kit is normally built with Claude Code, which keeps a
persistent cross-session memory on the maintainer's machine
(`~/.claude/projects/.../memory/`). This doc is a one-time export of that
memory into the repo, written 2026-07-29, so a different coding agent
(Codex) can pick the project up temporarily without repeating already-solved
problems. **This file will go stale** — it's a snapshot, not a live feed.
When the maintainer returns to Claude Code, they should point it at this
file's "Latest state" section (updated by whoever/whatever works from this
file) plus `git log` so its own memory catches back up.

Read `AGENTS.md` and `CLAUDE.md` first if you haven't. This file supplements
those; it doesn't replace them.

---

## Environment quirks (Windows dev machine)

- **Node is 24.15.0 on this machine, not the 22.x LTS `CLAUDE.md` pins.**
  Maintainer has confirmed proceeding on 24 is fine for now. If a package
  install throws an engine warning, that's why — not a new problem.
- **Corepack can't activate pnpm** — Node lives in `C:\Program Files\nodejs\`
  and Corepack needs admin rights to write there. Use
  `npm install -g pnpm@9.15.0` instead (npm's global prefix is
  `C:\Users\acer\AppData\Roaming\npm`, user-writable).
- **PowerShell blocks `npm.ps1`/`pnpm.ps1`** (`Get-ExecutionPolicy` is
  restricted) — running npm/pnpm from PowerShell fails with "running scripts
  is disabled on this system." A POSIX shell (Git Bash, etc.) invokes the
  `.cmd` shim instead and works fine. PowerShell itself is fine for anything
  that isn't shelling out to a `.ps1`.
- **`flyctl` cannot run on this machine at all — blocked by Windows
  Application Control (confirmed 2026-09-01).** Not an execution-policy or
  file-permission problem, and NOT fixable the way the `npm.ps1` quirk above
  is. The binary is already `-rwxr-xr-x`; `chmod +x` changes nothing; it fails
  identically from Git Bash (`Permission denied`) and from PowerShell:

  ```
  Program 'flyctl.exe' failed to run: An Application Control policy has
  blocked this file
  ```

  **Root cause: Windows Smart App Control, in enforcement mode.** Verified
  against the registry 2026-09-01:
  `HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy\VerifiedAndReputablePolicyState`
  is `1`. This was already diagnosed on 2026-08-13 when flyctl was FIRST
  installed — the block hit a freshly-downloaded binary then, too.

  **Do not spend time reinstalling.** SAC is *reputation*-based, not
  mark-of-the-web-based, so a fresh download is exactly what it blocks —
  reinstalling from Git Bash rather than PowerShell changes nothing about the
  binary's reputation. `Unblock-File` does not help for the same reason. At
  ~1 MB/min on this connection the ~55 MB flyctl download is a ~45-minute
  round trip to arrive back at the same error.

  **Never suggest disabling Smart App Control.** Once turned off it CANNOT be
  re-enabled without reinstalling Windows. Route around it instead. Expect the
  same block on any other newly-downloaded CLI binary.

  (Unrelated but adjacent, from the same 2026-08-13 session: flyctl hard-fails
  once its version is too far out of date, and its self-upgrade deletes the old
  binary *before* downloading the replacement — a slow or failed download
  leaves a dangling `fly.exe` and "command not recognized".)

  **Consequence: every `flyctl` command in `docs/runbooks/` is unavailable on
  this machine**, including the production rollback path. Two alternatives
  that do work:

  1. **The Fly web dashboard** (fly.io) — releases, rollback, secret NAMES,
     machine status, logs. This is the fallback for anything in
     `deploy-rollback.md`.
  2. **Check application behaviour instead of raw env vars, wherever the app
     exposes it.** This is usually the better check anyway, not merely a
     workaround: it reflects what the running code actually does rather than
     what a variable is set to. Worked example — to answer "is AI on in
     production?", sign in and open **Settings → AI Usage**, which returns
     `aiConfigured` (the platform `AI_ENABLED` gate AND a usable Anthropic
     key) and `aiEnabled` (that school's own opt-in). That is strictly more
     informative than `printenv AI_ENABLED`, which cannot tell you whether the
     key is also present.

  Note neither the CLI nor the dashboard will show a secret's VALUE — Fly
  stores them write-only and both surfaces show names and digests only. So for
  any question of the form "what is X set to in production", an app-level
  check is not just the workaround, it is often the only answer available.

- **Web dev runs on port 3001, not 3000, permanently.** A long-running
  unrelated `node` process squats on :3000 on this machine. `apps/web`'s dev
  script is `next dev --port 3001`, and `.env.example`'s `BETTER_AUTH_URL`
  matches. Don't "fix" this back to :3000. API stays on :4000, Expo Metro on
  :8081, Prisma Studio on :5555.
- **Docker Desktop is installed and required for local Postgres+Redis.**
  `pnpm db:up` brings up `school-kit-postgres` (pgvector/pgvector:pg16) +
  `school-kit-redis`; `pnpm db:down` stops them. Init scripts in
  `infra/postgres/init/` only run on a fresh volume (they create extensions
  + the `app_user` role) — `pnpm db:reset` drops the DB only; `docker compose
  down -v` + `pnpm db:up` drops the volume too.
- **`prisma migrate dev` needs a real TTY** and refuses to run in a
  non-interactive shell (exits with "non-interactive environment, which is
  not supported" — looks like a Prisma bug at first, isn't). If you're
  running non-interactively, use `migrate diff` + `migrate deploy` instead:
  ```bash
  PRISMA_HIDE_UPDATE_MESSAGE=true \
    pnpm --filter @school-kit/db exec dotenv -e ../../.env -- \
    prisma migrate diff \
      --from-migrations prisma/migrations \
      --to-schema-datamodel prisma/schema.prisma \
      --script \
      > prisma/migrations/<timestamp>_<name>/migration.sql

  pnpm --filter @school-kit/db migrate:deploy
  ```
  Use `--from-empty` instead of `--from-migrations` only for a brand-new
  migration history (not applicable here — history already exists). Always
  set `PRISMA_HIDE_UPDATE_MESSAGE=true` when piping to a file, or Prisma's
  update-notice banner gets appended to the SQL and breaks it with a syntax
  error near `"┌"`. If you have a real interactive terminal, `pnpm db:migrate
  -- --name <name>` (which calls `migrate dev`) is the right/normal command.

## Hard-won debugging lessons (don't re-discover these)

- **Never set `incremental: true` in `apps/api/tsconfig.json`.**
  `nest-cli.json` has `deleteOutDir: true`, which wipes `apps/api/dist/`
  before each build. With incremental builds on, tsc trusts its
  `tsbuildinfo`, sees no input changes, and emits nothing — even though the
  output was just deleted — so `pnpm dev:api` crashes with
  `Cannot find module '.../dist/main'` and tsc exits 0 with no error. If you
  ever see that crash, check for `incremental: true` or a stray
  `tsconfig.build.tsbuildinfo` first.
- **Postgres RLS is silently bypassed for `SUPERUSER`/`BYPASSRLS` roles —
  `FORCE ROW LEVEL SECURITY` does NOT protect against this**, it only forces
  RLS for the table *owner*, not for superusers. There is no error when this
  happens; queries just quietly return all rows across tenants. This is the
  single highest-severity bug class in this codebase. The project uses two
  DB roles specifically to guard against it: `school_kit` (SUPERUSER, used
  only for migrations via `DIRECT_URL`) and `app_user` (no elevated
  privileges, used by the runtime Prisma client via `DATABASE_URL`, created
  in `infra/postgres/init/02-app-role.sql`). Never grant `SUPERUSER` or
  `BYPASSRLS` to `app_user`. `apps/api/src/__tests__/rls.spec.ts` exists
  specifically to catch a regression here (7 assertions — cross-tenant
  isolation, WITH CHECK on insert, raw-SQL GUC filtering, unset-GUC returns
  zero rows, `withTenant` rejects non-UUID school IDs).
- **Under FORCE RLS, Postgres strips the constraint name from unique-
  violation errors** (to avoid leaking "an account with this email exists in
  another tenant" through error metadata). Prisma surfaces this as
  `meta.target: null` + "Unique constraint failed on the (not available)" —
  no way to tell which field collided from the error alone. Fix pattern used
  throughout: a `SECURITY DEFINER` Postgres function that returns booleans
  only (e.g. `auth_check_signup_uniqueness`, see the SECURITY DEFINER
  inventory table in `CLAUDE.md`), granted EXECUTE to `app_user`, called as
  a pre-check before the write transaction opens. Tables WITHOUT RLS (e.g.
  `schools`) don't have this problem — normal Prisma P2002 handling works.
- **Vitest's default esbuild transform drops NestJS decorator metadata.**
  Symptom: `Cannot read properties of undefined (reading '<method>')` on
  injected services/controllers inside integration specs that spin up a real
  Nest test module (`Test.createTestingModule(...).compile()`) — plain
  `new Service()` unit specs are unaffected. Fix: add `unplugin-swc` to
  `vitest.config.ts` with `legacyDecorator: true, decoratorMetadata: true`
  (see `apps/api/vitest.config.ts` for the exact config block — the keys are
  easy to typo).

## Project landmarks (Phase 0 scaffold, still accurate as of 2026-07-29)

- Workspace root `package.json` name is `school-kit`; packages are
  `@school-kit/*` (config, db, types, ui, ai, api, web, mobile).
- Prisma schema: `packages/db/prisma/schema.prisma`. Generated client output
  goes to `packages/db/src/generated/client` (gitignored) — import via
  `@school-kit/db`, which re-exports `{ PrismaClient, Prisma }`.
- Tenant client: `packages/db/src/tenant-client.ts` exports
  `withTenant(schoolId, fn)` — opens a `$transaction`, sets
  `app.current_school_id` via `set_config(..., is_local=true)`, then runs the
  callback. Every authenticated handler must route through this; never call
  `basePrisma.<table>.<op>()` directly on a tenanted table.
- RLS policies: `packages/db/prisma/policies/phase-0.sql` is the canonical
  source, also copied verbatim into migration
  `20260514120001_add_rls_policies/migration.sql` — if you change one, change
  both (or refactor to single-source). Tables under RLS+FORCE: `branches`,
  `users`, `user_roles`, `sessions`, `invitations`, `audit_logs`. NOT under
  RLS (deliberately): `schools` (filtered by ownership at the API layer),
  `roles` (system roles are shared; custom roles filtered at the API layer).
  `audit_logs` allows `school_id IS NULL` for pre-tenant system actions
  (e.g. signup) — don't blindly copy that exception onto a new table unless
  it genuinely has legitimate null-tenant rows.
- Project was renamed from working title "Naija Class" to "School Kit" on
  2026-05-13. All source/docs/configs use `school-kit` now. Two paths still
  bear the old name on disk, deliberately not renamed yet (requires closing
  the editor session): the repo folder itself
  (`c:\Users\acer\Desktop\Naija-class\`) and Claude Code's memory directory
  (derived from the folder name). Don't rename either mid-session.

## Latest state (updated 2026-12-03)
CBT frontend durability and recovery are under draft review. See [CBT durability](journal/2026-12-10-cbt-durability.md).
Assistant frontend insights and voice handling are under draft review. See [Assistant frontend](journal/2026-12-10-assistant-frontend.md).


CBT frontend durability and recovery are under draft review. See [CBT durability](journal/2026-12-10-cbt-durability.md).

Assistant frontend insights and voice handling are under draft review. See [Assistant frontend](journal/2026-12-10-assistant-frontend.md).

### Finance 2.0 implementation

Draft #588 now includes a PostgreSQL-backed Playwright acceptance spec and a dedicated CI screenshot artifact. Confirm that run before relying on seeded coverage.

Owner approved Round 2 in draft #587 with student search first. Application changes live on `feat/finance-2-workspace`. See the [implementation review](reviews/finance-2.0/integrated/README.md) for scope, review evidence and pending acceptance. The separate #586 overflow fix must retain its shared-component behavior.

### Prior handoff (2026-12-01)

### Direct Bank Transfer v1.2 frontend

Draft [#584](https://github.com/Voclain1/naija-class/pull/584) implements issue
[#582](https://github.com/Voclain1/naija-class/issues/582) against backend PR
[#583](https://github.com/Voclain1/naija-class/pull/583). See the
[session notes](journal/2026-12-01-direct-bank-transfer-v12-frontend.md).

### Direct Bank Transfer frontend (2026-11-30)

[#578](https://github.com/Voclain1/naija-class/issues/578) is stacked on
[#577](https://github.com/Voclain1/naija-class/issues/577)'s v1 contract.
See the [frontend audit and integration gates](modules/direct-bank-transfer-frontend.md).
Tests use fictional school fixtures. Keep provider-hosted Paystack links and
the existing guardian receipt surfaces in place.

Batch 1 production evidence work continues on draft PR #563 without merge or
deployment. The owner confirmed that SchoolKit has never activated an SMS
provider; email and manual WhatsApp are the only existing notification paths.
The candidate therefore explicitly keeps legacy SMS, Termii reports and paid
messaging off. Termii account/sender/DND/rate/capacity evidence remains a hard
activation prerequisite, but no longer blocks infrastructure checks while all
four SMS gates are explicitly off.

The preflight now prepares the exact seven approved Batch 1 overrides from the
complete stored `API_ENV_FILE`, proves that unrelated candidate settings are
unchanged, and retains mode-0600 running/original/proposed backups in a
mode-0700 directory on the Contabo VPS. It does not replace the running file,
update the GitHub secret, deploy, send SMS, or charge Paystack. The GitHub
secret still cannot be read back through the repository API; the proposed
backup must be installed as the complete secret through an authorized secret
write path. Keep `UNIFIED_MESSAGING_CUTOVER_APPROVED` unset.

The closing sprint on draft PR #563 adds producer-scoped legacy SMS budgets,
local payment-link cutoffs, zero-allocation acknowledgments and audited Paystack
inbox operations. The [disposition report](reviews/unified-messaging-closing-sprint.md)
and [62-scenario matrix](reviews/unified-messaging-muse-acceptance.md) describe
the verified behavior and remaining merge gates. PR #564 is separate.

Unified messaging remediation continues on draft PR #563. Use the
[runbook](runbooks/unified-messaging.md) for webhook key rotation, legacy SMS
migration and payment recovery. Frontend PR #564 remains separate.


PR #563 remains a draft on `feat/unified-messaging-infrastructure`. The
continuation adds shared Termii routing, partial settlement, protected legacy
SMS egress, atomic paid jobs, emergency controls, gated Meta management, and
inbound retention. See the [messaging runbook](runbooks/unified-messaging.md)
and [journal](journal/2026-11-24-unified-messaging.md) for remaining scope.


Unified messaging foundations are on `feat/unified-messaging-infrastructure`.
See [the contract](modules/unified-messaging.md) and [the rollout
runbook](runbooks/unified-messaging.md). Paid payment confirmations now have a default-off worker. School-owned Meta
connections, versioned consent, the Meta and Termii inboxes, and manual
wallet reconciliation are covered with simulated providers. Remaining
event and provider activation work is listed in the runbook.

- 2026-11-26: Instalment checkout work is in draft #566, with an allocation-aware finance prerequisite in draft #567. See the [instalment journal](journal/2026-11-26-instalments.md) for migration ownership and release gates.

Invoice replacement hotfix PR #565 branches from main. Apply the sequence
check migration before the API. The unique zero slot remains in place and
only cancelled, unpaid term history may move to a negative internal sequence.


- **UX simplification Sprint 4 validation is in progress on
  `feat/ux-complete-journey-validation`.** The existing browser suite proves
  each core screen independently; the new composed lifecycle carries one
  isolated school's child across owner setup, teacher attendance, owner score
  entry/report release, bursar access boundaries and guardian visibility. No
  product behaviour or permission was changed. See the 2026-11-17 Sprint 4
  journal and validation matrix; require the normal CI and complete Playwright
  gate before merge.

- **PR #550 CI #1372 completed the full browser suite:** 238 passed and eight
  failed; non-E2E checks passed. Failures were source-confirmed fixture/menu
  drift from the sprints: optional hostel/library/transport/store/insights
  areas were not selected; phone-fit expected Enrollments instead of Class
  history and needs the preserved legacy full profile; scan entry still
  expected the removed chooser; the tour counted a transient fallback before
  spotlight measurement. Focused test/fixture corrections are on the same
  branch. No production code or CI gate changed. Require fresh complete CI
  before squash merge and main/VPS migration/deploy/smoke verification.

- **PR #550 follow-through, CI #1371:** the five browser files corrected in
  the prior commit now pass. Lint/typecheck/unit/build passed again. The
  next timeouts expose more stale sprint controls: guided intake still used
  the old start-button label, two gradebook tests reached alternate totals
  without revealing them, one bursar menu assertion still used Bursary, and
  setup expected the old enrollment wording. Those five test files now
  follow the current UI. No workflow gate or product code changed; the
  fresh head still requires complete CI before merge and VPS verification.

- **Sprint 1–3 delivery: PR #550 remains unmerged.** CI #1370 passed the
  lint/typecheck/unit/build job but its Playwright job hit the one-hour limit.
  Browser logs and current screens exposed stale expectations for fee-group
  naming, the payment launcher, the finance menu, removed assignment badges,
  the retired Coming soon area and the intake workspace. Those tests now
  follow the sprint UI; the behaviour-history test explicitly models a legacy
  school whose profile tab is retained. No production code, permissions or
  deployment gate was changed. Fresh CI must pass before squash merge, then
  main CI and VPS migration/deployment/smoke must all pass. See the dated
  2026-11-17 delivery journal.

- **UX simplification Sprint 3 is implemented on `feat/ux-results-report-cards`**
  (2026-11-16), pending PR/CI. Gradebook selection now follows the product
  rule that every active subject appears by default and owner/admin class
  disabling—not teacher assignment or score presence—controls exclusion.
  Score entry is faster on keyboard/tablet, alternate totals are progressive,
  positions refresh at sign-off, report-card ownership/warnings are clearer,
  and schools can choose Simple or Controlled results approval without losing
  validation, permissions or audit history. See the 2026-11-16 journal.

- **PR #549 Playwright timeout is fixed on its existing branch.** The new
  admission-number presets intentionally hide the raw input behind **Custom
  format**, while two E2E scenarios still tried to fill it immediately. Each
  locator waited for the full three-minute test timeout and its retries drove
  the job into GitHub's one-hour cancellation. Both scenarios now open the
  progressive-disclosure control first; no product behaviour or assertion was
  weakened. The focused format unit suite passes 7/7 and Playwright discovers
  all 10 bulk-student scenarios. CI is the final browser/database gate.

- **UX simplification sprint 2 is complete on
  `feat/ux-students-finance`.** The student area now progressively discloses
  specialist modules, hides unsupported fee-risk warnings and offers simple
  admission-number presets. Finance now centres its navigation and fee setup
  on ordinary daily tasks, preserves specialist tools under More, provides
  clearer loading/success next steps and keeps integer-kobo handling. Single
  student creation has a tenant-scoped retry key to prevent accidental
  duplicates. Local builds/typechecks, touched-file lint and 82 focused web
  tests pass. The database-backed student suite is blocked before assertions
  by a missing pre-existing auth SQL function in the local database, so CI is
  the remaining integration gate. See the 2026-11-16 journal.

- **UX simplification sprint 1 is active on
  `feat/ux-obvious-daily-core`.** Commit `2037b41` makes attendance and the
  four daily tasks obvious, shortens the first-use tour and removes premature
  navigation. The next worktree chunk adds safe progressive disclosure:
  nullable school module preferences, five-area defaults for new schools,
  Settings → School modules, and filtering across menu/search/dashboard. Null
  preserves the full menu for existing schools; hiding never deletes data or
  changes permissions. Class and subject pages now also provide bulk
  one-save selectors that safely deactivate rather than delete unused rows.
  Local types/API/web TypeScript, touched-file ESLint and 28 focused web tests
  pass. Database-backed API specs cannot start without PostgreSQL in the
  workspace; CI remains that integration gate. The branch is complete locally
  but not pushed and no PR exists yet.

- **UX simplification sprint 1 is in progress:** branch
  `feat/ux-obvious-daily-core`. The first logical chunk makes the existing
  daily register discoverable from navigation, search, dashboard and setup;
  centralises the four daily task launchers; removes unavailable/ambiguous
  menu noise; shortens first-login orientation; and consolidates the dashboard
  setup surface. It is not a complete Sprint 1 implementation yet: school
  module preferences and new-school class/subject selection remain on this
  same branch before one substantial PR. No merge or deployment. See the
  2026-11-15 journal.

- **Finance operational-page refresh is in review:** branch
  `feat/finance-pages-refresh`. It leaves `/finance/dashboard` unchanged,
  adds a route-scoped minimal visual layer for the remaining Finance pages,
  and fixes the individual-invoice installment form on narrow phones with a
  contained two-option segmented control, stacked setup fields and
  min-width-safe installment rows. It is presentation-only: no API, money,
  permission, tenant, payment or invoice-calculation behaviour changed. The
  app continues to use the real repository SchoolKit mark; no generated logo
  asset was added. Await PR CI and visual review before merge/deploy.


- **SchoolKit Assistant controlled activation (November 11):** branch
  `agentic/assistant-activation`, one PR. Orchestration (#523) and its
  follow-ups (#525 to #531) are merged; the prompt is `assistant-orchestrator@2`.
  - Owner's decision (2026-11-10): the platform admin alone switches the
    Assistant on or off per school; off by default, including new schools; a
    school cannot switch it on. This approves who holds the switch, not any
    data-processing term.
  - New: `GET /platform-admin/schools/:schoolId/assistant` (each switch,
    whether it is working, every blocker) and a **SchoolKit Assistant**
    section in the school's Manage dialog. Switches are still written through
    the audited `PATCH …/features`.
  - In production, switching `assistant-model-routing` on is refused while
    `ASSISTANT_ORCHESTRATOR_APPROVAL` is `"pending"`. It is still pending; the
    CLAUDE.md allowlist still has three rows.
  - The one remaining owner decision is **AO-1**, worded in
    `docs/modules/assistant-workspace.md`, "Controlled activation". Legal,
    provider and consent gates: `docs/reviews/virgo-assistant-pilot-signoff-register.md`.
  - Steps, kill switches and rollback: `docs/runbooks/assistant-activation.md`.
  - No school was switched on. No consent version changed.
- **SchoolKit Assistant model orchestration (November 9):** branch
  `agentic/assistant-orchestration`, one PR.
  - Prompt `assistant-orchestrator@1`, behind `assistant-model-routing` (off
    everywhere) and `ASSISTANT_ORCHESTRATOR_APPROVAL = "pending"` (refused in
    production).
  - Real tool calling through `AiGenerationService.runConversationTurn` and
    `ToolRegistry`. Tools return labels and counts. There is no approval
    tool; approval stays the card's control.
  - The proposed allowlist row is in `docs/modules/assistant-workspace.md`,
    NOT approved.
  - Live evals were skipped (no key here). Not merged, deployed or enabled.
  - Review fixes pushed to the same PR (#523): revisions invalidate open
    previews in all four cards, blocked text never re-enters model history,
    reminders are scoped by class ID on the server (`options.classArmIds`),
    and named student lookup is added (names become markers; the server
    resolves them; records show in cards only). Prompt is now `@2`.
- **SchoolKit Assistant, unified workspace (November 9):** branch
  `agentic/unified-assistant`, one PR. One staff panel (launcher bottom-right
  in both shells, Alt+Shift+A) driving the four reviewed workflows end to end
  plus guide search. No model: routing is deterministic in the browser;
  `modelRouting` is gated off pending its own approval. Memory-only
  conversation, cleared on sign-out, account change and 15 minutes idle; open
  operations survive as id-only references. `assistant-workspace` off
  everywhere. See `docs/modules/assistant-workspace.md`. Merged as #522; not
  deployed or enabled.
- **Reviewed correction frontend:** branch `frontend/student-correction-workflow`
  implements #520's published contract: `/students/corrections`, roster picker,
  six-field editor, explicit clears, authoritative before/after review, atomic
  confirm, stale refresh and saved-review recovery. No PATCH loop or model.
  Drafts in memory; only review id in the browser address. Scope/limits are in
  `docs/modules/student-corrections-frontend.md`; seven browser journeys need
  final-head CI. #518 merged after full integrated CI and Playwright passed; it connects #519's saved campaign journal UI.
  Neither branch enables a real school's feature.


- **Durable campaign frontend integration:** #519/#520 are merged. #518 now
  adapts its frontend to `/finance/reminder-campaigns`, with server preview,
  reloadable requester-only pages, lost-confirm recovery, polling, halt/resume
  and per-send outcomes. UNKNOWN is never offered a retry. Legacy loop remains
  only when availability is off. No switches enabled or backend code changed.
  Shared types and contracts are authoritative; see reminder-campaign docs.


- **Next frontend workflow (November 9):** `frontend/reminder-campaign-workflow`
  adds `/finance/reminders` and a shared reviewed send from the debtor list.
  Filters default to overdue-only and excluding payment plans; students are
  deduplicated across invoices. Recheck before approval, sequential batches of
  50 (maximum 500), per-batch results and stop without retry on uncertain sends.
  No new API/database/AI/provider settings. UI-only journal, no durable dedupe.
  See `docs/modules/reminder-campaign-workflow.md`. Claude's complete backend
  chunk is in `docs/reviews/reminder-campaign-backend-brief.md`; no invented
  endpoint is called. PR/browser verification pending; no activation implied.
- **Fee reminder campaigns, backend (November 9):** branch
  `agentic/reminder-campaigns`, one PR. Contract and frontend steps:
  `docs/modules/reminder-campaigns.md`. Reuses `workflow_proposals` (kind
  `fee-reminder-campaign`) for prepare/confirm; new `reminder_campaigns` and
  `reminder_campaign_sends` (journal, FORCE RLS). Worker claims-then-sends;
  lost answers become UNKNOWN, never retried; halt/resume explicit; quiet
  hours hold; `reminder-campaigns` switch off everywhere. Shared workflow
  helpers moved to `apps/api/src/common/workflow/` (fingerprint, expiry,
  hourly sweeper for every proposal kind). ChatGPT wires
  `frontend/reminder-campaign-workflow` to it. Not merged, deployed or enabled.
- **Reviewed student corrections, backend (November 9):** branch
  `agentic/student-corrections`, one PR. Contract and frontend steps:
  `docs/modules/student-corrections.md`. Six fields only; absent = unchanged,
  `null` clears middle name or email. Confirm locks the students, rejects a
  stale before/after fingerprint and applies atomically with value-free
  `student.update` audits (`via: "student-corrections"`). No migration.
  Carries the same shared `common/workflow` helpers as the reminder-campaigns
  PR (identical files). `student-corrections` off everywhere. ChatGPT owns the
  frontend. Not merged, deployed or enabled.

- **Ownership split (owner, November 9):** Claude owns backend/API/database
  work unless on limit; ChatGPT owns frontend and browser validation. Continue
  in complete workflow PRs. `frontend/student-intake-workflow` is the frontend
  chunk after merged invoice PR #512. It adds a guided entry and an explicit
  pre-save review around existing `POST /students/bulk` + atomic placement.
  No API, migration, prompt or feature-switch changes. Unknown save outcomes
  stop retries, especially with automatic admission numbers. Existing direct
  grid remains available with the same uncertain-outcome stop. Read `docs/modules/guided-student-intake.md` for the
  frontend contract and recovery behaviour. Backend contract is in
  `docs/modules/student-intake-proposals.md`; no guessed endpoint is used.
  Frontend PR #514 passed full CI and merged as `63cf11e` on November 9.

- **Reviewed student intake, backend (November 9):** branch
  `agentic/guided-student-intake`, one PR. Generic `workflow_proposals` table
  (FORCE RLS) and `/api/v1/student-intake/proposals` prepare / get / confirm /
  refresh. Contract and frontend sequence: `docs/modules/student-intake-proposals.md`.
  Confirm is one transaction (fingerprint recheck, students, enrolments,
  audits, COMPLETED marker); retries return the stored outcome. `POST
  /students/bulk` is unchanged and shares the writer (`insertStudentBatchInTx`).
  No model, no invitations, no notifications. `student-intake` switch off
  everywhere. Backend PR #517 merged as `8a57657`. Frontend PR #514 now integrates
  prepare/review/confirm/status recovery when enabled and keeps the bulk
  fallback when disabled. Frontend #514 passed full CI and merged as
  `63cf11e`; no school is enabled.

- **Assistant chunk 1 (November 8):** owner requested complete workflow chunks,
  starting with invoice preparation/approval/issuance. Work is on
  `feat/assistant-invoice-workflow`; see `docs/modules/assistant-billing.md`.
  Per-school `assistant-billing` stays off. The read-only task loop receives
  only counts and fixed task text; explicit human approval executes the existing
  invoice service in one serializable tenant transaction. No raw chat reaches
  the model or storage. Provider/legal/consent and pilot decisions remain open.
  Check the branch PR/CI before treating implementation as merged or live.


- **PR #499 base sync (November 7):** cleanly merged main `c83f5524`
  (PR #498 feature switches) into the report-card branch. Both schema changes
  and migrations retained. Fresh CI required after this normal merge update;
  no merge to main or deployment.

- **Report cards PR #499 is open:**
  https://github.com/Voclain1/naija-class/pull/499. Initial CI passed lint,
  type checks and migration; 3236 API tests passed and one failed because an
  old assertion still hid cumulative results on Free. Corrected it to assert
  the exact frozen values and parity with Starter/warn. Fresh CI required;
  no merge/deployment. Also fixed the report-level select accessible name
  (option text polluted the wrapping label) and made the browser save/reload
  test await the successful PATCH. See November 7 journal.


- **November 6 report-card refinement:** larger bold school masthead and
  prominent logo with only a bottom divider (no surrounding box), revised
  fictional Free PDF/preview, numbered workflow steps
  and plain-language approval/release/download actions. Same local feature
  branch. Owner has now approved publication; CI must pass before merging.
  See November 6 journal.

- **Complete Free report cards — implemented locally on `feat/complete-free-report-cards`:**
  owner approved the Nigerian standard example and implementation. Free now
  includes school identity/logo, student photo, configured component maxima,
  grading key, positions/cumulative results, fixed 1–5 development ratings,
  signatory names/spaces and next-term date. Paid design controls offer three
  templates, colour, typography, watermark and eight custom text fields.
  Web and native staff editors use the existing audited, tenant-scoped comment
  write gate; observations lock at form review. Family screens use the shared
  released/PIN-gated service. Additive migration adds JSON columns only.
  See `docs/modules/complete-report-cards.md`, November 6 journal and
  `docs/reviews/complete-report-cards/` for review material and verification.
  **Published:** owner-approved implementation is in PR #499 via the connected
  GitHub account. The earlier publication permission block is resolved. Git
  CLI has no write credentials; use the connector for updates. Database/full
  Playwright checks run in CI's disposable services. No deployment has run.


- **PR #486 Playwright follow-up (October 29):** all six new placement cases
  passed; three old bulk-entry cases failed because they never answered the
  now-required placement question. Error-context artifacts confirm the gate.
  They now explicitly defer placement before testing duplicate handling,
  automatic numbering and expired-session safety. Original assertions stay.
  See October 29 journal; fresh browser CI must pass before merging.

- **2026-10-28 — owner/teacher UX audit, first fix:**
  `fix/bulk-student-placement` addresses SK-01. Bulk entry offers explicit
  class/term placement for every admission-number mode, using the existing
  atomic `POST /students/bulk` contract. Placement stays fixed after a save.
  The old carry-over wizard stays disabled, and its gate now runs before
  the loader. See `docs/modules/bulk-student-placement.md` and the October 28
  journal for checks and release status. The remaining audit findings are
  not fixed by this branch; next is roster/report-card reconciliation.

This section used to be a running log; the log below it stopped on
2026-09-01 and several of its "in progress" entries have since merged.
Treat it as history. The current picture:

- **Owner/teacher audit SK-02:** `fix/report-card-roster-sync` adds an enrolled
  count and named missing students to the report-card board, restores rebuilding
  an existing fully draft class, and exposes the existing owner-only reasoned
  reopen action for SUBJECT_REVIEWED. Build now also refuses an enrolled
  student's advanced card in another arm, protecting frozen results after a
  transfer. No migration or permission changes. See
  `docs/modules/report-card-roster-reconciliation.md` and October 29 journal.
  Separate from bulk intake PR #486; owner handles merging.

- **PR #467 CI follow-up:** the only failing Playwright case rendered the valid empty-school checklist. Its fixture now seeds an enrolled student before checking metrics, uses typed numeric amount overrides and selects the seeded term. CI must rerun before confirming deployment.

- **Mobile dashboard rendering follow-up:** PR #463 merged. Owner's Android recording exposed vertically wrapped short money amounts and overlapping repainting. `fix/mobile-dashboard-metrics` removes metric size containment/cqi sizing and uses a one-line value renderer that measures its real card width and adjusts font size. Dashboard-specific phone/scroll regression added. See `docs/journal/2026-10-21.md` for verification and release state.

- **PR #463 merge gate:** owner approved deployment and auto-merge is enabled. The first full e2e run failed four checks: three old serif-dependent assertions/selectors and a real finance tab/action squeeze. Follow-up fixes update selectors/expected computed family, wrap actions by intrinsic width, and size long amounts by card width (tablet review). Recheck CI before reporting live. Native release is still separate and not published.

- **UI-only review branch (second pass after owner feedback):** `design/app-visual-refresh`. Shared web/portal and
  Expo presentation refreshed, with no business logic or navigation changes.
  The approved direction now rolls through staff/parent root styles and
  shared controls; native refinement stays restrained. Source coverage and
  verification: `docs/reviews/app-visual-refresh/coverage.md`.
  Design scope: `docs/modules/app-visual-refresh.md`; verification and remaining
  device/screen-review limits: `docs/journal/2026-10-19.md`. Not deployed by this
  session. Check the PR before treating this branch as merged.


- **Live.** Schools sign up and run on the staff web app and the parent
  portal, on early-access pricing. The mobile app is built but not released
  to families until the device checks in `docs/deferred.md` are done.
- **What shipped, by theme, 2026-09-06 to 2026-10-08:**
  `docs/journal/2026-10-08.md`. Since then: PRs #388 and the one after it
  (deferred-list fixes; see `git log` on `main` and each PR's description).
- **What is open:** `docs/deferred.md`, split into "Up next", open
  engineering work, items waiting on the owner or outside parties, recurring
  maintenance, and items waiting for a trigger. It was rebuilt from verified
  items on 2026-10-05 and is the most reliable list in the repo.
- **Phases:** `docs/ARCHITECTURE.md` section 9.
- **No staging:** a merge to `main` deploys to production
  (`WORKFLOW.md`, "Branches and commits").

## State as of 2026-09-01 (historical)

- **Mobile password recovery is MERGED and LIVE — PR #239, squashed to
  `2519add` (2026-09-01).** Guardian mobile reuses the established email reset
  flow; a guardian can also reset a linked student's password. The student
  reset is a real revocation, not a deferred overwrite: in one `withTenant`
  transaction it revokes prior invitations, clears `passwordHash`, deletes all
  student sessions and device tokens, issues exactly one `PASSWORD_RESET`
  invitation, and audits the revoked counts. Completion audits separately as
  `student.password-reset.completed`.

  Production evidence, not just a green badge: migration
  `20260831120000_student_password_recovery` applied to the Neon prod database
  during the deploy (78 migrations found, this one applied), the deploy's own
  smoke test passed and the rollback step never fired. The behavioural check
  was a three-way probe against `https://school-kit-api.fly.dev` — the new
  `POST /portal/students/:id/password-reset` route went from **404 before the
  deploy to 401 MISSING_BEARER_TOKEN after**, while an existing sibling route
  stayed 401 and a nonsense route stayed 404, so the flip is this route
  appearing under its guard and not a blanket behaviour change.

  **Physical Android smoke is STILL OUTSTANDING for both the guardian email
  path and the guardian-mediated student path.** Everything above is lifecycle
  and routing evidence; none of it is runtime-on-hardware evidence. Do not
  call mobile auth hardening device-verified until that smoke has run — see
  `docs/deferred.md` and `docs/journal/2026-08-31.md`.

  A second commit on the branch recorded the `auth_resolve_student_invitation`
  return-shape change in `CLAUDE.md`'s SECURITY DEFINER inventory; the function
  count is unchanged at 22.

- **Wave 4 shared error primitives are MERGED as PR #238
  (`fix/shared-error-primitives`, 2026-08-31).** The small
  web-only `InlineAlert` adds semantic error presentation with an optional
  retry, and the destructive token now meets AA for the legacy translucent
  banner treatment. Eight Finance read surfaces plus the admin dashboard have
  been migrated; the 15 confirmed Finance failure-to-empty/silent catches now
  show reviewed human error copy without clearing a truthful prior result.
  Web lint/typecheck, focused Vitest (30 tests) and E2E typecheck pass. A
  browser axe/contrast/retry regression is written but not run locally because
  this worktree has no disposable runtime configuration or services. No
  Finance backend, payment reconciliation, mobile, Prisma, migration or
  offline-write behavior changed. See `docs/journal/2026-08-31.md`.

- **Wave 3B terminology/developer-language cleanup is in progress on
  `fix/terminology-developer-language` from `6064ad6` (2026-08-30).** It is
  presentation-only: enrollment UUID fallbacks, raw dashboard/import/guardian
  error fallbacks, visible status labels and user-facing SchoolKit spelling.
  Shared invoice/payment/payroll/Paystack labels are centralised without
  changing backend enum values. Types, web/portal/mobile typechecks, web and
  mobile lint, portal lint, and the focused web Vitest suite (13/13) pass;
  `git diff --check` passes. Fresh PR #235 CI passed its complete rendered
  gate: Playwright 67 passed (one retried pre-existing guardian-auth flake),
  including all three new terminology presentation cases; mobile CI finished
  20 files/165 tests; and both Vercel previews are green. No schema,
  migration, authorization, finance behavior, attendance, session-end or
  offline-write policy changed. See `docs/journal/2026-08-30.md`.

- **Guardian/student consistency UX is in progress on
  `fix/guardian-student-consistency-ux` (2026-08-29).** It is confined to
  family-facing mobile/portal presentation, shared invoice labels and focused
  tests. It was replayed safely onto `bfaf96d`; main's onboarding change had no
  semantic overlap. Local typechecks/lint and 11 focused mobile tests pass, as
  does E2E typecheck for the new guardian released-results regression. A
  disposable loopback-only migrated Postgres/Redis environment was built, but
  this host terminates local Node servers after startup, so the browser test has
  not reached an assertion. Do not call this browser or Android runtime
  verified; no API, schema, migration, payment reconciliation or offline-write
  behavior changed.

- **Mobile session-end UX shipped through PR #230 on
  `fix/mobile-session-end-ux` (2026-08-29).** The shared mobile API listener
  now forwards normalized 401 termination reasons to `SessionProvider`, which
  immediately clears SecureStore credentials and the protected query cache,
  then supplies principal-scoped, one-time login copy. Deliberate guardian,
  student, and staff logout paths suppress raced 401 notices; network errors
  remain local/offline errors and do not sign users out. Mobile typecheck,
  lint, and 163/163 unit tests pass. **No Android SDK/emulator/device is
  available on this host, so native runtime evidence was not obtained. PM
  explicitly waived it as a merge blocker after fresh CI and a development APK
  build; it remains a deferred post-merge physical-device smoke check. Do not
  claim that Android runtime verification occurred.**

- **Teacher attendance UX hardening is implemented but awaiting PM review on
  `fix/teacher-attendance-ux` in `C:\tmp\schoolkit-report-card-release`.** The
  daily register now warns before dirty marks are discarded by class/date
  changes, in-app links, browser Back, reload or close; shows a persistent
  unsaved/saving/saved/failed state; retains failed-save marks and offers retry;
  and pauses all editing during a write. At narrow widths, the roster becomes
  row cards with 44px P/A/L/E targets, named visible legend, keyboard operation
  and full-width notes. No attendance service, authorization, offline write,
  finance, guardian-auth or report-card changes were made. Disposable isolated
  Postgres/Redis/API/web evidence is green: 18/18 nearest attendance service
  tests, 3/3 focused Playwright cases, plus web/E2E typechecks and web lint.
  A temporary `canDiscard()` bypass made the dirty-change browser regression
  fail (missing confirmation; exit 1); it was restored and the full spec passed.
  The branch was safely rebased with `git rebase --onto origin/main ff419c0`
  onto `4878ccf`; the only conflict was a mechanical composition of this
  isolated-mode config with main's guardian portal dev server. Post-rebase
  validation passed again (18/18 service, 3/3 browser, web/E2E typechecks and
  web lint). The resulting branch is pushed as PR #226 and awaits PM review,
  not merge.
  See `docs/journal/2026-08-28.md`.

- **Report-card release UX hardening is implemented but uncommitted on
  `fix/report-card-release-ux`.** It lives in the isolated worktree
  `C:\tmp\schoolkit-report-card-release`, created because the shared checkout
  is carrying another agent's finance/invoice work. The report-card board now
  requires a named class/term/card-count confirmation before the owner/admin
  release mutation, prevents duplicate submission, and explains the next
  workflow actor/state to owner/admin/form-teacher viewers. Source inspection
  confirmed release is the atomic parent/student-visibility transition; the
  notification dispatch infrastructure exists but no report-card release
  notification is currently specified or wired, so none was added. A focused
  Playwright confirmation regression was added. A normal offline frozen-lockfile
  install restored the isolated worktree's missing pnpm links; web typecheck,
  lint, and the focused workflow-guidance unit suite are green. One isolated
  browser run passed the focused confirmation regression. A later rerun was
  blocked before assertions by an unresponsive local Next dev server on 3101;
  PM classified that as a local runtime limitation and designated PR CI as the
  final E2E gate. `git diff --check` is green. See
  `docs/journal/2026-08-27.md`.

- **PM scope decision (2026-08-27):** retain only the focused release-
  confirmation regression and the small isolated URL/cookie safety fixes that
  enabled its prior passing run. Do not add released-results, failure-path or
  mutation infrastructure to this PR. PM explicitly waived a temporary
  source-mutation proof for this slice; the dismiss-with-zero-request browser
  regression is the accepted safety evidence.

- **Staff mobile companion CP1 is implemented but deliberately not closed.**
  Branch `phase-6/staff-mobile-auth` contains the staff auth/security
  foundation only; no workflow screen has begun. Real Postgres/Redis evidence
  is green (56/56 focused API tests), mobile tests are 108/108, all affected
  type/lint gates pass, Expo Doctor is 21/21, mobile export and optimized web
  build pass. EAS upload was authorized and a real-phone pass found and fixed
  one double-JSON-encoding bug in staff login/2FA; exact request-body tests
  bring the full mobile suite to 110/110. The corrected APK now reaches the
  production API, where an independent probe confirms the expected 404
  because CP1's rollout-disabled route/schema have not deployed. Merge and
  deploy the CP1 PR, then finish OS credential enrollment, cold restore,
  two-minute background re-lock, app-switcher protection, and remote
  revocation against one reviewed test school. See
  `docs/journal/2026-08-24.md`. The unrelated root `app.json` is still
  untracked and untouched.

- **Invoice grouping by arm CP1 is complete on
  `feat/invoice-arm-snapshots` as a single conventional commit.** PR #209 is merged and
  deployed as `28afbb6`; its production Virgo invoice proof renders
  `Issued by — Arinze Belolisah`. CP1 adds the nullable legacy-compatible
  issuance-time `Invoice.classArmId` snapshot and tenant/term/arm index; all
  new invoice creation populates it and arm filters use it directly. The
  operator backfill is one-school-only, dry-run-first, exact-confirmation and
  platform-admin attributed. It refuses missing, later-created or
  post-issuance-transferred enrollment guesses, reconciles write counts and
  creates one audit row. Real Postgres evidence passes 43/43, including the
  critical same-term Arm A issue then Arm B transfer remaining historically in
  Arm A. CP2 aggregates is next after checkpoint review.

- **Two invoice-read bugs are fixed on branch
  `fix/invoice-read-display-and-arm-filter`, pending PR.** The invoice list's
  `classArmId` selector was silently ignored by the API; `findAll()` now
  resolves exact tenant-scoped `(studentId, termId)` enrollment pairs, so the
  selected arm actually filters and historical invoices do not drift when a
  student changes arms. Invoice detail now receives a server-resolved
  `issuedByName` inside the existing tenant-scoped read instead of rendering a
  raw user UUID; no staff-read grant was added. The real-Postgres suite passes
  37/37 with a two-arm positive/control pair and foreign-tenant rejection.
  API/web typechecks and lint pass, and the Dev Bursar visual gate rendered
  `Issued by — Dev Owner`. The larger finance-dashboard per-arm aggregation is
  still new scope and awaits its approved plan-first after these fixes ship.

- **Payment-link plan-first is merged in docs-only PR #203; implementation
  CP1 through CP3 are complete on `feat/payment-links`.** A real Paystack
  test-mode follow-up proved one `percentage: 100` split reusable at 123,400
  and 987,600 kobo, with integration share zero and the school receiving gross
  less Paystack fee both times. The final plan in
  `docs/modules/shareable-payment-links.md` covers the school split column,
  assisted-setup creation, existing-school backfill, durable link lifecycle,
  synthetic customer email, metadata-correlated `paymentrequest.*` webhook,
  archive-on-every-balance-change, no-recipient WhatsApp share, visible
  connect state, tests and rollout gates. CP1 now implements the school split
  column/migration, assisted-setup split creation, drift rules and audited
  operator backfill. CP2 adds the FORCE-RLS durable link model, database
  reservation/uniqueness, Paystack create/fetch/archive wrappers, synthetic
  customer and correlation metadata, and idempotent GET/POST lifecycle. Real
  RLS control/rejection, concurrent uniqueness and Paystack test-mode gates
  passed. CP3 adds verified `paymentrequest.success` correlation, atomic
  idempotent crediting, and post-commit archival for every balance-changing
  path. A real hosted test payment (`T291595725920935`) passed the signed
  controller branch twice and produced exactly one database credit; see
  `docs/journal/2026-08-22.md`. CP4 is complete: the admin invoice surface
  renders every lifecycle state and exposes a read-only durable URL, exact
  copy action and no-recipient WhatsApp share. Real Chrome passes covered
  owner, admin and bursar. The first bursar pass caught a raw-student-id
  fallback; the payment-link API now supplies the tenant-scoped display label
  without widening student-read permission. CP5's rollout mechanism now
  mirrors AI enablement: exactly one reviewed school per invocation, matching
  apply-time confirmation, active platform-admin attribution, independent
  remote re-verification and full money-path smoke evidence before selecting
  another school. Deployment/pilot execution is next; there is no bulk mode.
  The Virgo pilot then exposed a Paystack-controlled greeting issue: hosted
  Payment Requests display customer email even when names are supplied. A
  real test request proved `parent@schoolkit.ng` renders as “Hey
  parent@schoolkit.ng,” and Paystack permits separate Customer records with
  that same address. PR #206 is merged and live; the running API artifact uses
  `parent@schoolkit.ng`, and a fresh Virgo link rendered the intended greeting.
  A follow-up then proved manual archival was absent from both UI and API. The
  old request `PRQ_f6hc5gbogveid7y` remains LIVE on a different invoice.
  PR #208 added the missing tenant-scoped, audited, failure-safe operator
  archive lifecycle and is merged/live. Virgo's original invoice visibly
  exposes the action; Arinzechukwu still owns the final archive confirmation.
- **Fly render-worker count is reduced live from two Machines to one.** PR #207
  is merged and live and makes that count a deployment invariant
  after every worker deploy while preserving 2 GB, concurrency 1 and
  `min_machines_running = 0`. A real production render from a confirmed cold
  stop reached `GENERATED` and a 200 R2 artifact in 56.254 s; the sole Machine
  subsequently returned to stopped. The live BullMQ queue was empty across
  waiting/active/delayed/failed after completion. See the 2026-08-23 journal.
- **RBAC conformance PR #204 is merged on `main`.** Its real-DI I1/I2 gate
  holds all 20 deliberate disagreements as six reasoned exception groups and
  enforces zero undocumented, stale, or duplicate exceptions. The ~89-site
  cleanup remains an incremental follow-on; production auth and `isActive`
  were not changed.

- **Most recent merged PR:** #238 (`fix(ux): make finance errors truthful and
  accessible`) as of 2026-09-01. This line was left pointing at #128 for over
  a hundred PRs — treat any specific PR number in this file as a snapshot and
  confirm against `gh pr list` before relying on it. The older note it
  replaced is still true and worth keeping: #126/#127/#128 closed out the bugs
  found during the Phase 4 design-system restyle's live-verification pass, and
  Phase 4 (settings + teacher portal restyle) is done and verified live.
- **Design system rollout**: Phases 1–4 of a visual/UX overhaul are shipped
  (finance, students/staff, academics/grading/report-cards, settings/teacher
  portal). Color tokens, fonts (Fraunces + Hanken Grotesk), and dark mode are
  documented in `CLAUDE.md`'s "Design system" section — read that before
  touching any restyled page.
- **Uncommitted working-tree change at handoff time** — `git status` shows
  `packages/db/prisma/dev-seed.ts` modified, NOT committed:
  - Adds a `JSS1_STUDENTS` const (7 students, admission numbers
    `NJC/2025/006`–`012`, continuing the existing JSS 2 A sequence) and a
    seed step that upserts them into the school and enrolls them in the JSS
    1 A class arm for the current term.
  - The in-code comment states this is deliberate: JSS 1 A roster exists for
    manual roster/attendance/gradebook UI testing (`dev-teacher` is JSS 1
    A's form teacher), and deliberately has NO scores/attendance fixture
    (unlike JSS 2 A, which backs the aggregation/ranking demo data).
  - **This diff has not been verified as run** (no confirmed `pnpm db:seed`
    execution, no commit, no PR). Before extending or discarding it, check
    with the maintainer whether it was finished or mid-edit — don't assume
    either way.
- **Known open item from `docs/deferred.md`** (not yet fixed, don't
  re-discover): `apps/web`'s `/api/auth/[...auth]/route.ts` (`login`,
  `signup-owner`, `2fa/challenge`) still returns the raw session token in the
  JSON response body alongside setting the `sk_session` HttpOnly cookie —
  `apps/portal`'s equivalent route already strips this. Deliberately
  deferred (not a same-shape drop-in fix; needs `AuthProvider` restructuring
  to re-derive the token from the cookie server-side instead). See
  `docs/deferred.md` for full detail and the trigger condition for fixing it.
- Check `docs/deferred.md` directly for anything more recent than this
  snapshot — it's the maintainer's live-updated running list, this file is
  frozen at the moment it was written.

## Returning to Claude Code

When the maintainer's Claude subscription renews and they resume with Claude
Code, tell it explicitly: "read `docs/CODEX_HANDOFF.md`'s Latest state
section and recent git log, then update your memory." Claude Code's memory
system will not automatically know what Codex did in the interim — it only
captures what happens in its own conversations.

Typography follow-up (2026-10-19): body contrast strengthened; web/portal body weight 450, native body Medium. See journal.
