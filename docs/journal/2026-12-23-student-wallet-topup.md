# 2026-12-23 — Student wallet top-up (wallet PR2, draft)

## Today's outcome
Parent any-amount wallet top-up implemented on `feat/student-wallet-topup`
from main `82b7d35`, draft PR only — no merge, no deploy, switch stays off.

## Decisions
- `payments.purpose` INVOICE/WALLET + nullable `invoice_id` + CHECK
  (migration `20270326120000_student_wallet_topup`, additive). Wallet money
  is a real payment row so webhook/verify/refund/audit/ledger provenance
  (`sourcePaymentId`) all reuse the existing rails; it reaches an invoice
  only via ledger APPLY, and revenue trajectory excludes it (no invoice).
- Initiation gated on the `student-credit` switch + Paystack subaccount,
  read inside the transaction. The verified-success grant is NOT re-gated:
  money Paystack verified lands even if the school switched the wallet off
  mid-checkout (reference `wallet-topup:{paymentId}`, idempotent).
- No invoice receipt PDF for a top-up (`NOT_APPLICABLE`); email + portal
  history acknowledge it. Receipt issues when credit is applied.
- Portal CTA orders by `paymentPreference`; the school-facing toggle +
  preference setting is wallet PR1, so the payload reports
  PARENT_CHOOSES until PR1 supplies the value. Coordinate migration
  numbering and the preference vocabulary at integration if PR1 also
  claims `20270326120000` / defines its own preference type.
- Onboarding guide / What's new deliberately untouched: schools cannot
  self-enable until PR1, and PR1 owns the announcement copy.

## CI repair (2026-12-24)
- Draft PR #672 CI: api shards 2+3 and e2e shard 5 traced to this PR;
  e2e shard 4 contains no wallet/credit/finance spec (no local repro;
  treat as unrelated until its log says otherwise).
- `PortalFinanceModule` importing `FeatureSwitchesModule` broke the two
  isolated portal-finance controller specs (shards 2 and 3): the service
  injects `ConfigService`, global only via `app.module.ts`. Both specs
  now supply `ConfigModule.forRoot({ isGlobal: true })`, matching the
  portal-payments spec precedent.
- The portal card's aria-label rename ("Credit held for" → "Student
  wallet for") broke `student-credit-ui.spec.ts` (e2e shard 5); updated
  its two locators. The new wallet e2e itself passed 4/4 locally.
- Local-only noise, not CI causes: render specs need Puppeteer Chrome
  (CI installs it), presence rehearsal asserts PostgreSQL 18 (local 16),
  login-lockout Retry-After ticks 5→4 under local load, payment-link
  backoff passed isolated.

## Stuck on
- Nothing in code. Merge order vs PR1 (toggle/preference) and PR3
  (landing) is the maintainer's call; this PR is safe flag-off either way
  but the top-up form only appears once a school is switched on.

## Tomorrow's first task
- Review preview with Voclain; integrate PR1's preference value into the
  portal payload; pilot on the fictional Demo test tenant before any
  real school.
