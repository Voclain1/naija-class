# SchoolKit Direct Bank Transfer — API contract v1.2.0

Issue #577. Backend: Claude Code. Frontend: Codex. **This document and
`packages/types/src/bank-transfer/index.ts` are the contract**; the types file
is the machine-readable source (Zod schemas + DTO interfaces, exported from
`@school-kit/types`). If the two disagree, the types file wins and this doc is
the bug. Breaking changes bump `BANK_TRANSFER_CONTRACT_VERSION`.

Status of this contract: **published before implementation** so the frontend
can build against it; the backend lands on the same branch
(`feat/direct-bank-transfer-backend`). Integration qualification must run
against the real backend, not fixtures.

## 0. What changed in v1.1 (read this first, frontend)

| # | Change | Breaking for the frontend? |
|---|---|---|
| 1 | **Public payment links** (no sign-in): staff issue them, anyone with the URL can pay-by-transfer and track the claim. §11 | New surface |
| 2 | **`PATCH /schools/me` now requires `currentPassword`** when `bankName`, `bankAccountName` or `bankAccountNumber` would change (403 `REAUTHENTICATION_REQUIRED`). The old school-settings bank form must send it. §4 | **YES — existing settings form** |
| 3 | A school's bank change **supersedes** open checkouts: `ParentBankTransferCheckoutDto.destination` can be `null`, new `superseded`; availability gains `supersededCheckout`; claiming against one needs `paidToPreviousAccount=true`. §6 | Type change (nullable `destination`) |
| 4 | **Receipt PDF downloads**: guardian `GET /portal/students/:studentId/payments/:paymentId/receipt.pdf`, public `GET /public/pay/:token/claims/:claimId/receipt.pdf`. §12 | New |
| 5 | Proofs are **scanned**: claim/staff DTOs gain `proofStatus`; `GET /finance/bank-transfers/:id/proof/download` streams the file safely; `POST …/proof/rescan`. §13 | New fields |
| 6 | Staff DTO gains `viaPublicLink`, `paidToPreviousAccount`, `decision.paymentStatus`. | Additive |
| 7 | e2e: `e2e/tests/assistant-activation.spec.ts` count of the generic "Pilot features" list is 3 (the platform switch `direct-bank-transfer` is a row there). Already on the branch since `5bc3300`. | Test pin |
| 8 | `ParentBankTransferClaimDto.paymentId` (v1.1.1): set when APPROVED, else null, so whole-invoice claims can download receipts. Guardian DTO only; public DTO omits it. | Additive |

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
- **The same rule now applies to `PATCH /schools/me`** (the older settings form):
  sending `bankName` / `bankAccountName` / `bankAccountNumber` values that differ from
  the stored ones requires `currentPassword` in the same body (it is stripped before
  the update and never audited or stored); without it → **403
  `REAUTHENTICATION_REQUIRED`** and nothing is written. Re-sending identical values,
  or changing only `bankDetailsEnabled` and other fields, needs no password. These
  two endpoints are the only writers of the bank columns (a source-scanning test
  fails if another appears).
- A destination change **supersedes** every open (unexpired) checkout: they are
  marked, an audit row records how many, and they never show the old account again
  (§5, "Superseded checkouts"). Public links and claims already submitted are unaffected.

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
optional `bankReference`, optional `paidToPreviousAccount` = `"true"`, see Superseded checkouts). Optional file part **`proof`**: PNG, JPEG or PDF,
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

Receipts: an APPROVED claim carries `paymentId` (null for PENDING and REJECTED), so
the guardian app downloads the receipt with the existing endpoint
`GET /portal/students/:studentId/payments/:paymentId/receipt.pdf` (§12) — enabled when
`receiptAvailable`. `paymentId` is on the **guardian** claim DTO only; public-link claims
never carry it (they use `…/claims/:claimId/receipt.pdf`). No new endpoint.

### Superseded checkouts (v1.1)

