# 2026-12-23 — Student credit backfill tool (draft, flag off)

Scoped handoff for the student-credit workstream (parallel-development
protocol §4). Base: main `0fb6b4a` (PR #668 merged), branch
`feat/student-credit-backfill`, draft PR. No merge, no deploy, no school
switched on, and the tool has not been run against production. The
`student-credit` switch remains off by default; flag-off behaviour is
unchanged. Open PRs at preflight (#623 dashboard, #652 dependabot) do
not overlap these paths; no schema/migration/shared-contract changes.

## What landed

- Operator backfill for existing unapplied exceptions
  (`apps/api/scripts/backfill-student-credit.ts` +
  `student-credit-backfill.ts` / `.args.ts`, module doc §7): one reviewed
  school per invocation, dry-run by default (works flag-off for pilot
  review), `--apply` requires a platform-admin actor, the exact
  `--confirm-school-id`, and the school's switch on. Grants go through
  `StudentCreditService.grantFromUnapplied` — same locks, double-count
  invariant, exception close-down and per-grant audit as the live excess
  paths — with deterministic reference `credit-backfill:{paymentId}`, a
  `student-credit.backfilled` batch summary audit, one tenant
  transaction per `--limit` batch (default 100, max 500), candidates in
  student-id order.
- Conservative planning: only open exceptions with `unappliedKobo > 0`
  resolving to exactly one SUCCESS payment whose still-unapplied
  remainder equals the exception amount. Unresolvable / reversed /
  duplicate / amount-mismatch / prior-backfill-grant rows are skipped
  with reasons for a human. Re-running is idempotent: granted exceptions
  leave the open queue.
- Partner API foundation check: none exists on main — no partner module,
  school-scoped API keys or outbound webhook delivery/signing (inbound
  Paystack/Meta only). Phase C credit endpoints/webhooks therefore wait
  on that foundation; recorded in module doc §6.2/§9. The enterprise
  sample document (outside the repo) carries the intended credit payload
  additions as draft-only shapes.

## Deferred, with reasons

- Bursary/parent UI and partner API/webhooks: unchanged, Phase C.
- Running the backfill for any real school: only at pilot enablement,
  dry-run reviewed first, on the maintainer's word.

## Evidence

Unit specs `student-credit-backfill.spec.ts` +
`student-credit-backfill.args.spec.ts` (planning, skip reasons, limit,
flag-off refusal, grant + audit, idempotent rerun, argument guards) run
in CI on the draft PR; exact check results are recorded on the PR.
Nothing merged, deployed or production-verified.
