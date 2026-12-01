# Direct Bank Transfer — operations runbook

Issue #577, PR #580. Contract: `docs/direct-bank-transfer-api.md`. Design and limits:
`docs/modules/direct-bank-transfer.md`. **Nothing here switches anything on by itself.**

## Switches (all default OFF)

| Switch | Who sets it | Effect |
|---|---|---|
| `direct-bank-transfer` feature key | Platform admin: `PATCH /platform-admin/schools/:id/features {key, enabled}` | Rollout gate for one school |
| `FEATURES_DISABLED=direct-bank-transfer` (API env) | Operator | Platform-wide kill, wins over every school |
| `schools.direct_bank_transfer_enabled` | School owner/admin: `PUT /finance/bank-transfer/settings` | The school's own opt-in |
| Complete bank details | School | Bank name, account name, 10-digit number |

All three must hold. Turning any one off stops new checkouts and claims on the next request;
claims already made can still be decided (money may have arrived).

## Environment

- `CLAMAV_HOST` / `CLAMAV_PORT` (default 3310): optional ClamAV daemon for uploaded proofs. Unset =
  built-in structural scan only. **Set and unreachable = proofs are held (QUARANTINED), claims still accepted.**
  `.env.example` documents both. Production should run ClamAV before the feature is activated for a school.
- No new secret. Public link tokens are random and stored as SHA-256 only; they do not use `RESULT_PIN_HMAC_KEY`.
- Receipt PDFs are generated in the API process (no browser needed).

## Everyday operations

- **A school lost its password / bank account was changed by mistake**: `PUT /finance/bank-transfer/settings`
  (or `PATCH /schools/me`) needs the owner/admin's password. Every change writes
  `school.update` / `bank-transfer.settings.update` with old → new and `bank-transfer.checkouts.superseded`
  with how many parent checkouts it invalidated.
- **Suspected fraud / leaked link**: revoke the link (`POST /finance/public-links/:id/revoke`), or kill
  the whole feature with `FEATURES_DISABLED=direct-bank-transfer` and restart. Revoked/expired links answer 410.
- **Receipt did not issue**: `POST /finance/bank-transfers/:claimId/receipt/retry` (idempotent, never a second number).
- **Held proof**: `POST /finance/bank-transfers/:claimId/proof/rescan`. Clean → opens; a signature → the file is deleted.
- **Unapplied funds**: `GET /payments/invoice/:invoiceId/reconciliation` lists them (`reference BTX-<paymentId>`).
  Owner/admin review them (`…/reconciliation/review`). Returning the money is a full refund (`POST /refunds`),
  which closes the row as `RESOLVED_BY_REFUND`. The platform admin sees the same rows in
  `GET /platform-admin/schools/:id/payments/reconciliation`. (`…/reverify` is Paystack-only and refuses `BTX-` references.)

## Verification queries (read-only)

```sql
-- claims waiting, oldest first
SELECT id, school_id, claimed_kobo, created_at FROM bank_transfer_claims WHERE status='PENDING' ORDER BY created_at;
-- approved claims whose payment has no receipt (retry candidates)
SELECT c.id FROM bank_transfer_claims c JOIN payments p ON p.id=c.payment_id
 WHERE c.status='APPROVED' AND p.status='SUCCESS' AND coalesce(p.allocated_kobo,p.amount)>0 AND p.receipt_url IS NULL;
-- held proofs
SELECT id, school_id FROM bank_transfer_claims WHERE proof_status='QUARANTINED';
-- an approved claim must match its payment (should return 0 rows)
SELECT c.id FROM bank_transfer_claims c JOIN payments p ON p.id=c.payment_id
 WHERE c.status='APPROVED' AND (p.method<>'BANK_TRANSFER' OR p.amount<>c.verified_kobo OR coalesce(p.allocated_kobo,p.amount)<>c.applied_kobo);
```

## Migrations (additive; no production data updated)

1. `20270127120000_direct_bank_transfer`: school opt-in column (default false), checkouts, claims.
2. `20270128120000_bank_transfer_public_checkout`: public links, anonymous submitters, supersession, proof scan state.
3. `20270129120000_exception_resolved_by_refund`: widens a CHECK to allow `RESOLVED_BY_REFUND`.
Rollback notes are in each file's header. Take a restore point before migrating a database that holds real
payments, as for any release (`docs/runbooks/automated-release.md`).

## Activating for a pilot school (needs the owner's approval, not part of this change)

