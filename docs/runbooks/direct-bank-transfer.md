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
