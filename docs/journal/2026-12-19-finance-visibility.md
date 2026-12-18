# 2026-12-19 — Finance visibility

## Today's outcome
Draft PR: finance figures owner/admin/bursar only by default;
Principal/Head/deputies off (dashboard included) unless an admin enables
per role/person — OFF / SUMMARY counts / READ_ONLY / CUSTOM options / FULL.
Spec: `docs/modules/finance-visibility.md`.

## Decisions
- Base `main` `ec573ddf75fb9c4a81c4cb8155b8d23c393615d5`. Open PRs checked:
  #624 deps, #623 report sign-off (minor dashboard-page overlap), #619/#621
  Smart Attendance. No finance-visibility work in flight.
- Grants in a new tenant table (`finance_visibility_grants`, migration
  `20270316120000`, after latest `20270315120000`), not role-permission
  edits: system roles are global.
- Person grant overrides role grants completely. SUMMARY = paid/debtor
  counts, no amounts, opens no endpoint. Bursar refund only via explicit
  person grant. `reports_export` maps to `export.table`, not
  `reports.export`.
- Server gates first (`PermissionsGuard` + `@FinanceOption`, dashboard
  nulling); nav/dashboard/settings UI filter on top. Audit on every change.

## Stuck on
- Nothing. Draft only: no merge/deploy without Voclain's approval; what-changed
  entry only after approval.

## Tomorrow's first task
- Review CI on the draft head; fix forward on the same branch if red.
