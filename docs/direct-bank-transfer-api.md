# SchoolKit Direct Bank Transfer — API contract v1.0.0

Issue #577. Backend: Claude Code. Frontend: Codex. **This document and
`packages/types/src/bank-transfer/index.ts` are the contract**; the types file
is the machine-readable source (Zod schemas + DTO interfaces, exported from
`@school-kit/types`). If the two disagree, the types file wins and this doc is
the bug. Breaking changes bump `BANK_TRANSFER_CONTRACT_VERSION`.

Status of this contract: **published before implementation** so the frontend
can build against it; the backend lands on the same branch
(`feat/direct-bank-transfer-backend`). Integration qualification must run
against the real backend, not fixtures.

## 1. What it is (and is not)

A parent transfers money from their own bank app to **the school's own bank
account**, then tells SchoolKit (a *claim*, with an optional screenshot/PDF).
A finance officer checks the school's bank statement and **confirms the real
credit** (amount, bank transaction id, time). Only that confirmation posts a
payment, through the same engine as cash/POS/Paystack (invoice lock, instalment
allocation, receipt). No gateway, no bank API, no wallet, no custody, no
settlement. Paystack and every existing endpoint are unchanged.

A **pending claim never changes an invoice, ledger or outstanding balance** and
never suppresses fee reminders. A screenshot is never evidence by itself.

## 2. Conventions

- Base URL `/api/v1`. JSON unless stated. All bodies `strict` (unknown keys → 400).
- **Money is integer kobo** (JSON number, `Int`). Never send/expect naira or decimals.
  The frontend formats; it never computes balances or fees.
- Times are ISO-8601 strings with offset (`2026-12-01T09:30:00+01:00`) or `Z`.
- Errors: `{ "error": { "code": string, "message": string, "details"?: unknown } }`
  (existing `BaseError` shape). Codes in §8.
- IDs are UUIDs. Cross-tenant / cross-family IDs always answer **404** (never 403)
  so existence is not disclosed.
- Pagination (staff list): `?page=1&limit=25` (max 100) →
  `{ data, total, page, limit }` — same shape as `GET /payments`.

## 3. Auth and flags

| Surface | Auth | Extra |
|---|---|---|
| Parent (`/portal/…`) | Guardian bearer session (`GuardianAuthGuard`), and the guardian must be linked to the student in the path | rate-limited per client |
| Staff (`/finance/bank-transfers…`) | Staff session (`AuthGuard`) + permission; role must be owner / admin / bursar | |
| Settings (`/finance/bank-transfer/settings`) | Staff session; role owner / admin only | password re-auth to change bank details |

Availability = **all three**:
1. Platform feature switch `direct-bank-transfer` (in `FEATURE_KEYS`; set only by
   the platform admin via `PATCH /platform-admin/schools/:schoolId/features`;
   default **off**; `FEATURES_DISABLED` kills it globally).
2. The school's own opt-in (`enabled` in settings; default **false**).
3. Complete bank destination: bank name + account name + 10-digit NUBAN.

If any is missing, parent endpoints answer **409 `BANK_TRANSFER_UNAVAILABLE`**
with `details.reason` ∈ `FEATURE_OFF | SCHOOL_NOT_OPTED_IN | BANK_DETAILS_INCOMPLETE`,
and the availability call returns `available: false` with the same reason (so the
UI can simply hide the option). Available on every subscription plan.

## 4. School settings (owner/admin)

### `GET /finance/bank-transfer/settings` → `BankTransferSettingsDto`
Read: permission `payment.read` and role owner|admin|bursar. Write (`PUT`): permission `school.update` (owner|admin only).

### `PUT /finance/bank-transfer/settings` → `BankTransferSettingsDto`
Body: `UpdateBankTransferSettingsInput` — any of `enabled`, `bankName`,
`accountName`, `accountNumber` (10 digits), plus `currentPassword`.

- This writes the **same school bank columns** the existing `PATCH /schools/me`
  writes (`bankName`, `bankAccountName`, `bankAccountNumber`) — one source of
  truth; the older `bankDetailsEnabled` display toggle is left alone.
