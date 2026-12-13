# 2026-12-12 — Historical payment-link marking pass (PR #605 Q17 / D-M06)

Scoped handoff for the `phase6-links` worktree (base `64b6da6`, stacked on
PR #605 `fix/invoice-lifecycle-cleanup`). Local commit only — not pushed,
not merged, not deployed. No production access or execution.

## What was built

- `apps/api/src/modules/invoices/payment-link-marking-pass.ts` — Q17
  inventory (`planStalePaymentLinkMarking`, read-only) and the D-M06 marking
  pass (`applyStalePaymentLinkMarking`): LIVE links on CANCELLED invoices,
  one school per invocation, conditional claim
  `{ id, schoolId, status: "LIVE" }`, `invalidatedAt` stamped (COALESCE),
  hosted URL cleared, one `payment-link.marked-for-archive` audit row per
  marked link attributed to the operator. The C7 sweeper then archives at
  the provider; the pass itself makes no provider call.
- `payment-link-marking-pass.args.ts` + `apps/api/scripts/mark-stale-payment-links.ts`
  (`pnpm --filter @school-kit/api mark-stale-payment-links`) — dry-run by
  default; `--apply` requires an active platform-admin actor and
  `--confirm-school-id` repeating the reviewed school.
- `PaymentLinksService.get()` no longer presents a LIVE URL for a
  DRAFT/CANCELLED/REFUNDED invoice (historical LIVE rows included), while
  preserving ARCHIVE_PENDING staff visibility.
- ESLint `basePrisma` allowlist entry for the operator script
  (disconnect-only; all data access via `withTenant`).

## Evidence (isolated PG 18.7 + Redis, fictional fixtures only)

- New spec `payment-link-marking-pass.spec.ts`: 6/6 — args guards, Q17
  dry-run exactness + no-change, no-URL/create-refusal before marking,
  apply marks only eligible (2 of 8 shapes; other tenant untouched),
  idempotent re-run, late verified provider payment recorded unapplied
  (`PAYMENT_LINK_INVALIDATED`, OPEN exception, reconcilable).
- Regression with `payment-links.service.spec.ts`,
  `payment-link-archive-sweeper.service.spec.ts`,
  `payment-request-webhook.spec.ts`: 29/29 total.
- CLI exercised end-to-end on fictional rows: dry-run eligible 1,
  unauthorised `--apply` refused, authorised apply marked 1, follow-up
  dry-run eligible 0.
- Full `apps/api` typecheck clean.

## Still required before any production use

Maintainer approval of the pass, the production Q17 dry-run inventory
review per school, then operator-run apply per school (see
`phase6-payment-link-remediation.md` in the coordinator workspace).
Production marking was NOT authorised or executed in this session.
