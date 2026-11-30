# Direct Bank Transfer frontend

[Frontend scope #578](https://github.com/Voclain1/naija-class/issues/578) and
[backend coordination #577](https://github.com/Voclain1/naija-class/issues/577).
The frontend is stacked on the published v1 contract at `911c391`. DTOs and
schemas come from `@school-kit/types`.

## Existing flow audit

- Invoice and instalment Paystack links are provider-hosted. Guardian web and
  mobile start Paystack through the existing portal pay endpoint and retain
  the existing callback and verification paths. The student-only mobile
  fees screen remains read-only.
- The existing bank details control only governs display in the portal and
  other existing surfaces. Native checkout uses the separate server
  availability response. Both settings use the same destination columns.
- Staff manual payment recording, payment PDF delivery and invoice
  reconciliation use the existing authorized finance surfaces. The transfer
  verification queue consumes backend decisions and links back to the invoice
  and canonical receipt endpoint, with no separate ledger.

## Feature behavior

- Guardians choose a server-provided whole-invoice or instalment target.
  Checkout shows the school, amount and bank destination snapshot. The
  guardian reports what they transferred and may attach PNG, JPEG or PDF.
  The portal proxy forwards bounded multipart data and the submission
  idempotency key. A pending submission never changes invoice balances.
- Guardian status can be refreshed with the invoice. Rejections display the
  decision reason and show a correction form when the API authorizes one.
  The correction form never shows another bank destination or asks the
  guardian to send again. Confirmed credit and applied amounts come from the
  decision response. Mobile guardians can open the signed-in portal flow.
- Finance users see a server-paginated queue, pending count and status filters.
  Text search is scoped to the current page because v1 has no search query.
  Invoice detail links to the server-filtered queue. Proof links are
  authorized, audited and short-lived. Posting and rejection require the
  server role and permissions. Approval requires independent verification
  and handles server-provided destination and unapplied-funds confirmations.
- The school settings card is separate from Paystack. Only owner/admin can
  save, and a current password is sent only on the bank transfer settings
  request. The status indicator comes from the server’s effective flag.

## Integration gates

V1 explicitly excludes unauthenticated checkout. The existing public invoice
links are Paystack-hosted and carry no SchoolKit-signed checkout token. A
public transfer surface needs a reviewed backend capability before the
frontend can expose it. Existing public Paystack links remain unchanged.

V1 exposes a guardian receipt-availability boolean and no guardian PDF URL.
The UI shows authoritative availability and leaves existing receipt-number
display in invoice history intact. Direct guardian PDF access requires a
guardian-authorized backend contract. Staff PDF access uses the existing
payment receipt endpoint.

Browser fixtures use fictional Virgo Fidelis Montessori School data only.
Passing these tests verifies browser behavior against the published contract,
while contract integration still needs a runnable backend from #577.
