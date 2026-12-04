# Finance mobile boundary audit

Production baseline and branch base `a971af16c04b48d3447848f28a6a4a9b2a524dee`. Finance 2.0 shipped through #588. #586 is still open. The current rounded finance header owns its own wrapping, so this branch leaves the shared section tabs alone.

## Confirmed defects and fixes

| Area | Severity and reproduction | Correction |
| --- | --- | --- |
| Revenue trajectory | High. The 320px SVG minimum cannot fit inside the card padding on the smallest phones. The analytics grid's automatic track minimum also expanded with its neighbors. | Explicit zero-minimum grid tracks and shrinkable cards and SVG. Kept the geometry functions and future shading. Convert pointer coordinates through the SVG transform so touch and mouse select the plotted week. Wrap and bound the tooltip and end labels. |
| Collection by class level | High. An unbroken class name contributed its full intrinsic width. At 320px the analytics content extended to x=664 against a parent ending at x=259 in the stress fixture. | Shrinkable rows and wrapping for labels and amounts. Kept full labels, amounts and percentages. |
| Transfer verification | High. The parent's long bank reference made the confirm form wider than its panel. After constraining the grid, the native date picker still clipped in a half-width track at 768px and 1280px. | Wrap the reference, shrink the form tracks and put the date field on its own row. Evidence and payment submission handlers remain the same. |
| Individual invoice | Medium. At 320px the link refresh button crossed its card by 12.7px and the bank-transfer review link crossed its parent by 9.6px. | Wrap the first action group and allow the standalone review button to grow vertically. |
| Guardian instalment checkout | High. The populated transfer form crossed its 320px checkout region by 10.6px. Native inputs increased the implicit grid minimum. | Shrinkable checkout and label tracks, bounded fields and compact padding below 360px. The checkout design and payment behavior are preserved. |
| Reminder scheduling | Medium. At 320px the native date-time input extended 6.4px beyond its containing track. | Constrain the grid item and date-time input. |
| Invoice and debtor registers | Medium. Far-right row actions required scrolling at tablet widths. Hosted Playwright also exposed document overflow in the populated debtor table at 768px. A visually hidden, absolutely positioned Share header escaped the static scrollport. Local Chromium measured document/client widths of 1235/768px before and 768/768px after. | Single named, positioned, keyboard-focusable scrollports. Phone layouts keep stacked rows. The report retains offscreen row observations prior to scrolling. |

## Chromium results

The screenshots below show the running Next.js application, using fictional API fixtures and Pixel 7 touch emulation. They capture the actual frontend. The local Docker daemon was unavailable, so the seeded PostgreSQL 18 evidence is assigned to hosted CI and is independent of these results.

Widths in each sweep were **320, 360, 375, 390, 412, 430, 768, 1024, 1280 and 1440 CSS px**.

| Screen and rendered state | Local result | Limit |
| --- | --- | --- |
| Overview, populated chart and class rows | Corrected. Zero measured analytics boundary breaches at every width in light mode, dark mode with 125% root text, and a 390px-tall light viewport. | Large fictional amounts and long class label. Touch tooltip was exercised. Full-page dashboard flows are covered separately in the seeded spec. |
| Invoice register and populated debtor register | Measured at all widths. Phone row actions fit. Scroll is intentional at tablet widths. | CI exercises row action reachability after scrolling. Invoice generation dialogs and campaign submission not verified locally. |
| Individual invoice, partially paid | Corrected at 320px. Selected controls show zero reported breaches at all widths. | Cancellation, refunds, receipts, public links and instalment state permutations not audited locally. |
| Verification, pending claim details | Corrected. Selected controls show zero reported breaches at all widths after the date field correction. | Quarantined proof and a long reference were present. Seeded approval, rejection, matching and recovery not verified locally. |
| Reminders, schedule and audience controls | Corrected. Selected controls fit at all widths. | No reminders were sent. Preview, campaign history and bulk decisions unverified locally. |
| Record payment, fees, extra charges, discounts, expenses, payroll, payment settings | Route shell and rendered visible controls measured at all widths. | The fixture only populates selected shared read endpoints. Nested dialogs and real records in these areas remain unverified locally. |
| Guardian portal, instalments and public checkout | Reproduced and corrected the 320px transfer form on the running portal. Narrow regression passed with fixture submission. | Hosted and seeded financial verification pending. |