When the school changes its destination, open checkouts become **superseded**:
`superseded: true`, `destination: null`, and they drop out of `openCheckout`
(a new checkout is issued on next request, with the new account and a new
`referenceCode`). A parent who had *already* transferred to the old account is
offered the old checkout in `supersededCheckout` (id, reference, amount, no account
details) and may submit a claim against it **only with the form field
`paidToPreviousAccount=true`**; without it → 409
`BANK_TRANSFER_DESTINATION_CHANGED`. Such a claim is flagged to the reviewer
(`paidToPreviousAccount`, `destinationChanged`) and approval still needs the
explicit acknowledgement. A→B→A never revives a superseded checkout.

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

(v1.1: prefer `GET /finance/bank-transfers/:id/proof/download`, §13, which streams
the file with safe headers.) `proof` returns a short-lived (5 min) signed URL (`mime` says how to render it).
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

## 11. Public payment links (no guardian sign-in)

Staff (owner/admin/bursar; permission `payment.record`):

```
POST /finance/invoices/:invoiceId/public-links   body CreatePublicPaymentLinkInput {installmentId?, validityDays?=14 (1–60)}
        → 201 PublicPaymentLinkCreatedDto   (the ONLY time token/url are returned)
GET  /finance/invoices/:invoiceId/public-links   → PublicPaymentLinkDto[]
POST /finance/public-links/:linkId/revoke        → PublicPaymentLinkDto
```
Allowed only for a payable invoice; one instalment may be targeted. The `url` is
built with the school's parent-site address: `<parents>/pay/<token>` — **the
frontend owns the page at `/pay/[token]`** and calls the public API below.

Public API (`/api/v1/public/pay/:token/…`; no `Authorization`; CORS as the portal):

```
GET  /public/pay/:token                                           → PublicPaymentPageDto
POST /public/pay/:token/bank-transfer/checkout   {installmentId?} → 201 PublicBankTransferCheckoutDto
POST /public/pay/:token/bank-transfer/checkouts/:checkoutId/claims   (multipart, Idempotency-Key) → 201|200 PublicBankTransferClaimDto
GET  /public/pay/:token/bank-transfer/claims/:claimId             → PublicBankTransferClaimDto
POST /public/pay/:token/bank-transfer/claims/:claimId/resubmit    (multipart, Idempotency-Key) → 201 PublicBankTransferClaimDto
GET  /public/pay/:token/claims/:claimId/receipt.pdf               → application/pdf (§12)
```
- **Token**: `<schoolId>.<43 random chars>`. Unknown/malformed → plain **404**; expired or
  revoked → **410 `PAYMENT_LINK_EXPIRED`**. Tokens are stored as SHA-256 only.
- **Method selection** is `methods`: `bankTransfer` (available per the three gates of §3)
  and `paystack` (`available` + `url` only when a Paystack payment link was **already**
  issued by the school and is still live; the public API never creates Paystack links).
- The page shows the school name, the student as "Ada O.", the term, the state
  (`PAYABLE|PAID|CLOSED`), payable amounts per target, and — once a checkout is made —
  the bank details. It never returns invoice/student/guardian ids or contacts.
- Behaviour of checkout/claims/status/resubmit is **identical** to §5 (same idempotency,
  proof rules, expiry, one pending claim per checkout, superseded handling), scoped to
  the link: a claim is visible only through the link that created it, and a link for one
  instalment can only target that instalment.
- Limits: 30 page reads/min and 20 checkouts/min per client; 10 claim posts/min per client;
  at most 10 claims per link per 24 h (429 `PUBLIC_LINK_LIMIT`); receipts 20/min.

## 12. Receipt PDFs

- Guardian: `GET /portal/students/:studentId/payments/:paymentId/receipt.pdf` — guardian
  bearer; must be linked to the student and the payment must belong to that student, be
  `SUCCESS`, applied (> 0) and have an issued receipt. Any payment method.
- Public: `GET /public/pay/:token/claims/:claimId/receipt.pdf` — only for an **APPROVED
  claim submitted through that link** whose payment is still `SUCCESS`.
