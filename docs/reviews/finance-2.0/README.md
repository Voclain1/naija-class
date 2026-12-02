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

[Dark overview · 1440px](screenshots/overview-1440-dark.webp)

To open the prototype locally, serve this directory over HTTP and visit `prototype/index.html#overview`. The capture script starts its own loopback server.

```sh
python3 docs/reviews/finance-2.0/prototype/check.py --chromium /usr/bin/chromium
```

## Navigation proposal

- **Overview** shows the reporting period, billed, collected and outstanding balances, student lookup, verification and existing collection reports. Lead with the operational questions. Move expenses and net position into a clearly labelled financial position group.
- **Collections** contains Invoices, Payment verification, Debtors, Payment reminders and Record payment. Keep the first actionable transfer alert as a direct shortcut. Put Record payment at the top of Overview and in the collection navigation. Elsewhere, place the action next to the applicable invoice or student. These links lead to one existing mutation flow.
- **Billing** contains Fees, Extra charges and Discounts. Keep the existing distinction between scheduled fees, one-off charges and prospective discounts.
- **Expenditure** contains Expenses and Payroll. Keep expense categories beside Expenses. Keep approval, payslip and money transfer actions separately permission-gated.
- **Configuration** links to the existing Payment settings route for eligible staff. Keep Paystack setup, school account settings and Direct Bank Transfer opt-in together by purpose.
- On desktop use grouped destinations with an active route. The prototype rail represents finance navigation inside the host workspace. During integration, reuse the existing admin shell so desktop does not acquire two permanent rails. On compact screens use the Finance menu with the current place and task actions in document flow.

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

- Two navigation systems could compete for width on desktop. Validate the final integration in the existing admin shell, including module visibility.
- A list card needs every authorised action available at narrow widths. Keep amounts and statuses available in context, preserve table/export semantics, and prioritize stable focus after filtering, validation and dialogue close.
- Term-specific billing metrics, earlier arrears, posted funds, unapplied funds and pending claims represent distinct facts. Dashboard sections must keep their source and scope explicit.
- Verification claims and payment receipts can change while being viewed. Server reconciliation, authorization and fresh review are still required after conflicts, replays or receipt generation delays.
- Browser evidence in this PR covers the prototype. App-level services, browser screen readers, actual staff permissions, production data, integrated workflows and live v1.2 acceptance are outside this design gate.
