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

## Limitations (also in the PR)

1. No unauthenticated public checkout: existing "payment links" are
   Paystack-hosted and carry no school-signed token; this rides the guardian
   portal session.
2. `PATCH /schools/me` can still change the same bank columns without the
   password re-check (existing behaviour, audited old → new). Changes made there
   are detected by the fingerprint but not re-authenticated.
3. The reconciliation queue is the existing `paystack_payment_exceptions` table
   (name predates this); bank-transfer rows use the `BTX-<paymentId>` reference.
4. Refunding a bank-transfer payment uses the existing manual-reversal flow.
5. Matching is human: no bank API, statement import or automatic matching.
6. Proof files are not virus-scanned (type/size/magic only) and never served
   inline: only a five-minute signed link, audited.
