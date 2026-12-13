# 2026-12-13 — Checkout 2.0 frontend/mobile integration

Stacked on backend PR #614 (`feat/checkout-v2-backend` @
`a5fdaf61447cb99eb5e876ebaeef71b9bd97cbb9`, contract
`docs/checkout-v2-api.md`). Issue #613. Frontend/mobile only; no backend
contract, migration or payment-processing changes. Backend defects found are
recorded in the PR body for Codex, not fixed here.

## What changed

- Public checkout (`apps/portal` `/pay/[token]`): mobile-first redesign;
  only backend-available methods (Paystack-only / bank-transfer-only / both /
  neither = contact school); explicit selection, never auto-redirect;
  partial amounts; stable `requestId`, duplicate-click guard, same-tab
  redirect to validated Paystack URL, sessionStorage return pairing,
  `/pay/return` (incl. school-domain `/parents/pay/return`) with scoped
  server verification, backoff polling, pending/success/failed/reversed/
  uncertain states, `allocatedKobo` distinguished from funds received,
  zero-allocation reconciliation state with no ordinary receipt, verified
  receipt download. Existing direct-bank-transfer flow preserved intact.
  Portal proxy extended with exactly the three online endpoints.
- Staff links (web + mobile): canonical public-link create/list/revoke
  everywhere (invoice, instalments, debtors WhatsApp, reminders, mobile
  collections); shared URLs are SchoolKit `/pay/<token>` only, shown once at
  creation, never reconstructed from listing/hashes; explicit create-new;
  legacy provider requests retained as clearly-labelled legacy management,
  never the default share.
- Guardian portal + mobile: consistent explicit method selection on
  authenticated endpoints (no public-capability substitution), no
  auto-redirect/auto-checkout, duplicate-click locking, stale-balance 409
  refresh, return/deep-link navigation with server verification, received
  vs allocated copy. PR #612 navigation preserved.

## Evidence / gates

Authored without local execution (environment execution-risk restriction);
hosted CI at the exact pushed head is the execution evidence and is recorded
in the PR body. Playwright checkout specs use fictional records and mocked
providers and capture desktop/mobile screenshots as test artefacts.
No merge or deployment without maintainer approval; backend and frontend
must be qualified together before production.
