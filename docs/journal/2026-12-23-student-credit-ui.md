# 2026-12-23 — Student credit bursary + parent UI (draft, flag off)

## Today's outcome
Bursary/parent UI for student credit on current main (`0fb6b4a`, PR #668
merged Phase A+B), draft PR only — no merge, deploy or flag enablement.

## Decisions
- Finance → Student credit section: student search, balance, ledger,
  grant-from-unapplied, apply, manual grant/adjust, refund-out, entry
  reversal, wrong-account move (evidence + reason), auto-apply config.
- Flag off + no entries: nav hidden, page blocked with no forms. Flag
  off + entries: ledger/refund/reverse reachable, new-credit flows
  hidden — credit is never stranded.
- Config/balance DTOs gained `canAdjust` (server-resolved: bursar by
  default, admin switch-off in finance visibility hides adjust forms;
  controller re-check unchanged) and config gained `hasCreditEntries`.
- Parent card renders only from `creditBalanceKobo`/`creditEntries`;
  student portal untouched.
- Every mutation carries a per-form idempotency reference.

## Tests
- Web unit: visibility/action helpers.
- API guard spec: `studentCreditAdjustState` matrix (bursar default,
  role OFF, person override, teacher, principal READ_ONLY/FULL).
- Mocked Playwright e2e (fictional): grant/apply at 360/390/1440,
  adjust/refund/wrong-account/config, flag-off blocked, flag-off with
  entries + adjust off, parent card present/absent.

## Tomorrow's first task
Maintainer preview of the draft PR; pilot enablement stays a separate
decision. Partner API/webhooks remain Phase C.
