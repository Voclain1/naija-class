# Finance 2.0 design review

Design gate for [issue #585](https://github.com/Voclain1/naija-class/issues/585). Source audited at production baseline `832a466e5d54f281ef2dad52fa279c0b745a5868`. The [preservation matrix](audit.md) inventories production behavior and defines checks for later implementation.

The [interactive prototype](prototype/index.html) uses fictional student, invoice and transfer records. Links between the five review screens work. Search, period and status filters, reminder selection and the statement verification gate run locally. Financial actions open explanatory review dialogs. Nothing connects to SchoolKit or sends a payment or reminder. Navigation labels for the remaining areas show their proposed location.

## Design previews

| Screen | Desktop · 1440px | Mobile · 390px |
| --- | --- | --- |
| Finance overview | [Desktop](screenshots/overview-1440-light.webp) | [Mobile](screenshots/overview-390-light.webp) |
| Invoices | [Desktop](screenshots/invoices-1440-light.webp) | [Mobile](screenshots/invoices-390-light.webp) |
| Individual invoice | [Desktop](screenshots/invoice-1440-light.webp) | [Mobile](screenshots/invoice-390-light.webp) |
| Debtors | [Desktop](screenshots/debtors-1440-light.webp) | [Mobile](screenshots/debtors-390-light.webp) |
| Payment verification | [Desktop](screenshots/verification-1440-light.webp) | [Mobile](screenshots/verification-390-light.webp) |

**Dark mode · 1440px** [Overview](screenshots/overview-1440-dark.webp) · [Invoices](screenshots/invoices-1440-dark.webp) · [Individual invoice](screenshots/invoice-1440-dark.webp) · [Debtors](screenshots/debtors-1440-dark.webp) · [Verification](screenshots/verification-1440-dark.webp)

| Interaction | Desktop | Mobile |
| --- | --- | --- |
| Expanded finance navigation | [Desktop](screenshots/expanded-navigation-1440-light.webp) | [Mobile](screenshots/expanded-navigation-390-light.webp) |
| Selected debtor scope | [Desktop](screenshots/debtor-scope-1440-light.webp) | [Mobile](screenshots/debtor-scope-390-light.webp) |
| Generate invoices | [Desktop](screenshots/generate-dialog-1440-light.webp) | [Mobile](screenshots/generate-dialog-390-light.webp) |
| Reject transfer | [Desktop](screenshots/reject-dialog-1440-light.webp) | [Mobile](screenshots/reject-dialog-390-light.webp) |
| Transfer queue | [Desktop](screenshots/transfer-queue-1440-light.webp) | [Mobile](screenshots/transfer-queue-390-light.webp) |

To open the prototype locally, serve this directory over HTTP and visit `prototype/index.html#overview`. The capture script starts its own loopback server.

```sh
python3 docs/reviews/finance-2.0/prototype/check.py --chromium /usr/bin/chromium
```

## Round 2 navigation

The SchoolKit application sidebar stays on desktop and opens from Workspace menu on small screens. Rounded finance buttons appear across the top of the workspace. Overview, Fees, Invoices, Debtors and Payment verification are visible by default. More finance groups Payment reminders, Extra charges, Discounts, Expenses, Payroll and Payment settings. Each destination uses its existing access rule during integration. Record payment stays with the page and invoice actions. The prototype represents the bursar view, and unrelated modules and unbuilt destinations are illustrative.

On phones, buttons wrap in reading order and the expanded group opens inline. Selecting a transfer opens the claim review with a queue return link. The desktop queue and review stay side by side. Invoice and debtor rows retain field labels and amounts when stacked.

## Financial scope

The overview design maps to `FinanceDashboardDto`, `RevenueTrajectoryDto` and the existing class collections response. Term dashboard collections are the issued invoices’ posted allocations, and net position subtracts term-scoped expenses. Production trajectory uses the contract’s existing period buckets and accounting scope. The static chart uses six fictional buckets. The unapplied amount is shown separately using the trajectory contract’s unapplied cash field. The pending transfer alert is school-wide, subject to the current finance role gate, and excluded from collected amounts. Keep totals, printing and exports wired to their authoritative sources during integration.

## Workflow changes proposed for approval

| Journey | Proposed progression |
| --- | --- |
| Record payment | Search by student or admission number → select an invoice or instalment → record verified amount and method → receipt or recovery state. Preserve the outstanding context between steps. |
| Verify transfer | Pending alert or filtered queue → claim and linked invoice → private evidence and duplicate review → independent bank statement check → approve or reject → receipt/retry when eligible. |
| Collect arrears | Scope debtors → select recipients → review excluded payment plans, channels, cost and timing → approve the existing reminder run or campaign → audit outcomes. |
| Manage invoice | Search or open ledger → review student, term, status and balance → contextual links, reminders and instalments → payments, receipts and reconciliation. Keep cancellation and reversal explicit. |

## Implementation after design approval

1. Introduce the finance workspace shell and navigation mapping. Verify routes, redirects, module gates, role-specific navigation, focus and back/forward behavior. Coordinate with the independent wrapping fix in [PR #586](https://github.com/Voclain1/naija-class/pull/586).
2. Build Overview, invoice register and detail, verification and debtors using existing service hooks, permissions and responsive components. Test posted versus pending amounts, old arrears, term changes and failed or empty requests.
3. Apply the shared patterns to Record payment, fees, charges, discounts, reminders and their nested screens, expenses, payroll and payment settings. Keep printable documents, exports, permission gates and configuration deep links.
4. Make the narrowly scoped guardian cleanup separately reviewable. Hide the disabled duplicate Pay full balance control and Paystack explanation only while its approved checkout is active. Restore both after cancellation or return where applicable. Preserve guardian payment methods, callback behavior and checkout visuals.
5. Run the matrix on the integrated app with representative owner, admin, bursar, read-only and ineligible sessions. Exercise narrow viewport layouts and both themes, keyboard and input behavior, print/export, cross-tenant access and PostgreSQL 18 finance regressions. Obtain approval before any merge or release.

## Review and implementation risks

- Finance buttons must wrap within the host shell without clipping at intermediate widths. Verify the real shell, translated or enlarged labels and role-dependent destination counts at integration.
- A list card needs every authorised action available at narrow widths. Keep amounts and statuses available in context, preserve table/export semantics, and prioritize stable focus after filtering, validation and dialogue close.
- Term-specific billing metrics, earlier arrears, posted funds, unapplied funds and pending claims represent distinct facts. Dashboard sections must keep their source and scope explicit.
- Verification claims and payment receipts can change while being viewed. Server reconciliation, authorization and fresh review are still required after conflicts, replays or receipt generation delays.
- Browser evidence in this PR covers the prototype. App-level services, browser screen readers, actual staff permissions, production data, integrated workflows and live v1.2 acceptance are outside this design gate.