1. School completes bank details and opts in; confirm ClamAV is reachable.
2. Platform admin switches the key on for that school only.
3. Issue one link for a test invoice, make a small real transfer, confirm it end to end (receipt PDF included).
4. Watch `bank-transfer.*` audit actions and the SQL checks above for a week.


## v1.2 (issue #581): approving without a typed id, and receipt reliability

### What changed for operators
- **A bank transaction id is optional.** The officer either types the statement's id, uses the parent's own reference, or approves
  with neither after ticking "I checked the bank statement". The claim records `identifier_kind`
  (`BANK_REFERENCE` specific / `WEAK_REFERENCE` generic / `NONE`), `identifier_source`, `statement_verified` and what the duplicate
  review showed (`duplicate_review`). **Only a `BANK_REFERENCE` is unique** (≥ 8 characters, ≥ 4 digits); generic text such as
  "TRANSFER" is a note. A claim's own id is never used as a bank identifier.
- **Hard vs soft.** Hard conflict (409 `DUPLICATE_BANK_TRANSACTION`, returns the existing record, posts nothing): a specific
  identifier already on an approved claim or a confirmed manual BANK_TRANSFER payment. Soft (409
  `BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED`): other credits of the same amount within 24 h (or the same payer and amount within 72 h);
  the officer confirms it is a separate credit and the confirmation is audited.
- **Unrelated unique violations** are 409 `BANK_TRANSFER_APPROVAL_CONFLICT` (nothing posted), logged with the constraint class only.

### Limits when no bank identifier exists (state this to schools)
SchoolKit cannot prove that a credit without a bank identifier is unique. The controls are the officer's statement check, the
evidence review, per-credit locking so two approvals cannot race past each other, and the audit trail. A school that wants a hard
guarantee should record the statement's reference.

### Investigating the reported production conflict ("already posted" on an older invoice)
The root cause is **unconfirmed**. Plausible causes now removed: a generic identifier (or a bursar's generic manual reference such as
"TRANSFER") matching an unrelated record; any unrelated unique index being reported as a duplicate. To confirm, ask the owner for the
claim id through a secure channel and run (read-only, as the migration role, replacing the id):

```sql
-- the claim and what it conflicted with
SELECT id, status, invoice_id, verified_kobo, bank_txn_id, bank_txn_norm, identifier_kind, payment_id
  FROM bank_transfer_claims WHERE id = '<claim id>';
SELECT id, school_id, status, invoice_id, verified_kobo, bank_txn_norm
  FROM bank_transfer_claims
 WHERE status = 'APPROVED' AND bank_txn_norm = (SELECT upper(regexp_replace(bank_txn_id,'[[:space:]]+','','g')) FROM bank_transfer_claims WHERE id = '<claim id>');
SELECT id, invoice_id, amount, reference, method, status FROM payments
 WHERE method = 'BANK_TRANSFER' AND status = 'SUCCESS'
   AND upper(regexp_replace(reference,'[[:space:]]+','','g')) = (SELECT upper(regexp_replace(bank_txn_id,'[[:space:]]+','','g')) FROM bank_transfer_claims WHERE id = '<claim id>');
```
Do not delete or edit any payment or claim while investigating.

### Receipts
- Every payment path issues its receipt right after commit; **`ReceiptRetryService`** (every minute, `SCHEDULED_JOBS` respected) is the
  safety net: confirmed, applied payments from the last 14 days with no receipt, after a 45 s grace and exponential backoff
  (1, 2, 4 … 60 min), up to 8 automatic attempts. Then the status is `FAILED` and shows to staff with a retry action
  (`POST /payments/:id/receipt/retry`); it never creates a second number.
- Work list (read-only):
```sql
SELECT school_id, id, method, receipt_attempts, receipt_last_error_class, created_at FROM payments
 WHERE status = 'SUCCESS' AND receipt_number IS NULL AND COALESCE(allocated_kobo, amount) > 0 ORDER BY created_at;
```
- A storage outage never changes money: invoices stay paid; payments show `PENDING` until storage recovers.

### Deployment (v1.2)
Migration `20270130120000_bank_transfer_v12` is additive. Its only data statement is a backfill that fills the new evidence columns of
claims that are **already approved** (kind `BANK_REFERENCE`, source `STATEMENT`, verified) — no amount, status, payment or index entry
changes. It relaxes one CHECK (an identifier is optional) and adds indexes (receipt work list, same-amount credit review, student
search). No SECURITY DEFINER function. Safe to deploy before the frontend: v1.1 approve bodies still work (a typed id of a specific
shape behaves as before). Take a restore point first, as for any release with a migration.
