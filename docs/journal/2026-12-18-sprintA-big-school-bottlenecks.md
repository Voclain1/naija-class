# Sprint A — big-school bottlenecks (2026-12-18)

Owner: Muse (Sprint A workstream). Base main 8835d20c. Branch
`fix/sprintA-big-school-bottlenecks`. Draft PR, no merge/deploy without
Voclain. Audit: workspace bottleneck-audit (big-school model 5k students,
150 staff, one NAT).

## Scope / claims
- Rate-limit rekey (app.module, cbt-delivery-app.module — overlaps #619
  app.module claim, coordinate), throttle identity, auth/guardian/student
  guards, credential controllers, health/email-preferences SkipThrottle.
- DB pool/timeouts/metrics (packages/db prisma-client/index, .env.example).
- Legacy fee reminders queued via campaign journal (finance controller/
  service/module, reminder-campaigns, types, web/mobile callers, e2e).
  Voclain approved reversing CLAUDE.md standing rule; updated same PR.
  Migration 20270308120000_legacy_reminder_queue (after #619 20270304-06
  and #637 20270307; renumber if merge order changes). Schema overlap
  #619/#637 additive only.
- Dashboard SQL aggregates (dashboard.service internals, finance-totals/
  collection-by-group; overlaps #636 dashboard.service term scoping —
  response shape preserved, rebase predicates; #623 page untouched).

## Decisions
- reminder-campaigns switch gates reviewed flow only; legacy endpoint
  queues regardless (else standing button stops for all schools).
- Exactly-once NOT claimed; UNKNOWN never auto-retried.
- Login cross-account bound 600/min/address; IP ceiling 12000/min/route.

## Env checklist (production, no values in chat)
DATABASE_POOL_MAX current value (unset→10/process or set 10);
DATABASE_URL no timeout/options params; THROTTLE_IP_CEILING_PER_MINUTE
optional; REMINDER_DEDUPE_WINDOW_MINUTES optional (15);
MESSAGING_LEGACY_SMS_AUTHORIZATIONS still names FEE_REMINDER.
Rollback env-only for pool/timeouts; reminders code rollback leaves
RUNNING campaigns needing worker/manual halt. Ship API+web+mobile together.

## Verification
Local syntax/pure specs only (no pnpm/DB in agent env); CI is verification.
Parent browser-checks CI. Load-test gate still required before big-school
go-live promise.
