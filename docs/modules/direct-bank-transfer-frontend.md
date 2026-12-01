# Direct Bank Transfer frontend

[Frontend scope #578](https://github.com/Voclain1/naija-class/issues/578) and
[backend coordination #577](https://github.com/Voclain1/naija-class/issues/577).
The frontend is stacked on the published v1.1 contract in backend PR #580. DTOs and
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
  Invoice detail links to the server-filtered queue. Clean proofs use the authenticated, audited attachment endpoint. Quarantined
  files are held until a staff rescan succeeds. Posting and rejection require the
  server role and permissions. Approval requires independent verification
  and handles server-provided destination and unapplied-funds confirmations.
- The school settings card is separate from Paystack. Only owner/admin can
  save. Both the opt-in settings and the existing bank details form enforce
  password reauthentication for destination changes. The status indicator comes from the server’s effective flag.

## Public checkout and receipts

- Finance staff generate an expiring link for the whole invoice or a chosen
  instalment. The URL is available once to copy, email or share manually.
  Finance staff can review the link status and revoke it. Existing Paystack
  links and callbacks remain available separately.
- Public checkout uses an allowlisted same-origin proxy for the token scope.
  It preserves multipart and idempotency, carries no session credentials,
  never caches responses and suppresses the token URL as a referrer.
- Retired bank details are hidden. A payer who already sent a transfer can
  report it using the superseded reference and an explicit acknowledgement.
- Approved public claims can download real PDFs through the token that
  created them. Signed-in guardians can download PDFs from instalment payment
  history, where the portal returns the authorized payment ID.
- Known v1.1 gap: a whole-invoice guardian claim exposes receipt availability
  but the API returns neither its payment ID nor an invoice-level payment
  history. The UI can report availability but a guardian download from that
  claim needs an additive backend contract field or authorized history.

Qualification uses only fictional Virgo Fidelis Montessori School records.
The hosted browser test exercises real PostgreSQL allocations and PDF byte
downloads. If remote receipt storage is unavailable, it seeds an issued
receipt number in the fictional data before downloading the actual generated
PDF. The backend HTTP integration suite independently exercises issuance with
isolated storage.
