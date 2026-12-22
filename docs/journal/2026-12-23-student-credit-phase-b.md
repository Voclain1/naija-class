# 2026-12-23 — Student credit Phase B (draft, flag off)

Scoped handoff for the student-credit workstream (parallel-development
protocol §4). Base: main `5704b270`, Phase A head `3915633` on
`feat/student-credit-phase-a`, draft PR #668. Local commit only — not
pushed, no merge, no deploy, no school switched on. The `student-credit`
switch remains off by default; flag-off behaviour is unchanged.

## What landed

- Excess hooks: Paystack checkout, payment link, verified bank transfer
  and manual overpayment with explicit `confirmCredit` grant the surplus
  as credit (reference `credit-grant:{paymentId}`) when the switch is on.
  Student lock is taken before the invoice lock (`prepareExcess`) to keep
  the global lock order against concurrent applies.
- Exception closure: a grant closes the payment's reconciliation
  exception `RESOLVED_BY_CREDIT` (migration `20270323120000` widens the
  CHECK) or reduces its `unappliedKobo`; reversing a grant reopens it.
  Finance revenue-trajectory unapplied total excludes net grants.
- Auto-apply config per school (`schools.student_credit_auto_apply`,
  default `OFF`): `ON_INVOICE_ISSUE` / `OLDEST_ARREARS_FIRST`, applied in
  the issue transaction for term generation, supplementary/store charges
  invoices; bulk students sorted by id for lock ordering.
- Refund-after-grant/apply: applications reversed newest-first, then
  grants, in the refund transaction before the provider call; blocks with
  `STUDENT_CREDIT_REFUND_BLOCKED` when credit was paid out or moved
  wrong-account. Invoice cancel blocked while credit is applied
  (`INVOICE_HAS_CREDIT_APPLIED`), allowed after reversal.
- Controller `/student-credit/*`: read (`payment.read`), grant/apply
  (`payment.record`, bursar included), manual grant/adjust/refund-out/
  reversal/wrong-account/config (`student-credit.adjust` + owner/admin
  role re-check; bursar deliberately excluded, like `payment.refund`).
  Permission in `ALL_PERMISSIONS`, admin seed, migration grant to the
  admin system role.
- Parent visibility: guardian invoice payload carries `creditBalanceKobo`
  + ledger lines and per-payment `creditGrantedKobo`; student portal
  carries none. Receipt and confirmation email say "held as credit on the
  student's account" instead of unapplied/awaiting-reconciliation.
- `computeInvoiceStatus` extracted to `invoice-status.ts` to break the
  PaymentsService ↔ StudentCreditService import cycle.

## Deferred, with reasons

- Bursary UI (balance/ledger/apply modal/wrong-account wizard) and parent
  portal credit card rendering: deferred to a preview-first UI pass —
  design needs Voclain's preview approval, and the flag is off so no
  school sees a change. The API + portal payload above are the contract.
- Partner API/webhooks: Phase C, unchanged.
- Existing unapplied exceptions are not backfilled; grantable manually
  per school after opt-in (module doc §7).

## Evidence

Recorded in the parent handoff: unit spec (25 tests, lock-modelling
fake), real-Postgres integration spec (4 tests: manual/bank excess
flag on/off, refund after apply, auto-apply oldest-arrears, append-only
trigger), targeted payments/refunds/webhook/invoice/bank-transfer/
finance/portal/permissions specs, API typecheck. Nothing merged,
deployed or production-verified.

Addendum (2026-12-23, Voclain): bursar has almost the same finance
privileges as the owner by default, except where owner/admin turns it
off in settings. `student-credit.adjust` is now granted to bursar
(`PHASE_3_BURSAR_PERMISSIONS`, migration
`20270324120000_student_credit_bursar_grant`); the off switch is
Settings → Finance visibility (`student_credit` option, bursar
role/person grant), re-checked in the controller. The owner/admin-only
note above is superseded. Flag remains off; draft PR #668.
