# Individual invoice workspace

Continuation of draft #589. Browser baseline `cac3984cff5969fc7a9e3ff555d092b33d8d3500`. The [mobile audit](../finance-mobile/README.md) covers the rest of the finance workspace.

The first screen identifies the student, academic period and invoice, followed by the balance and what contributed to it. Pending bank transfers remain a separate alert. Common actions stay above the statement. The section links keep their targets in the document, so a colleague can open a payment deep link and a printed statement can include the ledger and schedule. Back to invoices restores the invoice period in the existing register. The reminder action opens the existing review workflow with the student and period in context and requires the same selections and confirmation.

## Preservation matrix

| Existing operation | Redesigned location and safeguard |
| --- | --- |
| Invoice identity and status | Header shows invoice kind, full reference, student, admission, available class and session, term and dates. Class and year resolve through existing staff read endpoints. |
| Billed, discounts, net and paid | Summary uses invoice totals. Statement retains the original line items and rule breakdown. Collection progress reflects allocated invoice totals. |
| Pending transfers and overpayment | Alerts remain above the statement and independent of the payment or instalment sections. Existing verification link retains its invoice filter. |
| Record payment and instalment targeting | Primary shortcut reaches the existing form, including its manual methods, references, idempotency and confirmation behavior. |
| Payment history, printable receipts and recovery | Payments retains statuses, references, allocations and unapplied funds. View, issue and re-issue use existing endpoints. Recovery actions require write access. |
| Reversal and refund | The existing row action and reversal confirmation stay under Payments. The row action requires the server's refund permission and still respects the unapplied-funds guard. |
| Public, Paystack and instalment links | Share payment link opens the existing link controls, including refresh, creation, expiry replacement, copying, WhatsApp, email and archival where supported. |
| Instalment schedule and plan management | Instalments keeps amounts, dates, statuses, custom and equal splits, payment links and deletion. The existing permissions control plan creation and deletion, and successful payments still block deletion. |
| Instalment requests | The existing request review and settings remain alongside the schedule with their existing role checks. |
| Invoice cancellation | Financial administration contains the same cancellation dialog and invoice-status gate. |
| Reminder | Opens the existing reminder review scoped to the selected student and invoice period. No recipient is preselected. Existing overdue, payment-plan and delivery safeguards apply. |
| Print and navigation | Print uses the browser. Sections and existing payment hashes remain directly reachable. Record, payment-link and administration forms are excluded from print. |

## Browser evidence

| View | Before | After |
| --- | --- | --- |
| Desktop light | [Before](screenshots/before-light-1440.webp) | [After](screenshots/after-light-1440.webp) |
| Mobile light | [Before](screenshots/before-light-390.webp) | [After](screenshots/after-light-390.webp) |
| Desktop dark | [Before](screenshots/before-dark-1440.webp) | [After](screenshots/after-dark-1440.webp) |
| Mobile dark | [Before](screenshots/before-dark-390.webp) | [After](screenshots/after-dark-390.webp) |

[Mobile cancellation](screenshots/after-light-cancel-dialog.webp) · [Mobile reversal](screenshots/after-light-reverse-dialog.webp) · [Custom instalment editor](screenshots/after-light-plan-editor.webp)

[Paid](screenshots/after-light-paid.webp) · [Issued and unpaid](screenshots/after-light-issued.webp) · [Overdue supplementary](screenshots/after-light-overdue.webp) · [Cancelled](screenshots/after-light-cancelled.webp) · [Raw width results](boundaries.json)

The browser replay uses the running staff app with fictional API fixtures. It does not post real financial mutations. The width sweep is 320, 360, 375, 390, 412, 430, 768, 1024, 1280 and 1440 CSS pixels in each theme. Paid, issued, partially paid, overdue supplementary and cancelled states are exercised. Hosted seeded Playwright covers the application and its backend separately. The fixture receipt opens a URL and does not validate PDF rendering or receipt recovery. Campaign sending, provider settlement, payroll processing and unrelated nested states were not exercised in this invoice addendum.

Run `python3 docs/reviews/finance-invoice/check.py /tmp/finance-invoice` against the loopback staff server on port 3001 with `NEXT_PUBLIC_API_URL=http://127.0.0.1:4100/api/v1`. Use `--before` against the baseline to regenerate the comparison.