- Response: `200 application/pdf`, `Content-Disposition: attachment; filename="receipt-<number>.pdf"`,
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`. Cross-student, cross-school,
  other-link, pending/rejected, reversed or unapplied-only → 404 (or 409 `RECEIPT_NOT_AVAILABLE`
  when the receipt has not been issued yet — retry later / staff retry).
- The PDF is a plain generated document (school, receipt number, student, amounts, balance);
  the branded HTML receipt in storage is unchanged.

## 13. Proof scanning and quarantine

Every proof passes a built-in scan (PNG/JPEG structure, PDF structure + active-content
markers: JavaScript, Launch, OpenAction, embedded files, forms, rich media) and, when the
platform configures `CLAMAV_HOST`, ClamAV. Result:
- flagged → upload refused (400 `INVALID_PROOF_FILE`, `details.reason: "SCAN"`), nothing stored, security audit row;
- scanner error while ClamAV is configured → claim accepted, proof **QUARANTINED** (not openable;
  409 `PROOF_QUARANTINED`); staff `POST /finance/bank-transfers/:id/proof/rescan` clears (CLEAN) or deletes it;
- otherwise `proofStatus: "CLEAN"`.

`GET /finance/bank-transfers/:id/proof/download` (payment.read, owner/admin/bursar, audited)
streams the file: fixed `Content-Type`, `Content-Disposition: attachment`, `nosniff`,
`Content-Security-Policy: sandbox`, `no-store`.

## 10. Out of scope / known limits

Kora and any other provider; bank APIs/webhooks/auto-matching; SMS; refunds of
bank-transfer payments use the existing refund flow (manual reversal; a refund of a
payment that held unapplied funds closes its reconciliation row as `RESOLVED_BY_REFUND`). See the PR for implementation limitations.


---

# v1.2.0 (issue #581) — approval evidence, receipt reliability, finance dashboards

Published BEFORE implementation so the frontend can integrate; the machine-readable source is
`packages/types/src/bank-transfer/v1-2.ts` (+ small additive fields noted below). Everything in v1.1.x
still holds unless a section here says otherwise. Paystack is unchanged.

## 14. Approving without a typed bank transaction id (behaviour change)

**Background.** v1.1 required the officer to type a bank transaction id and treated *any* repeat of it, and
any manual BANK_TRANSFER payment with the same reference text, as a hard duplicate. A generic or reused
reference then blocked a legitimate credit with "This bank transaction has already been posted"
(production pilot, older invoice). v1.2 separates **evidence** from **proof**.

`POST /finance/bank-transfers/:id/approve` body = `ApproveBankTransferClaimV12Input`
(v1.1 bodies remain valid):

| Field | Meaning |
|---|---|
| `verifiedAmountKobo`, `bankCreditedAt` | required, from the statement |
| `bankTransactionId?` | optional. What the officer read off the statement |
| `useParentReference?` | use the claim's own `bankReference` as the identifier (400 `BANK_TRANSFER_PARENT_REFERENCE_MISSING` if none). Needs `statementVerified` |
| `statementVerified?` | "I opened the school's bank statement and found this credit". **Required (409 `BANK_TRANSFER_STATEMENT_VERIFICATION_REQUIRED`) whenever no statement identifier is typed** |
| `confirmNoDuplicate?` | "I reviewed the possible duplicates; this is a separate credit" |
| `confirmUnapplied?`, `acknowledgeDestinationChange?`, `note?` | unchanged |

**Identifier kinds** (stored, audited, returned in `decision.evidence`):

- `BANK_REFERENCE` — specific (≥ 8 characters, ≥ 4 digits after removing spaces: a bank session / NIP id). Unique per
  school. A repeat of one that an APPROVED claim — or a manual BANK_TRANSFER payment — already carries is a
  **hard conflict**: 409 `DUPLICATE_BANK_TRANSACTION`, `details.existing` = the record (claim/payment, invoice, student,
  amount, time, receipt number). **Nothing is posted and nothing is deleted.** If the *same claim* is
  already approved with the same figures, approval replays (200, `replayed: true`).
- `WEAK_REFERENCE` — typed but too generic ("TRANSFER", "school fees"). Stored as a note, **not** unique, never a hard
  conflict; judged by evidence like `NONE`.
- `NONE` — no identifier. A claim's own id is never presented as proof of uniqueness.

**Evidence-based duplicate review** (WEAK/NONE only). The server looks, inside the approval transaction and under a
per-school lock, for other credits in **this school** that could be the same money: approved claims, or confirmed
manual/other BANK_TRANSFER payments, with the **same amount** and a credit time within 24 hours, or an approved claim
with the same amount **and** payer name. If any exist → **409 `BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED`**,
`details.candidates` (≤ 10). The officer checks the statement and resends with `confirmNoDuplicate: true`. Two genuine
same-amount credits are therefore always postable, deliberately, with a recorded human decision.

**Mixed references and locking (v1.2, financial-integrity review).** Who counts as a candidate depends on what the approval can prove:
with no or a generic identifier, *every* same-amount credit nearby is a candidate; with a **specific** identifier, only credits that carry
**no** specific identifier of their own are (an earlier credit approved without an id could be this very money; one with a *different*
specific id provably is not). So approving with an id after an id-less approval of the same money is caught, and so is the reverse order.
Every approval of a given **amount** in a school takes one lock, whatever credit time the officer typed, so two approvals that could see
each other as candidates always serialise (a lock keyed on the credit's minute would let "10:00" and "10:07" slip past each other). Approvals
of different amounts never contend. Two genuine same-amount credits stay approvable: with different specific ids, or with
`confirmNoDuplicate`.

**Preview without posting:** `POST /finance/bank-transfers/:id/duplicate-review`
(`BankTransferDuplicateReviewInput` → `BankTransferDuplicateReviewResultDto`; read-only, owner/admin/bursar; this
school only). Show it before the officer presses Approve.

**Unrelated database conflicts** are no longer reported as duplicates: they answer 409 `BANK_TRANSFER_APPROVAL_CONFLICT`
(nothing posted; refresh and retry) and the constraint class is logged for operations.

**Inherent limits when no identifier exists** (shown to officers; also in the runbook): without a bank identifier
SchoolKit cannot prove a credit is unique. The protection is the officer's statement check, the evidence review and
the audit trail (`bank-transfer.claim.approve` records identifier kind, `statementVerified`, how many candidates were
shown and whether they were confirmed).

## 15. Receipts: automatic, retried, visible (all payment methods)

- Every confirmed payment (Paystack, manual cash/POS/transfer, direct transfer; partial or instalment) gets a
  receipt automatically after commit, idempotently (one number per payment, ever).
- A storage or rendering failure **never rolls money back**. The payment stands; `receiptStatus` is `PENDING` and a
  background job retries with backoff for payments from the last 14 days; when attempts are exhausted it becomes
  `FAILED` and shows to staff with a retry action. Older payments can still be retried by hand.
- `PaymentDto` (staff) gains `receiptStatus`, `receiptAttempts`, `receiptLastErrorClass` (STORAGE|DATA|OTHER, never raw text).
- `POST /payments/:id/receipt/retry` → `RetryPaymentReceiptResultDto` (payment.record; owner/admin/bursar; idempotent).
- Guardian: `PortalInvoiceDto.receipts[]` (`PortalReceiptEntryDto`: status, number, amounts, `receiptAvailable`) and
  `pendingBankTransferClaims`; download with the existing
  `GET /portal/students/:studentId/payments/:paymentId/receipt.pdf`. The same API serves the native app.
- No false receipts: pending, failed, rejected and reversed payments have none (`NOT_APPLICABLE`/`VOID`); money
  received but entirely unapplied is `UNAPPLIED` (acknowledged to staff in reconciliation, no receipt number); a partly
  applied payment's receipt shows applied and held amounts.

## 16. Pending claims on finance surfaces

- `GET /finance/bank-transfers/summary` → `BankTransferPendingSummaryDto` (owner/admin/bursar, this school): total,
  oldest, and up to 50 invoices (oldest first) with `invoiceId`/`studentId` so the UI can link straight to them.
- `GET /finance/bank-transfers/pending-counts?invoiceIds=a,b,c` (≤ 100) → counts by invoice id, for the invoice list.
- `AdminDashboardDto.bankTransfers` and `FinanceDashboardDto.pendingBankTransfers`: `{pendingCount, oldestPendingAt, href}`,
  `null` for viewers who are not finance staff. (Not a new `DashboardAlertType`, so existing exhaustive maps keep
  compiling; show it under "Needs you today" when `pendingCount > 0`.)

## 17. Student finance search and guardian payment options

`GET /finance/student-balances?q=&page=&limit=` (≤ 50; owner/admin/bursar; `invoice.read`) →
`StudentFinanceSearchResultDto`. `q` matches the **start** of a first/middle/last name or the admission number, case
-insensitively ("ada ob" → Ada Obi); empty `q` lists alphabetically. Active students only, **including those with no
invoice**. Per student: `currentTermState` (`NO_CURRENT_TERM | NO_INVOICE | UNPAID | PARTIAL | PAID`), current-term
invoices (paid ones included, cancelled/refunded excluded), and **arrears = only invoices of earlier terms/sessions
that still owe money** (cleared history and cancelled invoices are never listed). The current term is the one the
school marked current. Balances are the canonical `totalDue − totalPaid`; arrears stay payable.

`GET /portal/students/:studentId/payment-options` → `PortalPaymentOptionsDto` (guardian bearer): every invoice with
money owing — current term and arrears — with its instalment targets and **which methods the server allows**
(`methods.paystack`, `methods.bankTransfer`), independent of any public link.

**Audit of guardian payable entry points** (all support arrears and instalments; all re-prove guardian↔student):

| Entry point | Old/arrears invoices | Instalments | Receipts |
|---|---|---|---|
| `GET /portal/students/:id/invoices` | all | `installments[]` | `receipts[]` (v1.2) |
| `GET /portal/students/:id/payment-options` (v1.2) | outstanding only | targets | — |
| `POST /portal/students/:id/invoices/:invoiceId/pay` (Paystack) | any non-cancelled with a balance | `installmentId` | after confirmation |
| `GET/POST /portal/students/:id/invoices/:invoiceId/bank-transfer…` | any non-cancelled | `installmentId` | after approval |
| staff-issued public link `/public/pay/:token` | the link's invoice | locked instalment | per claim |
| `GET /portal/students/:id/payments/:paymentId/receipt.pdf` | any confirmed, applied payment | — | — |

## 18. Migrations and deployment (v1.2)

**Six migration files, all in this PR, in this order** (each its own transaction, so each lock is as short as possible, and so
the index builds can be `CREATE INDEX CONCURRENTLY`, which PostgreSQL only allows as a single statement outside a transaction block):

| # | File | What | Release-tool class |
|---|---|---|---|
| 1 | `20270130120000_bank_transfer_v12` | claims: 4 columns, replaces the "approved claim is complete" CHECK, one index | **breaking** (rule: `ADD CONSTRAINT`; see below) |
| 2 | `20270130120100_payments_receipt_attempts` | payments: 3 columns (constant default, no rewrite, no CHECK) | additive |
| 3 | `20270130120200_payments_receipt_retry_index` | `CREATE INDEX CONCURRENTLY` (receipt work list) | additive |
| 4–6 | `20270130120300…120500_students_*_search_index` | 3 × `CREATE INDEX CONCURRENTLY` (name / admission-number prefix) | additive |

(An earlier revision of this section said "two migrations". The earlier v1.1 migrations `20270127…`–`20270129…` are already on `main`.)

- **No data is changed.** There is no backfill: an approved claim written by v1.1 has no `identifier_kind` and a `bank_txn_norm`, which the new
  CHECK accepts and the API reads as "specific identifier typed from the statement".
- **Why part 1 is classed `breaking`** (`infra/vps/release/release_tool.py scan-sql`): it contains `ADD CONSTRAINT`, which the tool treats as
  "an older release's writes may be refused". Here it cannot be: the new CHECK **accepts every row v1.1 writes** (tested in
  `bank-transfers.spec.ts`, "old-release compatibility"), and the new columns are nullable or have constant defaults. Consequence for the
  release process: it needs the owner's schema-release approval and, per the tool's rules, an automatic rollback is refused afterwards, but
  rolling the *application* back to v1.1 is safe. (The tool also reports "ADD COLUMN … NOT NULL without DEFAULT" for part 1: a false positive
  from `IS NOT NULL` inside the CHECK text; the only NOT NULL column, `statement_verified`, has `DEFAULT false`.)
- **No SECURITY DEFINER function.** Safe to deploy before the frontend: v1.1 approve bodies keep working.
- **Measured** on a PostgreSQL copy with 1.2 M payments, 400 k students, 400 k invoices, 30 k claims and four concurrent writers (payment
  insert + student update, ~80 tx/s): see the runbook, "Migration execution at scale".
