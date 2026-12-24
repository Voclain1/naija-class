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
   (unique bank reference = duplicate protection), oldest arrears apply per
   wallet settings, balance carries forward. Receipts use the existing
   payment/receipt path.
5. Missing/wrong reference → UNMATCHED queue, resolved by bursar with a
   reason (`POST /collection/inbound-credits/:id/resolve`). Never lost,
   never guessed.

## Finance surface
Finance → Transactions (`/finance/transactions`, owner/admin/bursar):
payments, wallet top-ups, bank claims, refunds, unmatched credits,
reconciliation totals, CSV export. API: `GET /collection/transactions`,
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
`collection.inbound-matched`. Parent receipt follows the existing payment
receipt flow. (Push/email alerting on match is a follow-up, not claimed.)
