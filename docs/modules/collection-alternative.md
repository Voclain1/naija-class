# Collection alternative + virtual-account plug-in

Static portal wallet parents fund any amount, any time. This is the
foundation; a bank/provider-issued per-student virtual account plugs in
later as another rail into the same wallet/ledger/reconciliation.

## Parent flow
1. Portal wallet card shows child name, admission number, balance.
2. Direct transfer to the school's own settlement account (Settings →
   Finance → Payment settings; displayed only when enabled + complete).
   SchoolKit never holds the money.
3. Narration reference evidently carries identity, e.g.
   `ST-PAUL-2026-001-AMARA-OKAFOR-K7` (school–admission–student–checksum).
4. Bursar records the statement credit (`POST /collection/inbound-credits`);
   a checksum-valid reference matching a student grants the wallet once
   (unique bank reference = duplicate protection) — only while the student
   wallet is switched on for the school. Wallet off: the credit queues
   UNMATCHED and resolving is refused until the owner/admin turns the
   wallet on; no balance is created. Collection grants do not auto-apply
   to arrears and carry no receipt (NOT_APPLICABLE); balance carries forward.
5. Missing/wrong reference → UNMATCHED queue, resolved by bursar with a
   reason (`POST /collection/inbound-credits/:id/resolve`). Never lost,
   never guessed.

## Finance surface
Finance → Transactions (`/finance/transactions`, owner/admin/bursar):
payments, wallet top-ups, bank claims, refunds, unmatched credits,
reconciliation totals, CSV export. Money totals and CSV share an
Africa/Lagos date window (`?from=YYYY-MM-DD&to=YYYY-MM-DD`, max one year);
totals are DB aggregates over the whole window, never sums of the capped
row list. Pending-claim and unmatched-credit counts are all-time queue
counts so old items never age out of view. API: `GET /collection/transactions`,
`GET /collection/transactions/export.csv`,
`GET /collection/students/:id/identity`.

## Virtual-account rail (disabled)
`virtual-account-provider.ts` defines the adapter (capabilities incl.
student-name-on-enquiry and minors-without-BVN, create/deactivate, signed
webhook credit events) and `virtual_account_assignments` stores assignments
DISABLED by default. No provider is registered and no account may be
promised/activated until an issuer confirms in writing: name format,
lawful minors/BVN structure, test account, bank-app screenshots, fees,
settlement destination/timing. Provider credits will enter through the
same inbound-credit matching, so wallet/receipts/alerts need no rebuild.

## Alerts
Matched/unmatched state is visible on Transactions; audit log records
`collection.inbound-matched`. No parent receipt/email is sent on a collection match yet. (Push/email
alerting on match is a follow-up, not claimed.)

## Transaction detail slideover

Finance → Transactions rows open a detail slideover for every kind
(wallet top-up, invoice payment, bank-transfer claim, refund, bank
credit), deep-linked as `/finance/transactions?txn=TYPE:id` with
prev/next through the visible rows. API: `GET /collection/transactions/:type/:id`
(`payment.read` + finance visibility) returns one DTO shape; kind-specific
facts ride in `details`, and `related` links e.g. a refund to its payment
or a granted bank credit to its wallet top-up. Receipt actions, student
and invoice links are in the panel. An unmatched (or matched but not yet
granted) bank credit can be resolved to a student in the panel
(`payment.record`); the grant is then atomic and idempotent: the bank
reference is advisory-locked on record, the credit row is locked on
resolve/grant, the student must belong to the school, a granted credit
cannot move to another student, and the credit is claimed
(`paymentId` null → payment) before the wallet grant so a concurrent
resolve rolls back instead of double-granting. Re-recording a duplicate
reference with a different amount/student is a conflict; re-recording an
ungranted match completes the grant.
