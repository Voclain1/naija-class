# Finance 2.0 application review

This draft implements the [approved Round 2 direction and preservation matrix](https://github.com/Voclain1/naija-class/pull/587) against the existing app. The staff shell and every finance URL are reused. Financial calculations, API contracts and server-side payment authorization retain their existing implementation.

| Area | Application change | Review coverage |
| --- | --- | --- |
| Workspace | Rounded priority links wrap within the staff shell. Secondary destinations are grouped and use their own permissions. Record payment sits outside the navigation landmark. | Eight-width Chromium checks and existing real-session section-row regression. PR #586 remains open and its shared SectionTabs changes can land independently. |
| Overview and student search | Search appears above the KPI and analytical sections on all widths. Search uses the existing student-balances endpoint and its issued invoice semantics. Payment history and payable invoice shortcuts use the invoice’s existing payment surfaces. | Chromium fixtures for name, admission number, no current invoice, paid and unpaid current invoices, earlier arrears and read-only roles. Existing API tests cover server-side tenant and term scoping. |
| Register and debtors | Human-readable status and a dedicated balance in the register. Debtor balance emphasizes overdue status and retains risk, reminder, export and payment plan controls. | Browser-rendered examples, existing core finance workflow tests. |
| Individual invoice | Transfer alert at the top, identity and statement totals before collection tools, deep links to history and the authorized record-payment form. | Browser-rendered examples and deep-link focus tests. Payment links, instalment, receipt, refund, cancellation and reconciliation handlers are reused. |
| Verification | Desktop queue and review remain side by side. Selecting a claim on compact screens enters a focused details panel with an explicit queue return. | Browser-rendered queue and claim fixture. Approval, reject, evidence, matching and receipt handlers retain their existing flow. |
| Billing, expenditure and settings | Shared finance styling and access navigation extend to fees, charges, discounts, reminders, expenses, payroll and record payment. Payment settings gets a compact header. | Statically inspected. End-to-end write flow coverage still needs an isolated seeded run. |
| Guardian checkout | Hide the redundant whole-balance action and the Paystack note while checkout is open. | Narrow conditional UI change. Full guardian checkout regression remains an integration gate. |

The screenshots come from the running Next.js application with a fictional local API fixture. They do not exercise a real database, provider, receipt renderer, payment, or authenticated backend.

## Browser captures

| Screen | Desktop | Mobile |
| --- | --- | --- |
| Overview | [1440](screenshots/overview-1440.webp) | [390](screenshots/overview-390.webp) |
| Invoice register | [1440](screenshots/invoices-1440.webp) | [390](screenshots/invoices-390.webp) |
| Individual invoice | [1440](screenshots/invoice-1440.webp) | [390](screenshots/invoice-390.webp) |
| Debtors | [1440](screenshots/debtors-1440.webp) | [390](screenshots/debtors-390.webp) |
| Payment verification | [1440](screenshots/verification-1440.webp) | [390](screenshots/verification-390.webp) |

The running app was also captured in dark mode. Each link opens an actual browser capture with the same fictional API setup.

| Screen | Desktop dark | Mobile dark |
| --- | --- | --- |
| Overview | [1440](screenshots/overview-1440-dark.webp) | [390](screenshots/overview-390-dark.webp) |
| Invoice register | [1440](screenshots/invoices-1440-dark.webp) | [390](screenshots/invoices-390-dark.webp) |
| Individual invoice | [1440](screenshots/invoice-1440-dark.webp) | [390](screenshots/invoice-390-dark.webp) |
| Debtors | [1440](screenshots/debtors-1440-dark.webp) | [390](screenshots/debtors-390-dark.webp) |
| Payment verification | [1440](screenshots/verification-1440-dark.webp) | [390](screenshots/verification-390-dark.webp) |

## Reproduce

Start the web app in isolation on port 3001 with `NEXT_PUBLIC_API_URL=http://127.0.0.1:4100/api/v1`. The browser intercepts the fixture API. Run `python3 docs/reviews/finance-2.0/integrated/check.py --output /tmp/finance-integrated` with Playwright and system Chromium installed. Pass `--theme dark` for dark mode.

Acceptance still requires exact-head CI and a seeded integrated run of the preservation matrix, including payment mutations, receipts, tenant isolation, dark mode, the secondary operational pages and the guardian portal.

## PostgreSQL-backed acceptance

The Finance workspace Playwright spec exercises the production-built staff app against the seeded PostgreSQL 18 CI service. It generates two terms of fictional invoices, records payments through the existing API and checks current paid, partially paid and unpaid results, no-invoice students, historical outstanding and settled-history exclusion. The overview is checked at all eight widths in both themes. Intended artifact coverage also includes billing, charges, discounts, reminders, record payment, expenses, payroll and payment settings at phone and desktop widths. The CI artifact is named `finance-workspace-previews-<shard>` and is retained for fourteen days on successful or failed runs.

| Preservation area | Evidence added in this revision | Remaining verification |
| --- | --- | --- |
| Billing, charges and discounts | Compact shared headings and existing operation surfaces | Seeded browser capture and fee assignment workflow |
| Reminders and record payment | Shared headers, retained selectors and existing permissions | Seeded capture, individual and bulk reminder actions |
| Expenses, payroll and payment settings | Existing cohesive layout captured by the added spec | Seeded capture and protected write flows |
| Search and financial prominence | Invoice-level billed, paid and outstanding fields by period, with exact server values | New seeded Playwright acceptance run |
| Financial operations | Existing server and database modules untouched | API and Playwright financial regressions, receipts, reconciliation and cross-school access |
