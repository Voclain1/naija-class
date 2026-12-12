# Direct Bank Transfer (issue #577)

Backend, financial posting and API contract. The contract itself is
`docs/direct-bank-transfer-api.md` (+ `packages/types/src/bank-transfer/index.ts`);
this file records the audit, the decisions and the limits.

## What it is

An opt-in payment method. A parent transfers to the school's **own** bank
account, submits a *claim* (optional proof), and a finance officer checks the
bank statement and confirms the real credit. Only the confirmation posts money.
No gateway, no bank API, no custody. Paystack is untouched.

## Audit of what already existed (and what was reused)

| Need | Reused | Where |
|---|---|---|
| Authoritative posting | `PaymentsService` — a new `postVerifiedBankTransfer(db, …)` beside `recordManual`, same invoice lock, same `invoiceAllocatedTotal` / `computeInvoiceStatus` / `recomputeInstallmentsPaid` / `markForArchive` | `modules/payments/payments.service.ts` |
| Instalment allocation | `installmentOutstanding`, `allocateSchedule`, `targetedPayments` | `payments/installment-progress.ts` |
| Gross / applied / unapplied | `payments.allocated_kobo` (null = whole amount); surplus → the existing reconciliation queue (`paystack_payment_exceptions`, reviewed through `/payments/invoice/:id/reconciliation`) | `payments.service.ts` (`recordPaystackException`) |
| Duplicate protection | `(school_id, idempotency_key)` unique index on payments (key `btc:<claimId>`), plus a partial unique index on approved bank transaction ids | migration `20270127120000` |
| Receipts | `issueReceiptFor` (row-locked, gap-free number, never re-issues); `tryIssueReceipt` made public | `payments.service.ts` |
| Tenancy | FORCE RLS `tenant_isolation` on both new tables; parent access via `studentGuardian` link, answered 404 | migration |
| RBAC | `payment.read` / `payment.record` + role re-check owner/admin/bursar; settings write is `school.update` (owner/admin) — no new permission | controllers |
| Storage | `StorageService`, `sniffPrivateFile` (type from bytes), new `bank-transfer-proof` key | `common/storage` |
| Notifications | `EventNotifierService` (`paymentRecorded` for approval; two new methods) | `notifications/event-notifier.service.ts` |
| Feature flags | `FeatureSwitchesService`, new key `direct-bank-transfer` | `packages/types/src/feature-switches` |
| School bank details | the existing `schools.bank_*` columns — one source of truth, not a copy | `schools.service.ts` |

**There is no second ledger.** A claim is a statement, not money. An approved
claim is linked to exactly one ordinary `payments` row (`method BANK_TRANSFER`).

## Decisions

- **Three gates**: platform switch `direct-bank-transfer` (default off,
  `FEATURES_DISABLED` kills), the school's own `direct_bank_transfer_enabled`
  (default false) and a complete destination. Read from the school row inside
  each transaction, never a cache.
- **Checkout = snapshot.** Issued per guardian/invoice/instalment, 72 h, carries
  the destination as shown, a reference code for the narration and a
  fingerprint. A bank change never rewrites a snapshot: the parent view flags it,
  the claim is still accepted (the money may already be in the old account), and
  approval refuses until the officer acknowledges `destinationChanged`.
- **Claims are accepted whatever the invoice became**; only *checkouts* demand a
  payable invoice. Real money is never stranded by a state change.
- **Approval** (one transaction): lock claim, lock invoice, recompute allocation
  from the locked invoice, create the payment, update the invoice, mark the claim.
  Anything that cannot be applied needs an explicit `confirmUnapplied` and is held
  as unapplied funds with a reconciliation exception. Same-figures replay returns
  the original; concurrent approvals post once.
- **Bank transaction identity** is entered by the officer from the statement
  (normalised: no spaces, upper case) and is unique per school across claims and
  manual `BANK_TRANSFER` payments (both directions: `recordManual` consults
  approved claims).
- **Receipt and notifications run after commit** and can only fail soft; retry
  is `POST …/receipt/retry`.
- **Reminders are never suppressed**: nothing about a pending claim touches the
  invoice, so debtor lists and reminder campaigns behave as before.
- **No SMS** is added or activated.

## Migration `20270127120000_direct_bank_transfer`

Additive: `schools.direct_bank_transfer_enabled boolean not null default false`;
tables `bank_transfer_checkouts`, `bank_transfer_claims` (RLS enabled + forced).
Updates no existing row, switches nothing on, adds no SECURITY DEFINER function
(count stays 23). Rollback SQL is in the migration header (verified inside a
rolled-back transaction).

## Release hardening (2026-12-01, contract v1.1)

- **Public payment links** (`public_payment_links`): token `<schoolId>.<43 random chars>`, SHA-256 only
  stored, expiry (default 14, max 60 days), revocable, per-link claim cap. The school id in the token lets
  the lookup run under that school's own RLS, so **no SECURITY DEFINER function was added** (count stays 23).
  Claims by a link are visible only through it (`submitter_ref` `l:<id>` namespaces idempotency keys).
  The public API never creates a Paystack link; it only surfaces one the school already issued and is
  still live. Existing Paystack links, webhooks and checkout are untouched.
- **Bank account security**: `PATCH /schools/me` now re-asks for the password when the destination changes
  (it was the bypass); both writers share `bank-destination-change.ts`; every change supersedes open
  checkouts (A→B→A never revives one) and is audited old → new with the superseded count. A source-scanning
  spec fails on any third writer. Audit of other paths: none wrote the columns except `paystack-setup`,
  which writes a different record (the payout request).
