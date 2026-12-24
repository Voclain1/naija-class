# Fees: band pricing, sibling discounts, receipt actions, invoice references (#634)

From live-school QA on the fictional "Demo test" tenant (18 Dec 2026).
No migration: every part reuses the existing fee-item, discount-rule,
invoice and receipt rows, so generation snapshots, the discount stacking
cap and payment recording are unchanged. Money stays server-side kobo;
the frontend only formats what the API returned.

## Band pricing

`POST /fee-items/band` (`fee-item.create`) prices one fee for every active
class level in a stage (Nursery, KG, Primary, JSS, SSS) in a single tenant
transaction: one ordinary fee item per level, audited per item with the
band stage in metadata. A level that already has an active fee with the
same name, category and period scope is skipped and named in the response,
so re-running a band never double-bills a class. Editing afterwards is
per level, as before. The Fees screen offers "A whole band" when adding a
fee, with the level count per band shown before saving.

## Sibling discounts

`GET /discount-rules/siblings?studentId=` (`discount-rule.read`) previews
the students who share a guardian with the chosen student.
`POST /discount-rules/siblings` (`discount-rule.create`) gives each of
them the same ordinary per-student discount rule in one transaction,
skipping anyone who already holds an active rule with the same name and
scope. `includeAnchor` controls whether the chosen student also receives
it; unticked is the usual shape where the first child pays in full. There
is deliberately no automatic generation-time sibling discount: who counts
as a sibling, which child is "first", and how it stacks are school policy,
and the explicit rule keeps every discount visible and deactivatable.

## Receipt view / print / share after payment

The web record-payment success screen and the invoice page's
payment-recorded banner now offer View, Print, Share and Copy link (the
phone already had share/print). All use the existing signed receipt URL;
nothing is re-rendered in the browser. That link lives 15 minutes, and
the share text says so. Print opens the receipt tab and best-effort asks
it to print; the tab stays open either way.

## Invoice references and due dates

One human reference everywhere: `INV-XXXXXXXX`, derived from the invoice
id by `invoiceReferenceFor` in `@school-kit/types`, returned as
`InvoiceDto.reference`, and used by the list, CSV, invoice page and PDF
(the PDF already printed this form while the list showed bare hex).
Due dates: the generation confirmation now restates the chosen due date
(or that none will be set) and warns that already-invoiced students keep
their existing date; a regenerated replacement invoice keeps the
cancelled bill's due date instead of silently losing it. The list shows
"17 Dec 2026"; the CSV keeps the ISO date. Students CSV/roster class
labels no longer repeat the level ("Primary 1A", not
"Primary 1 Primary 1A").

## Invoice adjustments (maker-checker, reversible)

An issued invoice can be adjusted without rewriting it: the frozen items and original totals are preserved, and each adjustment is a separate `invoice_adjustments` record with a signed delta, reason, and snapshots of the amount due before and after.

- Propose: `invoice.adjust` permission, `POST /invoices/:id/adjustments`. Only `ISSUED`, `PARTIALLY_PAID`, `OVERDUE` or `PAID` invoices; one pending adjustment per invoice; the resulting due cannot go below zero or below the amount already paid (use a refund or credit for that).
- Decide: `invoice.adjust.approve` permission, approve/reject endpoints. Maker-checker is enforced on the server: the person who proposed an adjustment can never approve, reject or reverse it, even if they hold both permissions.
- Apply: approval moves `totalDue` by the delta once (conditional claim under a row lock) and recomputes status (`PAID` / `PARTIALLY_PAID` / `OVERDUE` / `ISSUED`). The invoice shows an **Adjusted** badge in the list and detail, with original due, approved delta and current due.
- Reverse: an approved adjustment can be reversed with a reason by someone other than the maker; `totalDue` returns by the opposite delta and the record stays in history as `REVERSED`.
- Every step writes an audit log entry (`invoice.adjustment.proposed|approved|rejected|reversed`).

Invoice detail now opens with an emerald balance hero (outstanding balance, paid progress, total/paid/adjustments/due-date chips) and a sticky right rail holding invoice actions and adjustments on desktop; on mobile the rail stacks below the main column.
### Owner/admin direct discount

An owner or admin can discount an existing invoice directly from the invoice page, with no external (second-person) approval: enter the discount amount and reason, review the are-you-sure summary, re-enter your password, and tick the confirmation. The discount is recorded immediately as an approved adjustment (maker = checker, shown with a Direct discount badge), the original invoice is preserved, and it cannot reduce the amount due below what has already been paid. Bursar proposals still require a different checker. The maker may reverse their own direct discount with password re-auth; anyone else reversing follows maker-checker as before.
