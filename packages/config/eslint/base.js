// School Kit — shared ESLint base config (flat, ESLint 9).
//
// What this file provides:
//   - TypeScript parsing + typescript-eslint's recommended rules
//   - Unused-import + unused-variable enforcement via eslint-plugin-unused-imports
//     (we don't use @typescript-eslint/no-unused-vars because the dedicated
//     plugin gives auto-fix for unused imports specifically)
//   - no-console as a warning, with console.info/warn/error allowed
//     (observability code uses console.info deliberately)
//   - any-related rules: explicit `any` in signatures is an error;
//     inferred `any` (no-explicit-any) is a warning since TypeScript already
//     catches most real cases via noImplicitAny
//
// What it does NOT provide:
//   - React / Next.js specifics — those live in ./next.js
//   - Node-specific globals — Nest/CLI configs would add those in ./nest.js
//     when that exists
//
// Usage from a consumer's eslint.config.js:
//   import { baseConfig } from "@school-kit/config/eslint/base";
//   export default [...baseConfig, /* consumer overrides */];

import tseslint from "typescript-eslint";
import unusedImports from "eslint-plugin-unused-imports";

// Two independent import bans share the single `no-restricted-imports` rule
// key. They are declared as named constants because ESLint flat config has no
// way to express "two separate instances of the same rule" — a later `files:`
// block replaces the rule wholesale. So each allowlist block below has to
// RE-ASSERT the ban it is NOT exempting, rather than switching the rule off.
// Getting that wrong is silent: the exempted files simply stop being checked
// for the other restriction too.

const BASE_PRISMA_RESTRICTION = {
  name: "@school-kit/db",
  importNames: ["basePrisma"],
  message:
    "Use withTenant(schoolId, db => ...) for tenant-scoped access. basePrisma bypasses RLS — see CLAUDE.md 'Multi-tenancy' hard rules.",
};

// Phase 5 / Slice 1 CP2. CLAUDE.md's AI hard rules require that EVERY call to
// messages.create logs to ai_generations and passes a per-school budget check
// BEFORE the call. Both guarantees live in AiGenerationService, which is the
// only consumer of packages/ai's AnthropicPort. If any module could construct
// its own Anthropic client, those rules would be a convention rather than a
// guarantee — exactly the failure this project already fixed once for
// basePrisma/RLS. Same shape, same reasoning: make bypass a CI failure.
// Phase 7 / CP1 — the Voyage boundary.
//
// Unlike Anthropic there is no SDK import to ban: Voyage's REST API is one
// POST, and pulling in a client library to make it would be more dependency
// than the call is worth. The seam is therefore the base URL itself, which
// only packages/ai/src/embeddings.ts may name — everything above it depends on
// the narrow EmbeddingPort interface.
//
// Same reasoning as the Anthropic ban: an unledgered embedding call would put
// spend outside embedding_generations and outside the school's cost total, so
// bypass should be a CI failure rather than a code-review catch.
const VOYAGE_URL_RESTRICTION = {
  selector: "Literal[value=/api\.voyageai\.com/]",
  message:
    "Do not call the Voyage API directly. Inject EmbeddingService (apps/api/src/common/embeddings), which writes the embedding_generations ledger row and accrues cost onto the school's budget period — see docs/modules/phase-7.md D3/D4. The only permitted file is packages/ai/src/embeddings.ts.",
};

const ANTHROPIC_SDK_RESTRICTION = {
  name: "@anthropic-ai/sdk",
  message:
    "Do not construct an Anthropic client directly. Call AiGenerationService (apps/api/src/common/ai), which enforces the per-school token budget BEFORE the call and writes the required ai_generations ledger row after it — see CLAUDE.md 'AI' hard rules. The only permitted importer is packages/ai/src/client.ts.",
};