Raw evidence [baseline analytics](before-analytics.json), [corrected analytics](after-analytics.json), [dark with enlarged text](dark-large-text-analytics.json), [short viewport](short-viewport-analytics.json), [staff observations before additional fixes](before-staff.json) and [staff observations after](after-staff.json).

## Browser gallery

| Width | Before chart | After chart | Before class collection | After class collection | Dark with enlarged text |
| --- | --- | --- | --- | --- | --- |
| 320 | [Chart](screenshots/before-trajectory-light-320.webp) | [Chart](screenshots/after-trajectory-light-320.webp) | [Classes](screenshots/before-classes-light-320.webp) | [Classes](screenshots/after-classes-light-320.webp) | [Chart](screenshots/dark-large-text-trajectory-dark-320.webp) · [Classes](screenshots/dark-large-text-classes-dark-320.webp) |
| 390 | [Chart](screenshots/before-trajectory-light-390.webp) | [Chart](screenshots/after-trajectory-light-390.webp) | [Classes](screenshots/before-classes-light-390.webp) | [Classes](screenshots/after-classes-light-390.webp) | [Chart](screenshots/dark-large-text-trajectory-dark-390.webp) |
| 430 | [Chart](screenshots/before-trajectory-light-430.webp) | [Chart](screenshots/after-trajectory-light-430.webp) | [Classes](screenshots/before-classes-light-430.webp) | [Classes](screenshots/after-classes-light-430.webp) | [Chart](screenshots/dark-large-text-trajectory-dark-430.webp) |
| 1440 | [Chart](screenshots/before-trajectory-light-1440.webp) | [Chart](screenshots/after-trajectory-light-1440.webp) | [Classes](screenshots/before-classes-light-1440.webp) | [Classes](screenshots/after-classes-light-1440.webp) | [Chart](screenshots/dark-large-text-trajectory-dark-1440.webp) |

[Verification before](screenshots/before-staff-verification-390.webp) · [Verification after](screenshots/staff-verification-390.webp) · [Invoice at 320px](screenshots/staff-invoice-320.webp) · [Reminder scheduling at 320px](screenshots/staff-reminders-320.webp). The invoice and reminders before-state evidence is the numerical boundary report.

[Register](screenshots/staff-register-390.webp) · [Debtors](screenshots/staff-debtors-390.webp) · [Record payment](screenshots/staff-record-390.webp) · [Fees](screenshots/staff-fees-390.webp) · [Charges](screenshots/staff-charges-390.webp) · [Discounts](screenshots/staff-discounts-390.webp) · [Expenses](screenshots/staff-expenses-390.webp) · [Payroll](screenshots/staff-payroll-390.webp) · [Settings](screenshots/staff-settings-390.webp)

[Guardian checkout failure at 320px](screenshots/before-guardian-320.webp) · [Corrected checkout at 320px](screenshots/after-guardian-320.webp)

## Regression and reproduction

Start the loopback staff app with `NEXT_PUBLIC_API_URL=http://127.0.0.1:4100/api/v1`. With Python Playwright and system Chromium, run:

```sh
python3 docs/reviews/finance-mobile/capture.py /tmp/finance-mobile
python3 docs/reviews/finance-mobile/capture.py /tmp/finance-mobile-dark --theme dark --enlarged
python3 docs/reviews/finance-mobile/capture.py /tmp/finance-mobile-short --height 390
```

For a running baseline checkout use `--baseline` to exercise its mouse-only tooltip and retain failing measurements. The seeded Playwright suite keeps the existing search and billing assertions, adds component-level bounds, checks both themes and ten widths, and uploads screenshots and JSON evidence even when a test fails. Transfer tests exercise the narrow review and rejection form and the existing guardian instalment checkout. Financial APIs, accounting, authorization, payment handlers, migration history and guardian checkout submission logic remain untouched.

The local Direct Bank Transfer Playwright suite passed all 18 scenarios after the checkout correction. That run included the guardian 320px transfer, public checkout and the staffed long-reference review and rejection. The hosted package typecheck identified a NodeList iteration incompatibility in the audit helper, corrected to use Array.from.
