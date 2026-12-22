# Finance visibility

Owner decision (Voclain, 2026-12-19): money figures are for **owner / admin /
bursar only** by default. Principal, Head Teacher, Vice Principal and
Assistant Head Teacher see **no finance** — including the fees summary their
oversight dashboard used to show — unless an owner/admin switches it on in
**Settings → Finance visibility**, per leadership role or per person.

## Levels

| Level | What they see |
|---|---|
| `OFF` (default) | Nothing. Dashboard finance fields are `null`. |
| `SUMMARY` | Dashboard counts only: invoices fully paid, families still owing. No amounts, no finance endpoints. |
| `READ_ONLY` | Dashboard figures, debtors, invoices, payments, receipts. No recording, refunds or export. |
| `CUSTOM` | Exactly the ticked options. |
| `FULL` | Every option, including reports/export, record payment, refunds, student-credit adjustments. |

Options: `dashboard_summary`, `debtors`, `invoices`, `payments`, `receipts`,
`reports_export`, `record_payment`, `refunds`, `student_credit`.

A **person grant overrides role grants completely** (including switching one
person off while their role is on). With no person grant, role grants union
across leadership roles held. Owner/admin/bursar always see figures and
cannot be switched off here; a bursar still cannot refund unless an admin
grants that person the `refunds` option explicitly.

**Bursar student-credit adjustments (Voclain, 2026-12-23).** The bursar
has almost the same finance privileges as the owner by default, except
where an owner/admin turns it off here. `student-credit.adjust` (manual
grant / adjust / refund-out / reversal / wrong-account / auto-apply
config) is in the bursar grant, so it is **on by default**; the bursar
role is settable in this screen and a bursar role or person grant is
authoritative for the `student_credit` option — FULL or CUSTOM with the
tick keeps adjustments on, OFF / SUMMARY / READ_ONLY / CUSTOM without
the tick switches them off, and clearing the grant ("Use default")
restores on. A person grant overrides the bursar role grant. Figures
and the bursar's other finance permissions are unaffected, and
owner/admin are never switched off by a grant. Grants set before the
option existed (e.g. a bursar CUSTOM [refunds] person grant) now also
switch adjustments off until `student_credit` is ticked — student credit
ships flag-off, so no live privilege is lost. Leadership/teacher reach
adjust only via an explicit FULL / `student_credit` grant, like refunds.

## How it is enforced (server first)

- Grants live in the tenant table `finance_visibility_grants`
  (migration `20270316120000_finance_visibility_grants`, FORCE RLS).
  System roles are global rows, so this is not a role-permission edit.
- `PermissionsGuard` resolves the grant per request. A handler a grant may
  open carries `@FinanceOption("invoices")` (etc.) beside its ordinary
  `@Permissions`. A grant **never** satisfies an unmarked handler, so
  `invoice.issue`, `invoice.cancel`, `finance.debtors.remind`, payment-link
  creation, receipt re-issue/retry, fee catalog, expenses, payroll and
  discounts stay with the roles that hold them today.
- Marked handlers: finance dashboard / revenue trajectory / collection by
  level (`dashboard_summary`), debtors + fee-risk (`debtors`), invoice
  list/detail/PDF + student balances (`invoices`), payments
  list/detail/reconciliation + payment-link reads (`payments`), receipts
  list/URL (`receipts`), bulk invoice PDF (`reports_export`), manual
  payment recording (`record_payment`), refunds (`refunds`),
  student-credit adjustments (`student_credit`).
- Student-credit adjust is the one deny path: the bursar passes the guard
  on role permission, so the controller re-checks
  `assertStudentCreditAdjustAllowed` (person grant, else bursar role
  grant, else default on; owner/admin exempt).
- Services that re-checked the owner/admin/bursar role (student balances,
  receipts) now re-check default-viewer-or-option (`assertFinanceOption`).
- `GET /dashboard` nulls `fees` / `outstanding`, empties
  `collectionByGroup`, and adds `financeSummary` counts for SUMMARY-and-up
  viewers. The debtors alert, invoiced ratio, last-payment time and
  fee-structure blocker follow the same resolution. Bank-transfer pending
  claims stay owner/admin/bursar.
- `/auth/me` adds the grant's permission strings to the effective set for
  nav/button filtering only; the guard re-checks the option itself.
  `reports_export` maps to `export.table`, not `reports.export` (which
  would also open academic report exports).
- Settings API: `GET/PUT/DELETE /finance-visibility`,
  `finance-visibility.manage` (owner/admin) plus a service role re-assert.
  Every set/clear writes an audit row (`finance.visibility.update` /
  `.clear`) in the same transaction with before/after.

## Known limits

- Invoice detail shows payment rows only through the payments endpoints
  (separately gated); invoice amounts themselves are part of the
  `invoices` option.
- Print buttons on finance lists (debtors, invoices, expenses) share the
  export menus' `export.table` gate, so READ_ONLY / no-`reports_export`
  viewers get neither export nor print in the UI. This is UI consistency,
  not a security boundary: rows already on screen can still be printed
  with the browser's own print command, and a viewer who also holds a
  duty carrying `export.table` (e.g. teacher/HOD) will see both controls.
  Bulk invoice PDF remains server-gated by `reports_export`.
- A custom school role that an admin deliberately grants a finance
  permission directly still passes by role permission — that is the
  existing custom-role system, unchanged.
- Assistant finance tools keep requiring `finance.dashboard.read` /
  `finance.debtors.read`; a dashboard-summary/debtors grant opens them,
  SUMMARY does not.

## Tests

- `finance-visibility.spec.ts` — resolver per role/level/person override;
  `studentCreditAdjustDisabledByGrant` matrix (bursar default on, role/
  person grant off, person override, owner/admin exempt).
- `permissions.guard.spec.ts` — principal off/SUMMARY denied, READ_ONLY
  opens marked reads only, person OFF overrides FULL role, bursar refund;
  student-credit adjust bursar default on / grant off / teacher denied /
  owner+admin on / principal READ_ONLY denied.
- `dashboard.service.spec.ts` — leadership roles get null figures by
  default, SUMMARY counts, READ_ONLY figures + debtors alert.
- `finance-visibility.service.spec.ts` — owner/admin only, audit rows,
  person override and clear fallback.
