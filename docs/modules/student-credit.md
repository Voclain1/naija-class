# Student credit balances

Status: **Phase A (draft) — backend ledger only, feature-flagged off, no UI,
no payment-path hook.** Merging this changes no behaviour for any school:
the `student-credit` switch is off by default and nothing calls the service
yet.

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
  grant sees the reduced remainder). **Not yet done:** the reconciliation
  exception is not closed/reduced on grant and finance "unapplied" totals
  still count granted funds — an enablement blocker (§6), because the
  queue would double-count until it lands.
- `invoiceAllocatedTotal` now adds credit: SUCCESS payments' allocated sum
  `− SUM(amount_kobo)` over `APPLY`/`REVERSE_APPLY` entries for the invoice
  (APPLY is negative, its reversal positive, so they net). With no credit
  entries this is exactly the old total. GRANTs never count toward an
  invoice; money reaches an invoice only via APPLY.

## 3. Service — `StudentCreditService`

`apps/api/src/modules/payments/student-credit.service.ts`, wired into
`PaymentsModule` (with `FeatureSwitchesModule`), exported, **no controller**.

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

### 4.1 Overpayment → credit (Phase B, not hooked yet)

On excess in the Paystack / payment-link / bank-transfer paths, if the
switch is on: GRANT with reference `credit-grant:{paymentId}`, parent
wording "held as credit on the student's account". Manual overpayment only
with an explicit confirm-credit, else rejected as today. Phase A ships only
the primitive; no payment path calls it.

### 4.2 Apply credit to invoice

Manual apply first release (§3). Auto-apply on invoice issue
(OFF / ON_INVOICE_ISSUE / OLDEST_ARREARS_FIRST, per-school config, bulk
lock ordering by studentId) is Phase C. Default OFF.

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

Who may authorise (owner/admin, or bursar with owner/admin approval) is a
permission the future controller must enforce (`student-credit.adjust`,
owner/admin only, absent from the bursar list) — the service records the
authorisation it was given but cannot yet check the role. Enablement
blocker (§6).

### 4.4 Refund, cancellation, leaving (deferred)

- `REFUND_OUT` when credit is refunded to the payer; provider refund of a
  source payment after grant/apply must reverse APPLY then GRANT in the
  same transaction, or block with a clear error if the credit was spent.
  **Until this lands, refunding a payment whose funds were granted as
  credit would double-pay** — enablement blocker (§6).
- Cancel blocked if APPLY entries exist (like a SUCCESS payment) unless
  reversed first. Not yet wired into invoice cancellation.
- Leaving/graduation: balance refunded (`REFUND_OUT`) or moved to a sibling
  only via the authorised dual entry. No expiry by default; deactivated
  students keep a readable ledger. Student portal never shows credit
  (existing rule: no fees for students); parent portal credit card is
  Phase B UI.

## 5. Feature flag & permissions

- Platform switch `student-credit` in `FEATURE_KEYS`
  (`packages/types/src/feature-switches`), label "Student credit balances",
  off by default, `FEATURES_DISABLED` kill switch applies. It appears in
  the platform operator's existing generic feature-switch screen; there is
  no school-facing UI. Checked inside the money transaction via
  `isOnFromStored` on the locked school row.
- Permissions (Phase B): read = `payment.read` + finance visibility;
  grant/apply = `payment.record`; manual grant/adjust/refund-out/
  wrong-account = new `student-credit.adjust`, owner/admin only.

## 6. Enablement blockers — do not switch a school on until these land

1. Grant closes/reduces the reconciliation exception
   (`RESOLVED_BY_CREDIT` CHECK widen or `unappliedKobo` reduction) and
   finance unapplied totals exclude granted funds.
2. Refund-after-grant/apply handling (§4.4); invoice-cancel guard for
   APPLY entries.
3. Controller + `student-credit.adjust` permission + role re-check for
   wrong-account authorisation; bursary UI (balance, ledger, apply modal,
   wrong-account wizard); parent visibility.
4. Integration tests against real Postgres: RLS insert refusal,
   append-only UPDATE/DELETE/TRUNCATE as `app_user`, grant/repoint race,
   webhook-replay grant idempotency once §4.1 is hooked.
5. Partner API/webhooks (arrears incl. `creditBalanceKobo`,
   `overpayment.credited` / `credit.applied` / `credit.reversed` /
   `wrong_account.reallocated`) — Phase C.

## 7. Migration / rollback

Additive table + feature key (no seed turns it on). Deploy flag-off = no
behaviour change; `invoiceAllocatedTotal` is unchanged while no credit
entries exist. Rollback: disable the flag, revert code; table/rows
retained, balances readable; never delete the ledger. Backfill: none
automatic — existing unapplied exceptions become grantable manually per
school after opt-in.

## 8. Tests (Phase A)

`student-credit.service.spec.ts` (in-memory fake modelling row locks and
the ledger): grant + balance + audit, double-grant replay and
reference-reuse conflict, cumulative unapplied cap, partial apply and
apply-all, double-apply replay, **concurrent applies cannot overdraw**,
flag off (grant/apply refused, balance + reversal work), cross-tenant
invisibility, reverse-apply restoring balance/invoice, spent-grant
reversal refusal, wrong-account dual entry + replay, wrong-account from
unapplied funds, missing-authorisation refusal. Real-Postgres RLS/trigger
coverage is blocker 4 above.

## 9. Phasing

- **Phase A (this PR):** schema + migration, feature key, service + tests,
  allocation-total extension, unapplied-repoint guard. Flag off, no UI, no
  hook into payment paths.
- **Phase B:** §6 blockers 1–4, excess-path hooks, manual apply UI, parent
  visibility, pilot school.
- **Phase C:** auto-apply config, wrong-account wizard, partner
  API/webhooks.