export const baseConfig = [
  ...tseslint.configs.recommended,
  {
    plugins: {
      "unused-imports": unusedImports,
    },
    rules: {
      // The unused-imports plugin owns the unused-* surface entirely;
      // disable the typescript-eslint equivalent so the two don't fight.
      "@typescript-eslint/no-unused-vars": "off",
      "unused-imports/no-unused-imports": "error",
      "unused-imports/no-unused-vars": [
        "error",
        {
          // Standard "underscore-prefix means intentional" escape hatch.
          vars: "all",
          varsIgnorePattern: "^_",
          args: "after-used",
          argsIgnorePattern: "^_",
          caughtErrors: "all",
          caughtErrorsIgnorePattern: "^_",
        },
      ],

      // Explicit `any` in signatures = error. Inferred uses = warning,
      // since TS' noImplicitAny already covers the genuinely-unsafe cases.
      "@typescript-eslint/no-explicit-any": "warn",

      // console.log only — info/warn/error are used for observability logs.
      "no-console": ["warn", { allow: ["info", "warn", "error"] }],

      // basePrisma bypasses RLS tenant scoping — it's the raw Prisma
      // client. EVERY tenant-bound DB access MUST go through withTenant
      // (which opens a tx + sets app.current_school_id), or — for
      // documented pre-tenant cases (signup tx, SECURITY DEFINER
      // lookups, schools/roles which have no RLS) — through the
      // explicit allowlist below. A new module importing basePrisma
      // outside the allowlist is, almost always, a tenant-isolation
      // bug. The allowlist override is in this file (see the "files:"
      // override blocks at the end of baseConfig).
      //
      // Adopted in slice 6 cp1 alongside the BullMQ worker work: the
      // worker establishes tenant context via tenantWorker() → withTenant,
      // and we want "skip the wrapper and call basePrisma directly" to
      // be a CI failure, not a runtime hope.
      "no-restricted-imports": [
        "error",
        { paths: [BASE_PRISMA_RESTRICTION, ANTHROPIC_SDK_RESTRICTION] },
      ],
      "no-restricted-syntax": ["error", VOYAGE_URL_RESTRICTION],
    },
  },

  // ---------------------------------------------------------------------
  // basePrisma allowlist — files that legitimately import the raw client.
  //
  // Adding a new entry to this list is a security-relevant decision. The
  // bar is: this file accesses Postgres BEFORE a tenant is known (e.g. it
  // resolves a bearer token), OR it accesses a non-RLS table (schools,
  // roles, sessions), OR it is the helper that defines withTenant. If
  // none of those apply, the file should use withTenant instead — the
  // lint failure is correct.
  //
  // Patterns use **/ so they match regardless of which package is the
  // ESLint root (each app runs ESLint from its own dir; flat-config
  // `files:` patterns are relative to that cwd, so unanchored globs
  // are the safest cross-package form).
  // ---------------------------------------------------------------------
  {
    files: [
      // packages/db: tenant-client.ts defines basePrisma; index.ts re-exports
      // it; seeds and migration helpers run pre-tenant by definition.
      "**/packages/db/**",
      "**/db/src/**",
      "**/prisma/seed.ts",
      "**/prisma/seed.mts",

      // The signed Meta webhook routes using only opaque account IDs and
      // owning school IDs from its provisioned account directory.
      "**/notifications/messaging/meta-webhook.service.ts",
      // Termii's account-level inbox holds opaque references and signed
      // billing data. Exact pre-tenant lookup returns only the school ID.
      // Delivery and wallet updates run under withTenant.
      "**/notifications/messaging/termii-reports.service.ts",
      // Authenticated Paystack pre-tenant inbox. Tenant mutations run in the
      // normal payment, wallet and payroll services.
      "**/payments/paystack-webhook-inbox.service.ts",
      // Top-up recovery enumerates school IDs only, then verifies tenant-scoped intents.
      "**/notifications/messaging/messaging-top-up.service.ts",
      // Voice hang-up recovery: basePrisma lists the IDs of schools whose flag says work is queued (schools has no
      // RLS); every session row is then read and written under withTenant.
      "**/assistant-voice/voice-hangup.service.ts",
      // Cross-tenant retention sweep: basePrisma lists school IDs only.
      "**/notifications/messaging/meta-inbound-history.service.ts",
      // Operator revisions and the shared daily cap are platform metadata.
      // No contacts or messages are read through these global tables.
      "**/notifications/messaging/messaging-review-controls.ts",
      "**/common/messaging-emergency-control.ts",
      "**/common/messaging-spend-limits.ts",
      "**/common/termii/termii.service.ts",

      // Test files: setup/teardown legitimately uses basePrisma to manage
      // test schools (the schools table itself has no RLS). The RLS spec
      // intentionally tests cross-tenant behaviour via basePrisma.
      "**/*.spec.ts",
      "**/*.spec.tsx",
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/__tests__/**",

      // apps/api specific pre-tenant call sites. Each one corresponds to
      // a known SECURITY DEFINER function or a non-RLS table:
      //   - auth.guard.ts            session resolution PRE-tenant
      //   - auth.service.ts          signup tx + login/uniqueness SECURITY DEFINER
      //   - schools.service.ts       schools table is non-RLS (Phase 0 design)
      //   - users.service.ts         reads schools (non-RLS) for status checks
      //   - invitations.service.ts   reads schools + roles (non-RLS) +
      //                              auth_resolve_invitation_by_token_hash (SD)
      // If a NEW callsite needs basePrisma, prove it falls into one of
      // these categories and add it here with a comment that says which.
      //
      // Patterns are unanchored ("**/<name>") because each app runs
      // ESLint from its own working directory; flat-config `files:`
      // patterns resolve relative to that cwd, so an anchored path
      // like "apps/api/src/..." would silently never match when
      // running from inside apps/api.
      "**/common/auth/auth.guard.ts",
      "**/modules/auth/auth.service.ts",
      "**/modules/schools/schools.service.ts",
      "**/modules/users/users.service.ts",
      "**/modules/invitations/invitations.service.ts",
      // web-handoff.service.ts mints and exchanges the single-use, 60-second
      // token that opens the website already signed in. The EXCHANGE is
      // pre-tenant by construction — a browser arrives holding a token and
      // nothing else, so the school is one of the things being resolved, via
      // the auth_resolve_web_handoff_token SECURITY DEFINER function. Same
      // category as the invitation-accept and password-reset call sites
      // above.
      "**/modules/auth/web-handoff.service.ts",
      // health.controller.ts runs GET /health/db PRE-tenant (no auth token,
      // no schoolId). It issues a single SELECT current_user to verify the
      // runtime DB role is app_user (not school_kit). No tenant data touched.
      "**/health/health.controller.ts",
      // partition.service.ts calls SELECT create_audit_log_partition(), a
      // SECURITY DEFINER function that issues CREATE TABLE DDL. Schema-level
      // partition management has no school context — it is pre-tenant by
      // definition, exactly like the auth SECURITY DEFINER call sites above.
      "**/modules/system/partition.service.ts",
      // finance.service.ts — transitionOverdueInvoices is a system cron that iterates
      // all schools. It uses basePrisma to fetch the school list, then calls withTenant
      // per school for the actual invoice updates. No tenant data is accessed via basePrisma.
      "**/modules/finance/finance.service.ts",
      // receipt-retry.service.ts — the receipt safety net (issue #581). Same category: a
      // system cron that iterates every school. basePrisma reads ONLY the `schools` id list;
      // every payment read and every receipt write runs through withTenant per school.
      "**/modules/payments/receipt-retry.service.ts",
      // activation.service.ts — setup reminders (docs/modules/activation.md).
      // Same category: a daily system cron that iterates every school.
      // basePrisma reads ONLY `schools` (the list, and the "stop these
      // emails" stamp); students, staff, the owner and the reminder rows are
      // read and written through withTenant per school. It replaced the
      // one-shot onboarding-nudge.service.ts that held this entry before.
      "**/modules/activation/activation.service.ts",
      // pioneer-reminders.service.ts — Pioneer expiry reminders (Phase B).
      // Same category: a daily system cron that iterates every school.
      // basePrisma reads ONLY `schools` (non-RLS: Pioneer dates/locked
      // price); the owner contact and the reminder audit rows are read and
      // written through withTenant per school.
      "**/modules/plans/pioneer-reminders.service.ts",
      // activation-platform.service.ts — the platform admin's Getting started
      // list: basePrisma reads `schools` only, then withTenant per school.
      "**/modules/activation/activation-platform.service.ts",
      // session-sweeper.service.ts — same category: a daily system cron that
      // iterates every school. basePrisma fetches ONLY the school id list
      // (schools has no RLS); the expired-session deletes run through
      // withTenant per school. No tenant data is accessed via basePrisma.
      "**/modules/system/session-sweeper.service.ts",
      // report-export-sweeper.service.ts — Phase 9 / CP1.1. Same category: a
      // daily system cron that iterates every school. basePrisma fetches ONLY
      // the school id list (schools has no RLS); every read and delete of
      // report_exports goes through withTenant per school.
      "**/modules/reports/report-export-sweeper.service.ts",
      // payment-link-archive-sweeper.service.ts — PR #605 phase 2 / C7. Same
      // category: a 15-minute system cron that iterates every school.
      // basePrisma fetches ONLY the school id list (schools has no RLS);
      // every payment-link read and archive runs through withTenant per
      // school (via PaymentLinkInvalidationService).
      "**/modules/invoices/payment-link-archive-sweeper.service.ts",
      // staged-files-sweeper.service.ts — pre-launch sweep (2026-10-19). Same
      // category: a daily cron that iterates every school. basePrisma fetches
      // ONLY the school id list; every read and delete of
      // assignment_submission_files goes through withTenant per school.
      "**/modules/assignments/staged-files-sweeper.service.ts",
      // scan-rows-sweeper.service.ts (2026-11-12). Same category: an hourly
      // cron listing schools (no RLS); each school's Smart Import rows are
      // cleared under withTenant.
      "**/modules/student-scan/scan-rows-sweeper.service.ts",
      // workflow-proposals-sweeper.service.ts (2026-11-09). Same category: an
      // hourly system cron reading the schools list (no RLS); each school's
      // workflow_proposals go through withTenant.
      "**/common/workflow/workflow-proposals-sweeper.service.ts",
      // reminder-campaign-runner.service.ts (2026-11-09). Same category: a
      // system cron listing schools (no RLS) by stored switch; each school's
      // campaigns are read and processed under withTenant.
      "**/modules/reminder-campaigns/reminder-campaign-runner.service.ts",
      // academic-execution.service.ts (2026-12-09). Same category: a minute
      // system sweep listing the schools (no RLS) flagged as having background
      // academic work; every operation is read and run under withTenant.
      "**/modules/academic-changes/academic-execution.service.ts",
      // parent-summaries.service.ts — Phase 5 / Slice 5. Same category again:
      // sweepWeeklySummaries is a weekly system cron that iterates every
      // ACTIVE school which has opted into parent summaries. basePrisma
      // fetches ONLY the school id list (schools has no RLS); every read of
      // student, attendance, score, guardian and summary data, and every
      // write, goes through withTenant per school. No tenant data is accessed
      // via basePrisma.
      "**/modules/parent-summaries/parent-summaries.service.ts",
      // teacher-reminders.service.ts — notifications v1, part 2. Same
      // category as the three sweeps above: two daily crons iterate every
      // ACTIVE school. basePrisma fetches ONLY the school id list (schools
      // has no RLS); every read of terms, class arms, attendance,
      // assignments and assessments, and every delivery row, goes through
      // withTenant per school. No tenant data is accessed via basePrisma.
      "**/modules/notifications/teacher-reminders.service.ts",
      // Phase 4 / Slice 2 — guardian portal auth. Same category as the
      // staff auth.guard.ts / auth.service.ts / invitations.service.ts
      // entries above: guardian_sessions/guardian_invitations are FORCE
      // RLS, and both call sites resolve a bearer token or an invitation
      // token PRE-tenant via a SECURITY DEFINER function (there is no
      // schoolId to scope to until after the lookup).
      "**/common/auth/guardian-auth.guard.ts",
      "**/modules/portal-auth/portal-auth.service.ts",
      // Platform super-admin — same category as the staff/guardian pairs
      // above: platform-admin.guard.ts resolves a bearer token PRE-tenant
      // via a SECURITY DEFINER function (platform_admin_resolve_session),
      // and platform-admin.service.ts's reads are cross-tenant BY DEFINITION
      // (platform_admin_list_schools/list_users) — there is no single
      // schoolId to scope a withTenant call to.
      // Phase 6 / Slice 3 — student portal auth. Same category as the staff
      // and guardian pairs above: student_sessions and
      // student_portal_invitations are FORCE RLS, and both call sites resolve
      // a bearer token or an invitation token PRE-TENANT via a SECURITY
      // DEFINER function. There is no schoolId to scope a withTenant call to
      // until after the lookup returns one — that is the whole reason those
      // functions exist. Every subsequent read/write in both files goes
      // through withTenant.
      "**/common/auth/student-auth.guard.ts",
      "**/modules/student-portal/student-portal.service.ts",
      // result-checker.service.ts — the PUBLIC Result Checker (Phase 8c /
      // CP6b, docs/modules/phase-8.md §21.0). Its only basePrisma read is
      // `schools` by slug, a non-RLS table, to learn which tenant a public
      // request is for; every read and write after that goes through
      // withTenant. Same category as schools.service.ts above — and the
      // reason the checker needed no SECURITY DEFINER function.
      "**/modules/result-checker/result-checker.service.ts",
      // admissions-public.service.ts — the PUBLIC admission form (Phase 9 /
      // CP7.1, docs/modules/phase-9.md §16). Same category as the Result
      // Checker: its only basePrisma read is `schools` by slug (non-RLS) to
      // learn which tenant a public request is for; every read and write
      // after that goes through withTenant.
      "**/modules/admissions/admissions-public.service.ts",
      // id-cards.service.ts — the PUBLIC QR check and the card's school
      // details (2026-10-19, docs/modules/id-cards-and-store.md §3). Same
      // category: its only basePrisma reads are `schools` (non-RLS), by slug
      // to learn the tenant a scanned code names, and by id for the name,
      // address, phone and logo printed on the card. Every card, student and
      // staff read goes through withTenant.
      "**/modules/id-cards/id-cards.service.ts",
      // mark-stale-payment-links.ts — PR #605 D-M06 operator script. Its only
      // basePrisma use is $disconnect() on exit; every read and write goes
      // through withTenant for the one reviewed school.
      "**/scripts/mark-stale-payment-links.ts",
      // admissions-purge.service.ts — the nightly NDPR purge (CP7.1). Same
      // category as the sweeps above: basePrisma fetches ONLY the school id
      // list; every read and delete goes through withTenant per school.
      "**/modules/admissions/admissions-purge.service.ts",
      // messages-close.service.ts — the nightly 30-day close of quiet
      // conversations (Phase 9 / CP8.1). Same category: basePrisma fetches
      // ONLY the school id list; every update goes through withTenant.
      "**/modules/messages/messages-close.service.ts",
      // email-preferences.service.ts — the PUBLIC unsubscribe link and the
      // signed Resend webhook (Phase 9 / CP8.3). Same category as the Result
      // Checker: its only basePrisma reads are `schools` (non-RLS), by slug
      // or by the id tagged on the email, to learn which tenant the request
      // is for; every read and write after that goes through withTenant.
      "**/modules/announcements/email-preferences.service.ts",
      // event-rsvp.service.ts — the daily RSVP reminder (Phase 9 / CP10.1).
      // Same category as the sweeps above: basePrisma fetches ONLY the school
      // list; every read and write goes through withTenant per school.
      "**/modules/calendar/event-rsvp.service.ts",
      "**/common/auth/platform-admin.guard.ts",
      "**/modules/platform-admin/platform-admin.service.ts",
      // school-deletion.ts (platform-admin tools slice 2, 2026-10-07) only
      // ever receives a transaction client from platform-admin.service.ts —
      // every statement runs inside a tx that has already SET the school's
      // GUC, so RLS bounds it to that one school. It imports basePrisma for
      // the transaction client's TYPE alone.
      "**/modules/platform-admin/school-deletion.ts",
      // school-suspension.ts reads schools.suspended_at — the `schools` table
      // has no RLS (the users.service.ts category above). Called from the three
      // session-creation helpers, after a credential is verified.
      "**/common/auth/school-suspension.ts",
      // cbt-delivery.service.ts — the PUBLIC exam delivery endpoints (online
      // exams CBT2, docs/modules/cbt.md D9). Same category as the Result
      // Checker above: its only basePrisma read is `schools` by slug (no RLS)
      // to learn the tenant; every exam read and write after it runs under
      // withTenant. No SECURITY DEFINER function needed.
      "**/modules/cbt-delivery/cbt-delivery.service.ts",
      // School slug derivation (2026-08-12). Runs PRE-tenant by definition:
      // it picks the slug for a school row that does not exist yet, so there
      // is no schoolId to scope a withTenant call to. It reads exactly one
      // table — `schools`, which has no RLS at all — and selects only `id`
      // to answer "is this slug free?". Previously lived inline inside
      // platform-admin.service.ts (already allowlisted above, same
      // reasoning); it moved out when self-serve signup became a second
      // caller.
      "**/common/slug/school-slug.ts",
      // School addresses (docs/modules/school-addresses.md, 2026-10-22):
      // resolves a school code, current or earlier, before any school is
      // known. Reads `schools` (no RLS) and school_previous_addresses, whose
      // only read policy is USING (true): codes are public. It never writes.
      "**/common/slug/school-code.ts",
      // School website, SchoolKit's side (docs/modules/school-website.md,
      // 2026-10-22). Cross-tenant by definition, like platform-admin.service.ts:
      // its queue reads `schools` (no RLS) for website_open_reports, and its
      // audit rows carry no school. Everything about a school's content runs
      // under that school's GUC through withTenant.
      "**/modules/school-website/school-website-platform.service.ts",
      // Smart Import beta results (docs/modules/smart-student-import.md §9,
      // 2026-10-24), SchoolKit's operator only (PlatformAdminGuard). basePrisma
      // lists the beta schools from `schools` (no RLS); each school's scan
      // counts are then read under that school's GUC through withTenant.
      "**/modules/student-scan/smart-import-beta.service.ts",
      // Setup calls, SchoolKit's side (docs/modules/onboarding-call.md,
      // 2026-10-26), PlatformAdminGuard only. Lists the schools holding a
      // booking from `schools` (no RLS) and writes the platform-admin audit
      // row; each booking is read and changed under its school's GUC.
      "**/modules/onboarding-call/onboarding-call-platform.service.ts",
      // resend-sync.service.ts — platform-admin Resend audience sync: basePrisma
      // lists schools (no RLS) and writes the platform-admin audit row; owners,
      // bookers, preferences and suppressions are read under each school's GUC.
      "**/modules/platform-admin/resend-sync.service.ts",
      // support-access.service.ts — platform support entry (PlatformAdminGuard
      // only), cross-tenant by definition: basePrisma reads `schools` (no RLS)
      // to validate the target school and writes the platform-admin audit row
      // (schoolId null). The support session and the school's own audit row are
      // written under that school's GUC through withTenant; no tenant records
      // are read through basePrisma.
      "**/modules/platform-admin/support-access.service.ts",
      // background-authority.ts — import validate/commit worker authority
      // revalidation for support sessions. Its only basePrisma use is the
      // platform_support_resolve_session SECURITY DEFINER function: the
      // platform admin's user row belongs to a different school, so a
      // tenant-scoped users read is hidden by FORCE RLS. The session row
      // itself is read under the entered school's GUC through withTenant;
      // no tenant records are read through basePrisma.
      "**/common/auth/background-authority.ts",
    ],
    rules: {
      // Exempts basePrisma ONLY. The Anthropic ban is deliberately re-asserted
      // rather than dropped: nothing in this allowlist (auth guards, pre-tenant
      // services, and — importantly — every *.spec.ts) has any business
      // constructing an Anthropic client. Specs in particular must use the
      // injected fake AnthropicPort, not the real SDK; a test that reaches the
      // live API would burn real tokens and depend on a network call.
      "no-restricted-imports": ["error", { paths: [ANTHROPIC_SDK_RESTRICTION] }],
    },
  },

  // ---------------------------------------------------------------------
  // Anthropic SDK allowlist — exactly one file.
  //
  // packages/ai/src/client.ts is the seam: it wraps the SDK behind the narrow
  // AnthropicPort interface that AiGenerationService depends on. Adding a
  // second entry to this list means someone can call Claude without a budget
  // check or a ledger row, which violates two CLAUDE.md AI hard rules at once.
  // There is no legitimate second importer — if a caller needs different
  // request options (streaming, thinking, tools), widen AnthropicPort instead.
  //
  // Must come AFTER the basePrisma allowlist block above so it wins for this
  // path; flat config resolves later blocks last.
  // ---------------------------------------------------------------------
  {
    files: ["**/packages/ai/src/client.ts", "**/ai/src/client.ts"],
    rules: {
      // Exempts the Anthropic SDK ONLY — basePrisma stays banned here.
      "no-restricted-imports": ["error", { paths: [BASE_PRISMA_RESTRICTION] }],
    },
  },

  // ---------------------------------------------------------------------
  // Voyage endpoint allowlist — exactly one file, same shape and same bar as
  // the Anthropic block above.
  //
  // packages/ai/src/embeddings.ts is the seam: it wraps the one POST behind
  // the narrow EmbeddingPort interface that EmbeddingService depends on. A
  // second entry here means someone can spend money with an embeddings vendor
  // without writing an embedding_generations row or accruing the cost onto the
  // school's period — see docs/modules/phase-7.md D3/D4.
  // ---------------------------------------------------------------------
  {
    files: ["**/packages/ai/src/embeddings.ts", "**/ai/src/embeddings.ts"],
    rules: {
      // Exempts the Voyage URL ONLY — every import ban still applies here.
      "no-restricted-syntax": "off",
    },
  },

  // ---------------------------------------------------------------------
  // The AnthropicPort boundary (FD-2b, docs/reviews/agentic-implementation-plan.md
  // §3.3). The SDK ban above stops a second Anthropic client being BUILT; it
  // does not stop code that gets hold of the port from CALLING it, which would
  // skip the budget check and the ai_generations row just as surely. Only
  // apps/api/src/common/ai (AiGenerationService) may name the port or build
  // one; specs may, to inject fakes.
  //
  // A SEPARATE rule key (@typescript-eslint/no-restricted-imports), on purpose:
  // the `no-restricted-imports` key above is replaced wholesale by each
  // allowlist block, and adding a third ban to it would mean re-asserting it in
  // every block. This key has exactly one allowlist, below.
  //
  // Backed by apps/api/src/__tests__/ai-port-boundary.spec.ts, which also
  // catches `.converse(` and the AI_PORT token, which an import rule cannot.
  // ---------------------------------------------------------------------
  {
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@school-kit/ai",
              importNames: ["createAnthropicClient", "AnthropicPort", "AnthropicClientOptions"],
              message:
                "Only AiGenerationService (apps/api/src/common/ai) may build or hold the AnthropicPort: every model call must pass its budget check and write its ai_generations row. Call generate() or runConversationTurn() instead.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "**/common/ai/**",
      "**/packages/ai/**",
      "**/ai/src/**",
      "**/*.spec.ts",
      "**/*.test.ts",
      "**/__tests__/**",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": "off",
    },
  },
];
