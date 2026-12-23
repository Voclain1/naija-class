# Student wallet (student credit balances)

Status: **Phase A+B merged (PR #668); bursary/parent UI merged (PR #669);
backfill tool merged (#670), not run. Wallet PR1 merged (#671): school
self-serve toggle + payment preference + Finance settings + one-time
owner/admin/bursar banner + What's new (staff and parent) + help-guide
section. Wallet PR2: parent any-amount top-up (purpose=WALLET).** The
wallet is off by default for every school. While it is off, excess stays
unapplied with an OPEN exception exactly as before, auto-apply defaults
OFF, and only balance reads, reversals and refund-out of existing credit
work.

Context: overpayment credit, arrears and wrong-account correction (the
enterprise scope a large school asked for). Today real-money excess sits as
unapplied funds on the payment row (`allocatedKobo < amount`) with an OPEN
reconciliation exception, and the re-apply primitive
(`UnappliedFundsService`) can only move it to the same student's same-term
sequence-0 invoice. There is no way to hold money for a student across
terms, apply part of it, or correct a payment made for the wrong child.
Student credit is that holding place: an append-only ledger, not a wallet
column.

## 1. Principles / policies preserved

- No cancellation with recorded payments; issued records preserved;
  supplementary billing allowed after full payment.
- Reallocation is authorised, audited and idempotent. Same student + same
  tenant stays the default; cross-student only through the wrong-account
  dual entry (§4.3).
- Money is Int kobo; balances are never computed in the frontend; every
  mutation writes `audit_logs` in the same transaction.
- Tenant isolation: caller runs inside `withTenant(schoolId)`, every query
  filters `school_id`, the table is under FORCE RLS.
- **Flag off never strands credit.** Turning the switch off stops new
  grants/applies/reallocations; balance reads and reversals still work.

## 2. Ledger schema — `StudentCreditEntry` (append-only)

Table `student_credit_entries`, migration `20270322120000_student_credit_entries`.

- `id` uuid PK; `school_id` FK `Restrict`; `student_id` plain FK,
  service-validated under the student row lock (historical finance
  attribution survives student lifecycle changes).
- `kind` CHECK: `GRANT`, `APPLY`, `REVERSE_GRANT`, `REVERSE_APPLY`,
  `REFUND_OUT`, `WRONG_ACCOUNT_OUT`, `WRONG_ACCOUNT_IN`, `MANUAL_GRANT`,
  `MANUAL_ADJUST`. The last three groups are reserved vocabulary for the
  refund/manual flows (§6) so they need no CHECK-widening migration later.
- `amount_kobo` Int **signed**, CHECK `<> 0` and direction per kind:
  `GRANT`/`MANUAL_GRANT`/`WRONG_ACCOUNT_IN`/`REVERSE_APPLY` > 0;
  `APPLY`/`REFUND_OUT`/`WRONG_ACCOUNT_OUT`/`REVERSE_GRANT` < 0;
  `MANUAL_ADJUST` either sign.
- **Balance = `SUM(amount_kobo)` per (school, student).** No mutable
  balance column.
- Provenance: `source_payment_id`, `source_invoice_id`,
  `target_invoice_id` (APPLY/REVERSE_APPLY only, CHECKed),
  `reverses_entry_id` (reversals only, CHECKed, **partial unique** — an
  entry is reversed at most once), `reference` (idempotency), `reason`,
  `evidence_note` (wrong-account payer evidence), `created_by`
  (null = system), `created_at`. No `updated_at`: rows never change.
- Unique `[school_id, kind, reference]`; indexes
  `[school_id, student_id, created_at, id]`, `[school_id, source_payment_id]`,
  `[school_id, target_invoice_id]`.
- Migration: FORCE RLS `tenant_isolation`, immutability trigger
  (`BEFORE UPDATE OR DELETE` raises; the one escape is whole-school
  deletion via `schools.deletion_started_at`, as `store_movements` allows),
  no UPDATE privilege for `app_user`, `REVOKE TRUNCATE`. Additive only.

### Double-count invariants

- A grant does **not** move `payment.allocatedKobo` (that column keeps
  meaning "applied to the payment's invoice", and receipts/finance read it
  that way). The ledger consumes the remainder instead:
  `allocatedKobo + net GRANTs from the payment ≤ payment.amount`, checked
  in `grantFromUnapplied` under the payment row lock.
  `UnappliedFundsService` subtracts the same net grants before re-applying,
  so grant-then-repoint cannot move the same kobo twice (and repoint-then-
  grant sees the reduced remainder). A grant also closes the payment's
  reconciliation exception `RESOLVED_BY_CREDIT` (or reduces its
  `unappliedKobo` when partial; reversing the grant reopens it), and the
  finance revenue-trajectory unapplied total excludes net grants, so the
  queue and totals never double-count credit.
- `invoiceAllocatedTotal` now adds credit: SUCCESS payments' allocated sum
  `− SUM(amount_kobo)` over `APPLY`/`REVERSE_APPLY` entries for the invoice
  (APPLY is negative, its reversal positive, so they net). With no credit
  entries this is exactly the old total. GRANTs never count toward an
  invoice; money reaches an invoice only via APPLY.

## 3. Service — `StudentCreditService`

`apps/api/src/modules/payments/student-credit.service.ts`, wired into
`PaymentsModule` (with `FeatureSwitchesModule`), exported, with
`StudentCreditController` (§5). `InvoiceGenerationService` gets a stateless
instance from `InvoicesModule` for auto-apply on issue.

Caller contract (the `UnappliedFundsService` pattern): methods take the
tenant transaction client and run inside the caller's
`withTenant(schoolId, …)`, so entry + invoice recompute + audit commit
together. The caller owns actor authentication/authorisation; the service
re-validates every row against `schoolId`, checks the switch from the
school row locked `FOR SHARE` via `FeatureSwitchesService.isOnFromStored`,
and records actor/authorisation.

**Lock order everywhere:** school `FOR SHARE` → student row(s) `FOR UPDATE`
(sorted by id when two) → payment → invoice. The student lock serialises
concurrent applies so the balance check cannot overdraw.

**Idempotency:** `reference` unique per (school, kind). Same reference +
same shape replays the original entry (`replayed: true`, nothing written,
even if the switch has since been turned off — a replay is not a new
grant). Same reference + different shape → `STUDENT_CREDIT_REFERENCE_REUSED`.

- `balance(db, schoolId, studentId)` — ledger sum; works flag-off;
  foreign/unknown student → `NOT_FOUND`.
- `grantFromUnapplied(db, {studentId, paymentId, amountKobo, reference, …})`
  — payment must be SUCCESS, the student's own, with enough unapplied
  remainder net of prior grants. Audit `student-credit.granted`.
- `applyToInvoice(db, {studentId, invoiceId, amountKobo?, reference, …})`
  — invoice must be the student's and non-terminal
  (`CANCELLED`/`DRAFT`/`REFUNDED` refused); amount ≤ min(balance,
  outstanding), omitted = that minimum (partial credit is normal; the
  remainder stays). APPLY entry, then totalPaid/status/instalments
  recomputed from the ledger. Audits `student-credit.applied` +
  `invoice.payment-applied`.
- `reverseEntry(db, {entryId, reference, …})` — GRANT→`REVERSE_GRANT`,
  APPLY→`REVERSE_APPLY` (invoice recomputed; a since-terminal invoice keeps
  its status, only its total moves). Refuses when the grant was already
  spent (reverse the application first) and when already reversed.
  Wrong-account legs are not reversed here — move the money back with a new
  authorised reallocation so both students keep a dual-entry trail. Works
  flag-off. Audit `student-credit.reversed`.
- `reallocateWrongAccount(db, {sourceStudentId, targetStudentId, amountKobo,
  reference, sourcePaymentId?, authorisation: {authorisedBy, reason,
  evidenceNote}, …})` — §4.3.

## 4. Flows

### 4.1 Overpayment → credit

On excess in the Paystack checkout / payment-link / verified bank-transfer
paths, if the switch is on: GRANT with reference `credit-grant:{paymentId}`,
no reconciliation exception opened, parent wording "held as credit on the
student's account" (confirmation email and receipt). Manual overpayment
only with explicit `confirmCredit` on the request, else rejected as today;
`confirmCredit` with the switch off is a clear `STUDENT_CREDIT_DISABLED`
rejection. Each excess path takes the student lock before the invoice lock
(`prepareExcess`) when the switch is on, preserving the global lock order;
flag off, the existing order and behaviour are untouched.

### 4.2 Apply credit to invoice

Manual apply (§3, `payment.record`). Auto-apply on invoice issue is
per-school config `schools.student_credit_auto_apply`
(OFF default / ON_INVOICE_ISSUE / OLDEST_ARREARS_FIRST), set via
`PATCH /student-credit/config` (`student-credit.adjust`) and only acting while the
platform switch is on. It runs in the issue transaction — term generation,
supplementary billing and store charges invoices — applying partial credit
oldest-due-first in the arrears mode, with bulk students sorted by id for
lock ordering and references `credit-auto-apply:{trigger}:{target}`.

### 4.3 Wrong-account reallocation (cross-student)

Parent paid student A, meant B. Requirements enforced by the service:
same school, authorisation (`authorisedBy` + `reason` + `evidenceNote`,
all recorded), amount covered by A's credit balance and/or the unapplied
remainder of the named source payment. Dual entries in one transaction:
`WRONG_ACCOUNT_OUT` (−) on A, `WRONG_ACCOUNT_IN` (+) on B, one shared
reference, net zero across the school; audits on both students. If the
money is still unapplied on the payment, the shortfall is granted to A
first (reference `${reference}:grant`) so A's balance never goes negative
and the payment's funds are consumed once. If A's credit was already
applied to A's invoice, the service refuses — reverse that application
first, then reallocate. Already refunded/spent beyond reversal: block and
escalate as a manual finance case. Replay returns the original pair.

Who may authorise is enforced by the controller: `student-credit.adjust`
(owner/admin/bursar by default — Voclain, 2026-12-23) plus the finance-
visibility re-check below; the authoriser recorded is the signed-in
caller, never a client-supplied id.

### 4.4 Refund, cancellation, leaving

- `REFUND_OUT` records credit paid back to the payer (`student-credit.adjust`, reason
  required, works flag-off; no provider movement). Refunding a source
  payment after grant/apply reverses applications newest-first until the
  balance covers the grants, then reverses the grants, in the refund
  transaction before the provider call — a provider failure rolls the
  reversals back. If the credit was already paid out, adjusted away or
  moved wrong-account, the refund blocks with
  `STUDENT_CREDIT_REFUND_BLOCKED` and writes nothing: a manual finance
  case, never a double-pay. The payment's exceptions (BTX-/PSK-/link
  reference) close `RESOLVED_BY_REFUND`.
- Cancel blocked while net credit is applied to the invoice
  (`INVOICE_HAS_CREDIT_APPLIED`, ledger-checked under the invoice lock so
  a stale `totalPaid` cannot hide it), unless reversed first.
- Leaving/graduation: balance refunded (`REFUND_OUT`) or moved to a sibling
  only via the authorised dual entry. No expiry by default; deactivated
  students keep a readable ledger. Student portal never shows credit
  (existing rule: no fees for students); the guardian invoice payload
  carries `creditBalanceKobo` + ledger lines (parent card rendering is
  deferred UI, §6).

### 4.5 Parent wallet top-up (any amount, no invoice)

A guardian may add any amount (minimum ₦1) to the student's wallet ahead
of future bills: `POST /portal/students/:id/wallet/top-up`
(`{ amountKobo, returnTo, requestId }`). The payment row carries
`purpose = 'WALLET'` and no invoice (migration `20270327120000`:
`payments.purpose` INVOICE/WALLET, `invoice_id` nullable, CHECK ties the
two shapes apart). Money settles to the school's Paystack subaccount as
usual; the wallet is only this ledger — no BVN, no virtual account.

- **Initiation guards, server-side inside the transaction:** guardian
  linked to the student (`withGuardian`), the `student-credit` switch on
  for the school (read from the school row, never the cache), and
  Paystack enabled with a subaccount. Wallet off → `403
  STUDENT_CREDIT_DISABLED`, no payment row created.
- **Idempotency** mirrors guardian invoice checkout: one `requestId` per
  top-up form, reused on retry, resumes the same checkout; the same id
  with a different amount/student is `IDEMPOTENCY_CONFLICT`; a terminal
  attempt answers `GUARDIAN_CHECKOUT_RECOVER`. A new `requestId` is a new
  top-up — parents may top up repeatedly, so there is no
  one-in-flight-per-student block.
- **Verified success grants in full, once:** webhook and the guardian
  verify poll share `applyPaystackSuccess`; a WALLET payment is claimed
  SUCCESS with `allocatedKobo = 0` and `grantWalletTopUp` writes the
  GRANT (reference `wallet-topup:{paymentId}`, reason "Parent wallet
  top-up") in the same transaction, under the same unapplied cap as
  §3. Amount/currency/reference mismatch grants nothing, audits
  `payment.reconciliation.opened` (there is no invoice to hang an
  exception on) and leaves the payment PENDING for a correct
  verification. The grant is deliberately **not** re-gated on the
  switch: initiation was gated, but money Paystack verified must land
  even if the school switched the wallet off mid-checkout.
- **Acknowledgement:** confirmation email in the school's name ("Added
  to the student's wallet", no invoice/balance rows) and the portal
  wallet card history ("Added to wallet"). There is no invoice receipt
  PDF for a top-up (`receiptStatus: NOT_APPLICABLE`); the receipt for
  the money is issued when credit is applied to an invoice, as today.
- **Portal:** the guardian invoice payload carries `wallet: { enabled,
  topUpAvailable, balanceKobo, paymentPreference }` (never the student
  portal). The card shows balance/history whenever money is held, the
  top-up form only while `topUpAvailable`, and orders emphasis by
  `paymentPreference` (INVOICE_FIRST / WALLET_FIRST / PARENT_CHOOSES —
  the school-facing setting is wallet PR1; until it lands the payload
  reports PARENT_CHOOSES and both routes stay equally available).
- **Bursary:** Finance → Student credit lists wallet top-ups per student
  (amount, date, state) and labels the ledger entry "Parent wallet
  top-up", distinct from an overpayment grant. Wallet payments appear in
  the payments list with `purpose: "WALLET"` and `invoiceId: null`;
  revenue trajectory and invoice totals exclude them (no invoice), so
  top-up cash is never double-counted as fee collection — it counts when
  applied.
- **Refund:** refunding a top-up payment reverses its grant (and any
  applications first, §4.4) and returns the money via Paystack; if the
  credit was already paid out or moved, the refund blocks as a manual
  finance case. Re-pointing unapplied funds refuses wallet payments —
  wallet money reaches an invoice by applying credit, never by moving
  the payment row.

## 5. Feature flag & permissions

- Stored switch `student-credit` in `FEATURE_KEYS`
  (`packages/types/src/feature-switches`), label "Student wallet", off by
  default. It is the one school-writable feature switch: an owner/admin
  turns it on or off in **Settings → Finance → Payments**
  (`PATCH /student-credit/config` with `enabled`), audited as
  `student-wallet.config`, other switch keys preserved under the school
  row lock. The platform operator can still flip it in the generic
  feature-switch screen, and `FEATURES_DISABLED` still wins over the
  school's choice (config DTO separates `schoolEnabled`, `platformDisabled`
  and effective `enabled`). Checked inside the money transaction via
  `isOnFromStored` on the locked school row.
- Payment preference `schools.student_wallet_payment_preference`
  (`INVOICE_FIRST` default / `WALLET_FIRST` / `PARENT_CHOSES`, migration
  `20270326120000`, additive): owner/admin only, same audited config
  write. It orders parent payment choices in the top-up flow (PR2); in
  PR1 parents still pay invoices as today and excess goes to the wallet
  while it is on. Bursar can read config/preference, not change them.
- Permissions: read balance/ledger/config = `payment.read` + finance
  "payments" visibility; grant-from-unapplied/apply = `payment.record`
  (owner/admin/bursar); manual grant/adjust/refund-out/reversal/
  wrong-account/config = `student-credit.adjust` **and** not switched off
  in finance visibility (controller re-check,
  `assertStudentCreditAdjustAllowed`). The bursar has almost the same
  finance privileges as the owner by default (Voclain, 2026-12-23), so
  the permission is granted to admin (seed + migration `20270323120000`)
  and to bursar (`PHASE_3_BURSAR_PERMISSIONS` + migration
  `20270324120000`); owner holds the wildcard. An owner/admin turns it
  off for the bursar role or one person in **Settings → Finance
  visibility**: a bursar role/person grant without the `student_credit`
  option (OFF / SUMMARY / READ_ONLY / CUSTOM unticked) denies the adjust
  handlers, a person grant overrides the role grant, and clearing the
  grant restores the default. Owner/admin are never switched off by a
  grant. Principal/teacher and other roles hold neither the permission
  nor the option by default; they reach adjust only where an admin
  enables finance for them there (FULL, or CUSTOM with `student_credit`
  ticked). There is no role-permission CRUD and system roles are global
  rows, so this per-school choice lives in `finance_visibility_grants`,
  not in a permission edit. Boundary: switching adjust off does not
  remove grant-from-unapplied/apply (`payment.record`) or credit reads
  (`payment.read`) — those remain ordinary bursar finance work.
- API: `GET /student-credit/config` (also `schoolEnabled`,
  `platformDisabled`, `paymentPreference`, `canConfigureWallet`),
  `PATCH /student-credit/config` (any of `enabled`, `paymentPreference`,
  `autoApply`; the first two owner/admin role re-fetched server-side,
  auto-apply keeps the adjust path),
  `GET /student-credit/students/:studentId`,
  `POST …/students/:studentId/{grant,apply,manual-grant,adjust,refund-out}`,
  `POST /student-credit/entries/:entryId/reverse`,
  `POST /student-credit/wrong-account`. DTOs in
  `packages/types/src/finance/student-credit.dto.ts`. Config/balance DTOs
  also carry `canAdjust` (the caller's resolved adjust decision — role
  permission or explicit grant, minus an admin switch-off — so the UI can
  hide adjust forms for a switched-off bursar; presentation only, the
  controller still re-checks) and config carries `hasCreditEntries` (the
  flag-off reachability signal below).

## 6. Enablement blockers — do not switch a school on until these land

Landed in Phase B: exception close-down + finance totals (1),
refund-after-grant/apply + cancel guard (2), controller + permission +
permission gate + parent payload (3), real-Postgres integration tests for
the hooks and append-only trigger (4, partial — RLS insert refusal and
TRUNCATE as `app_user` still belong to the RLS suite).

Landed in the UI PR (#669): bursary section at Finance → Student credit
(student search, balance, ledger history, grant-from-unapplied, apply,
manual grant/adjust, refund-out, entry reversal, wrong-account move with
evidence, auto-apply config) and the parent portal credit card rendered
from `creditBalanceKobo`/`creditEntries`. Adjust forms render only on
the server's `canAdjust`. Every mutation sends a per-form idempotency
reference, so a retry replays instead of double-moving. Student portal
still never shows credit.

Wallet PR1 (draft): the section is renamed **Student wallet** and is
always discoverable by owner/admin/bursar; off + no entries explains the
toggle and links owner/admin to payment settings (bursar is told to ask
an owner/admin), off + entries keeps ledger/refund/reversal reachable.
Settings card (toggle with confirm, preference radios, auto-apply) sits
in Settings → Finance → Payments. A dismissible one-time banner in the
admin shell announces it to owner/admin/bursar (dismissal keyed by
school + user in the browser, like the setup introduction), linking to
What's new and the role's next step. Staff and parent What's new entries
and a help-guide section describe only what PR1 does — no parent top-up
claim.

Still open:

1. Partner API/webhooks (arrears incl. `creditBalanceKobo`,
   `overpayment.credited` / `credit.applied` / `credit.reversed` /
   `wrong_account.reallocated`) — Phase C. Foundation check (2026-12-23,
   main `0fb6b4a`): there is no partner API foundation to build on yet —
   no partner module, no school-scoped API keys, no outbound webhook
   delivery/signing in `apps/api` (inbound Paystack/Meta webhooks only).
   Phase C therefore starts with that foundation (keys, tenant-scoped
   auth, signed delivery with retries/idempotency), then the credit
   endpoints/events. Until then the enterprise sample document carries
   the intended credit payload shapes as draft-only additions; nothing
   in it is live.
2. Parent wallet top-up (any amount into the wallet, checkout purpose,
   portal CTA per payment preference) — PR2. Until it lands, parents pay
   invoices as today; only excess reaches the wallet.
3. Backfill has not been run; pilot schools review the dry-run first.

## 7. Migration / rollback

Additive table + feature key (no seed turns it on). Deploy flag-off = no
behaviour change; `invoiceAllocatedTotal` is unchanged while no credit
entries exist. Rollback: disable the flag, revert code; table/rows
retained, balances readable; never delete the ledger.

### Backfill of existing unapplied exceptions

No automatic backfill runs on deploy or enablement. The operator tool
(`apps/api/scripts/backfill-student-credit.ts`, logic in
`student-credit-backfill.ts`) grants a reviewed school's pre-existing
unapplied queue as credit, mirroring what the live excess paths would
have done had the switch been on:

```text
pnpm --filter @school-kit/api backfill-student-credit -- --school-id <uuid>
pnpm --filter @school-kit/api backfill-student-credit -- --school-id <uuid> \
  --apply --confirm-school-id <uuid> \
  --actor-user-id <uuid> --actor-school-id <uuid> [--limit 100]
```

- **Dry-run by default**, one school per invocation; it prints candidates,
  skipped rows with reasons, and totals, and writes nothing. It works
  with the switch off, so a pilot school's queue can be reviewed before
  enablement. `--apply` requires a platform-admin actor, the exact
  school id typed back, and the switch **on** for that school — the tool
  never enables the feature, and `grantFromUnapplied` re-checks the
  switch under the school row lock for every grant.
- **Conservative candidates**: open exceptions (`OPEN` / `ACKNOWLEDGED` /
  `PROVIDER_ESCALATED` / `EVIDENCE_RECORDED`) with `unappliedKobo > 0`
  that resolve to exactly one SUCCESS payment of the same school/student
  whose still-unapplied remainder (net of grants already taken from it)
  equals the exception amount exactly. `BTX-`/`PSK-` references resolve
  by embedded payment id, payment-link exceptions by provider reference.
  Everything else — unresolvable, reversed, duplicate exceptions for one
  payment, amount mismatch, a prior backfill grant (live or reversed) —
  is skipped with a reason for a human, never guessed at. Exceptions
  without `unappliedKobo` (verification mismatches etc.) are never
  candidates.
- **Idempotent and audited**: grant reference
  `credit-backfill:{paymentId}`; granted exceptions close
  `RESOLVED_BY_CREDIT` and leave the queue, so re-running continues or
  no-ops. Each grant writes the usual `student-credit.granted` audit
  (actor = the operator) and each non-empty batch a
  `student-credit.backfilled` summary. One tenant transaction per batch
  (`--limit`, default 100, max 500): the batch commits whole or not at
  all, candidates granted in student-id order. Skipped rows stay at the
  head of the queue — resolve them or raise `--limit` to reach rows
  behind them. Manual grant from the unapplied queue remains available
  per school after opt-in for anything the tool skips.

## 8. Tests

`student-credit.service.spec.ts` (in-memory fake modelling row locks and
the ledger): grant + balance + audit, double-grant replay and
reference-reuse conflict, cumulative unapplied cap, partial apply and
apply-all, double-apply replay, **concurrent applies cannot overdraw**,
flag off (grant/apply refused, balance + reversal work), cross-tenant
invisibility, reverse-apply restoring balance/invoice, spent-grant
reversal refusal, wrong-account dual entry + replay, wrong-account from
unapplied funds, missing-authorisation refusal, excess grant closing/
reducing/reopening the exception, flag-off excess no-op, manual
grant/adjust/refund-out caps, refund after grant/apply/paid-out/
wrong-account, auto-apply OFF/ON_INVOICE_ISSUE/OLDEST_ARREARS_FIRST,
cancel blocked with credit applied, permission matrix.
`student-credit-phase-b.spec.ts` (real Postgres): manual and bank-transfer
excess flag on/off, refund after apply end-to-end, auto-apply on
supplementary issue, append-only UPDATE/DELETE refusal as `app_user`.
Wallet top-up: `student-credit.service.spec.ts` grant/replay/switch-off/
mismatch cases, `portal-payments.controller.spec.ts` any-amount
initiation + replay + conflict + verified grant + webhook replay +
wallet-off/cross-family/minimum guards (real Postgres),
`refunds.service.spec.ts` top-up refund, confirmation-email wording,
portal `wallet-topup.spec.ts` (amount parsing, preference CTA, wallet-off
rendering), `e2e/tests/student-wallet-topup.spec.ts` (mocked portal +
bursary, phone widths).
`student-credit-backfill.spec.ts` + `.args.spec.ts`: dry-run planning for
BTX/PSK/provider references, every skip reason, batch limit/truncation,
apply refused flag-off, grant + batch audit, idempotent rerun; argument
guards (one school, actor + typed confirmation, bounded limit, unknown
flags rejected).

## 9. Phasing

- **Phase A (this PR):** schema + migration, feature key, service + tests,
  allocation-total extension, unapplied-repoint guard. Flag off, no UI, no
  hook into payment paths.
- **Phase B (this PR):** excess-path hooks, exception/finance
  close-down, auto-apply config, refund/cancel guards, controller +
  permission, parent payload. UI deferred (§6).
- **UI (PR #669, merged):** bursary section + parent credit card, flag off.
- **Wallet PR1 (draft):** self-serve toggle, payment preference, Finance
  settings, announcement banner, What's new, help guide. Off by default.
- **Wallet PR2:** parent top-up + portal CTA per preference.
- **Phase C:** partner API/webhooks (foundation first — §6 item 1), pilot
  school. The unapplied-exception backfill tool (§7) lands ahead of
  Phase C so a pilot school's existing queue can be granted at
  enablement; it changes nothing while the switch is off and has not
  been run against production.
