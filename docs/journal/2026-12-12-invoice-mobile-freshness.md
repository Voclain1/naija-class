# 2026-12-12 — Invoice lifecycle: mobile freshness correction (PR #605)

Scoped journal for the D-E05 mobile freshness correction. Implementation
lead: this session. Codex independently owns migration ordering
(OUT_OF_ORDER_MIGRATION), release engineering verification, financial
integrity auditing and production diagnostics — no migration identity or
release-tooling change is made here.

## Finding

Phase 8 proved the accepted ≤5-minute family-fees staleness bound did not
hold on the student-home owed line: `apps/mobile/app/me/index.tsx`
observed the same `["me","fees"]` query as My fees with
`staleTime: 30 * 60_000`, so a 6-minute-old cache still showed a
cancelled invoice as outstanding on home. Display-only (every money path
is server-gated; `canPay` is false for CANCELLED/PAID/REFUNDED/DRAFT),
but it contradicted the written bound.

## Change

One shared bound, `FAMILY_FEES_STALE_TIME_MS = 5 * 60_000` in
`apps/mobile/src/lib/family/fees.ts`, now used by every family
fee/invoice observer: student home (`app/me/index.tsx`, was 30 min),
My fees (`app/me/fees.tsx`, was a local 5-min constant), guardian home
per-child invoices (`app/students/index.tsx`, was a literal 5 min).
Guardian child page already refetches on every mount. Audit of all other
mobile fee/invoice/payment/collection/debtor/receipt queries: all
≤5 min (most ≤1 min); bank-details (30 min) is receiving-account
configuration, not invoice state, and is unchanged.

Regression: `apps/mobile/src/lib/family/fees-freshness.spec.ts` (4 tests)
pins the bound, the screens' use of it, and executed TanStack Query
cache behaviour — remount inside the bound serves cache (accepted
residual), remount after expiry refetches and the cancelled invoice
drops out of the owed total; reconnect refetches a stale mounted query;
focus/foreground does not (policy: `refetchOnWindowFocus: false`, no
AppState→focusManager wiring); no timer refreshes a continuously
mounted screen.

## Limitation, stated plainly

`staleTime` alone does not guarantee periodic refresh while a screen
stays continuously mounted, and offline the persisted copy stands
(labelled by FreshnessLabel). The bound is: online remount or reconnect
after five minutes shows fresh data. Device/emulator verification of
D-E05 remains outstanding (no device tooling in the implementation
environment); it is not marked passed.

## Coordination

- Codex: migration ordering/identities, release classification and
  rollback compatibility, production diagnostics (corrected operator
  runbook supplied for independent review), financial integrity audit.
- This session: mobile freshness correction, regression tests, D-E05
  verification evidence, acceptance matrix. Sole implementation owner
  of the active PR #605 branch until further instructions.
- D-R12 financial export remains deferred to a separate PR (scope
  deferral, not a passed test). PR #605 stays draft; no merge, deploy,
  production marking/migration or financial modification.
