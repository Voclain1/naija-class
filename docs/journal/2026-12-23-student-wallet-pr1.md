# 2026-12-23 — Student wallet PR1 (draft, off by default)

## Outcome
Draft PR only from main `82b7d35` — no merge, deploy or enablement.
Owner/admin self-serve student wallet toggle (reuses the stored
`student-credit` switch; `FEATURES_DISABLED` still wins), payment
preference (`INVOICE_FIRST` default / `WALLET_FIRST` / `PARENT_CHOOSES`,
additive migration `20270326120000`), Finance settings card with
confirm, always-discoverable Finance → Student wallet, one-time
dismissible owner/admin/bursar banner, staff + parent What's new
entries, help-guide section (index regenerated).

## Decisions
- Bursar reads config/preference and runs the ledger; only owner/admin
  changes toggle/preference (role re-fetched server-side).
- Auto-apply keeps the existing bursar adjust path.
- Copy is honest about PR2: parents still pay invoices as today; the
  preference is stored for the top-up flow and moves no money itself.
- Banner dismissal is per school + user in the browser (setup-intro
  precedent); it repeats on a new browser/device.

## Verification
Recorded in the PR body with exact commands/results and CI links.