- Changing any destination field (including setting one for the first time) requires
  `currentPassword` (verified against the signed-in user) → else
  **403 `REAUTHENTICATION_REQUIRED`** (deliberately not 401: the web client's global handler sends 401s to the login page).
- Every change is audited (`bank-transfer.settings.update`) with old → new.
- Parents who already hold a checkout keep their **snapshot**; see §6 (stale).

## 5. Parent flow (guardian bearer)

```
GET  /portal/students/:studentId/invoices/:invoiceId/bank-transfer
        → ParentBankTransferAvailabilityDto
POST /portal/students/:studentId/invoices/:invoiceId/bank-transfer/checkouts
        body CreateBankTransferCheckoutInput { installmentId? }
        → 201 ParentBankTransferCheckoutDto
POST /portal/bank-transfer/checkouts/:checkoutId/claims          (multipart)
        → 201 ParentBankTransferClaimDto
GET  /portal/bank-transfer/claims/:claimId
        → ParentBankTransferClaimDto
POST /portal/bank-transfer/claims/:claimId/resubmit              (multipart)
        → 201 ParentBankTransferClaimDto
```

**Checkout.** A checkout is only created for a payable invoice (not cancelled/refunded, something outstanding) — **claims, by contrast, are accepted whatever the invoice has since become**, because the parent may already have sent real money; the school decides at approval time. Returns the destination (bank name, account name, account number),
a `referenceCode` to put in the transfer narration, `expectedKobo` (informational)
and `expiresAt` (72 h). Calling it again for the same invoice/instalment while
one is open returns the same checkout (idempotent) — unless the payable amount or the school's
bank details have changed, or the checkout already led to an approved payment, in which case a
fresh one (new `referenceCode`, new snapshot) is issued. `installmentId` omitted =
whole invoice. A checkout never reserves or locks money.

**Claim (multipart/form-data).** Header `Idempotency-Key: <1–100 chars, [A-Za-z0-9_-]>`
**required** — generate one per form; a retry returns the original claim (201→200
body identical, HTTP 200 instead of 201), a different body under the same key → 409
`BANK_TRANSFER_DUPLICATE_SUBMISSION`. Text fields per
`SubmitBankTransferClaimInput` (`amountKobo`, `payerName`, `transferredAt`,
optional `bankReference`). Optional file part **`proof`**: PNG, JPEG or PDF,
≤ 5 MiB, type decided from the file's bytes (declared type and name ignored);
else 400 `INVALID_PROOF_FILE` / 413 `FILE_TOO_LARGE`. (WebP, GIF, SVG, HTML and anything else are refused even if the browser calls them images.) `transferredAt` must be
within the last 90 days and ≤ 10 min in the future. One PENDING claim per
checkout at a time (409 `BANK_TRANSFER_CLAIM_ALREADY_PENDING`). An expired
checkout → **410 `BANK_TRANSFER_CHECKOUT_EXPIRED`** (start a new one).

The claimed amount is the parent's statement, not the truth; it may differ from
`expectedKobo` and from what the school confirms. `amountChangedSinceIssued` /
`destinationChangedSinceIssued` on the checkout tell the UI to warn.

**Status.** `status` PENDING → APPROVED | REJECTED. APPROVED carries
`confirmedKobo`, `appliedKobo` (confirmed may exceed applied: the surplus is held
by the school as unapplied funds, not lost) and `receiptAvailable`. REJECTED
carries `rejectReasonCode`, `rejectNote`, `canResubmit`.

**Resubmit.** Only for a REJECTED claim with `canResubmit` (within 30 days of the
rejection, ≤ 3 resubmissions per chain, `allowResubmission` not withdrawn). Same
multipart fields and `Idempotency-Key`. Creates a **new** claim
(`resubmissionOf` = the rejected one); the rejected one is immutable history.
A resubmission rides the original checkout and ignores its expiry (the parent already
transferred) but is checked against the school's current availability.

Receipts: the existing parent receipt/payment surfaces show an approved claim's
payment as `method: "BANK_TRANSFER"`; no new receipt endpoint for parents.

## 6. Staff verification (owner/admin/bursar)

```
GET  /finance/bank-transfers?status=&invoiceId=&studentId=&page=&limit=
        → PaginatedStaffBankTransferClaimsDto          (payment.read)
GET  /finance/bank-transfers/:id            → StaffBankTransferClaimDto   (payment.read)
GET  /finance/bank-transfers/:id/proof      → BankTransferProofUrlDto     (payment.read; audited)
POST /finance/bank-transfers/:id/approve    → ApproveBankTransferClaimResultDto (payment.record)
POST /finance/bank-transfers/:id/reject     → StaffBankTransferClaimDto   (payment.record)
POST /finance/bank-transfers/:id/receipt/retry → { receiptIssued, receiptNumber } (payment.record)
```

`proof` returns a short-lived (5 min) signed URL (`mime` says how to render it).
There is **no public file URL**; files live in private storage and every proof
view is audited.

**Approve** (`ApproveBankTransferClaimInput`): the officer enters what the
**bank statement** shows — `verifiedAmountKobo`, `bankTransactionId` (the bank's
own id; required, normalised: case/spacing-insensitive), `bankCreditedAt`.
Server, in one transaction: locks the invoice, re-reads the balance, allocates
`min(verified, instalment outstanding, invoice balance)` using the shared engine,
creates the payment (`method BANK_TRANSFER`, `reference = bankTransactionId`),
marks the claim APPROVED, audits. Then (after commit) issues the receipt and
notifies the family. Rules the UI must handle:

- If part of the money cannot be applied (overpayment, balance changed since the
  parent paid — e.g. a concurrent Paystack payment — instalment already paid,
  invoice cancelled): **409 `BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED`**
  with `details: { verifiedKobo, appliedKobo, unappliedKobo }`. Show it, and
  re-send with `confirmUnapplied: true` to post the real money anyway; the
  surplus is recorded as **unapplied funds** (`allocatedKobo < amount`) in the
  existing reconciliation queue (`GET /payments/invoice/:id/reconciliation`).
  Money is never discarded and never double-allocated.
- If the school's bank details changed after the parent was shown them
  (`destinationChanged: true`): **409 `BANK_TRANSFER_DESTINATION_CHANGED` until
  `acknowledgeDestinationChange: true`.
- The same bank transaction id cannot post twice, on any invoice, or against an
  existing manual BANK_TRANSFER payment with the same reference: **409
  `DUPLICATE_BANK_TRANSACTION`**. (`possibleDuplicate` on the claim warns before
  the click.)
- Idempotent & concurrency-safe: approving an already-approved claim with the same
  verified fields returns the original result (`replayed: true`); different
  fields → 409 `BANK_TRANSFER_CLAIM_NOT_PENDING`. Two simultaneous approvals post
  exactly once.
- A confirmed amount different from the claim is allowed and recorded as a
  correction (audited).

**Reject** (`RejectBankTransferClaimInput`): `reasonCode`, optional note,
`allowResubmission` (default true). Rejecting posts nothing.

**Receipt retry**: if the receipt/notification step failed after posting,
`receiptIssued` is false; `…/receipt/retry` re-attempts (safe to repeat; never
re-posts money, never issues a second receipt).

## 7. Notifications

Existing channels only (push/in-app/email through the current dispatcher; **no
SMS activation**): staff are notified of a new claim; guardians of a rejection;
guardians of an approval via the existing "payment recorded" event. Failures never
affect posting.

## 8. Error codes

See `BANK_TRANSFER_ERROR_CODES`. HTTP: 400 validation, 401 re-auth, 404 unknown
or not yours, 409 state conflicts, 410 expired checkout, 413/400 proof, 429
rate-limited (parent POSTs: 20 checkouts/min, 10 claims/min per client; staff proof links 60/min; settings writes 10/min).

## 9. Fixtures (for building before the backend is up)

```jsonc
// GET …/bank-transfer (parent)
{ "available": true, "unavailableReason": null, "invoiceId": "…",
  "targets": [{ "installmentId": null, "label": "Whole invoice", "payableKobo": 15000000 }],
  "openCheckout": null, "claims": [] }

// POST …/checkouts → 201
{ "id": "…", "invoiceId": "…", "installmentId": null, "expectedKobo": 15000000,
  "destination": { "bankName": "GTBank", "accountName": "Greenfield Schools Ltd", "accountNumber": "0123456789" },
  "referenceCode": "SK-7KQ2M9XD", "expiresAt": "2026-12-04T09:00:00.000Z",
  "destinationChangedSinceIssued": false, "amountChangedSinceIssued": false, "currentPayableKobo": 15000000 }

// 409 on approve
{ "error": { "code": "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED",
  "message": "₦20,000.00 of this transfer cannot be applied to the invoice.",
  "details": { "verifiedKobo": 15000000, "appliedKobo": 13000000, "unappliedKobo": 2000000 } } }
```

## 10. Out of scope / known limits

Kora and any other provider; bank APIs/webhooks/auto-matching; SMS; refunds of
bank-transfer payments use the existing refund flow (manual reversal); an
unauthenticated public checkout page (the existing payment links are
Paystack-hosted and carry no school-signed token — this feature rides the
authenticated parent portal). See the PR for implementation limitations.