- **Receipts**: guardian `GET /portal/students/:studentId/payments/:paymentId/receipt.pdf` and public
  `GET /public/pay/:token/claims/:claimId/receipt.pdf`. Generated on demand by a dependency-free PDF writer
  (no browser in the API process); scoped by guardian link + student + payment, or by link + claim;
  reversed, pending and fully-unapplied payments are 404.
- **Uploads**: built-in structural scan (PNG/JPEG structure, markup in images, PDF active content incl.
  inside Flate object streams, obfuscated names, encryption, decompression bombs), optional ClamAV
  (`CLAMAV_HOST`), quarantine when a configured scanner cannot answer, safe streamed download
  (`attachment`, `nosniff`, `sandbox`), audited.
- **Unapplied funds** (`paystack_payment_exceptions`) were verified end to end: written by approval,
  listed by the school and platform-admin reconciliation endpoints, reviewable, counted by the revenue
  KPI split (`grossCashCollected` / `unappliedCashCollected`) and closed by a full refund
  (`RESOLVED_BY_REFUND`). Verification found the table's CHECK constraint refused that status; migration
  `20270129120000` widens it. `…/reverify` stays Paystack-only by design.
- **Voice test**: `assistant-voice.service.spec.ts` failed in CI at 23:59 UTC on a month end because its
  clock crossed a UTC month boundary (reproduced: `expected 400 to be 260`); the spec's ledger clock is now
  pinned to mid-month.

## Limitations (also in the PR)

1. Matching is human: no bank API, statement import or automatic matching. The officer's bank transaction
   id is trusted input (unique per school, never from the parent).
2. The built-in scan is structural, not antivirus. Real signature scanning needs a ClamAV the platform must
   run; until `CLAMAV_HOST` is set, only the structural layer protects staff who download proofs, which are
   attachment-only. ClamAV integration is tested against a protocol fake, not a real clamd.
3. Receipt PDFs are plain (no logo / school colours); the branded HTML receipt in storage is unchanged.
   Text outside Latin-1 is replaced by "?" and the naira sign is written "NGN".
4. Unapplied funds live in the existing `paystack_payment_exceptions` table (name predates this feature).
   There is no in-product "apply to another invoice" step: recovery is review or a full refund.
5. A public link is a bearer capability: anyone holding it can submit claims for that invoice (capped,
   and every claim is still verified against the bank statement by staff). Tokens cannot be re-displayed.
6. `fee-risk` (existing, not changed) judges on-time payment by gross `amount`, so unapplied surplus can
   count towards "paid by due date"; same for Paystack overpayments.
7. The e2e suite has no Playwright journey for bank transfer (UI is Codex's); API behaviour is covered by
   real-database HTTP tests.
8. Local verification used PostgreSQL 16; CI runs 18 (see the PR for the CI run on the final commit).


## v1.2 (issue #581, PR #583)

- **Why**: the production pilot reported "This bank transaction has already been posted" approving a claim on an older invoice. v1.1 required
  a typed id and treated every unique violation and every repeat of any text as a duplicate. v1.2 separates evidence from proof (§14 of the
  contract), classifies conflicts from data, and makes the id optional with explicit statement verification and an evidence review.
- **Design**: identifier kinds; hard conflict only for a specific identifier; evidence review (same amount ±24 h, same payer ±72 h) needing
  `confirmNoDuplicate`; pg advisory transaction locks per credit shape and per identifier so racing claims serialise; claim-scoped
  idempotency (`btc:<claimId>`) and replay returning the existing record; the audit row records kind, source, verification and review.
- **Receipts**: attempt columns on `payments`, one status derivation (`receipt-state.ts`) used by every surface, a durable retry job,
  staff retry, guardian `receipts[]`. Unapplied-only payments are `UNAPPLIED` (acknowledged to staff, no receipt number).
- **Finance reads**: pending summary/counts (also on dashboards), student finance search (indexed prefix), guardian payment options.
- **Limitations (new)**: no identifier ⇒ no uniqueness proof (see runbook); the duplicate window is a heuristic (24 h / 72 h); search is prefix
  not substring (no trigram extension assumed); arrears are earlier-start-date terms only; receipt auto-retry covers the last 14 days;
  acknowledgement for unapplied funds is staff-facing only (no parent-facing receipt-like document); the root cause of the production
  conflict remains unconfirmed until the claim id is examined.

### Financial-integrity review (PR #583)

- **Lock coverage.** The first cut keyed the advisory lock on the credit's minute, but the review window is 24 h (72 h for the same payer): two
  approvals typed at 10:00 and 10:07 took different locks and could both pass. Now every approval of an amount takes one per-school, per-amount
  lock (plus the identifier lock for a specific id), so anything that could see another as a candidate serialises.
- **Mixed references.** A credit approved with no id is still a candidate for a later approval with a specific id (and the reverse); only a
  *different specific id* rules a credit out. Tests race both orders and fail against the previous behaviour.
- **A hole found by test**: the replacement CHECK let an approved claim with neither a kind nor an identifier through (a NULL branch passes a CHECK).
  Guarded and covered by a database-level test of every shape v1.1 may write.
- **Migrations**: restructured into six files after measuring (see the runbook): no write stalls beyond ~0.2 s at 1.2 M payments, `lock_timeout`
  fail-fast, indexes `CONCURRENTLY`, no backfill.
