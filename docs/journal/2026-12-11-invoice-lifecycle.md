# Invoice lifecycle investigation and implementation

## Evidence

- Investigation base was main at 6a3c2c6a34db9094a69c1c93861332a134881372. The most recent successful release workflow observed initially was 48181348592 at 7913f9c915f345d5490efdcd13eff1d44400b9e4. Both deployment jobs in that workflow were skipped. GitHub’s latest successful production deployment record points to f2c207b299b684cfb20a0da290fca659871a899d (deployment 8356246590). The live host digest was not queried.
- PR 565 (merge commit 1f1ba567999b69af81c49d706cd7f9facc92b339) moves a cancelled term invoice to negative sequence and creates a new ISSUED invoice at sequence zero inside the term advisory lock. The new fee, discounts and charge snapshot is independent, and the audit event records the predecessor. The report of a cancelled replacement is consistent with the old invoice still rendering or an old invoice URL, but the specific customer's screen and URL were not reproduced.
- The guardian web, native guardian and student portal consume the shared invoice query. It did not exclude DRAFT or CANCELLED. Family single PDFs excluded DRAFT alone. Bulk PDFs also filtered negative sequence, so single and bulk visibility could differ. Both downloads now share the family visibility policy with the list. Staff PDFs and payment receipts retain their own authorization.
- Paystack link creation and portal payment initialization refuse cancelled invoices. Cancellation marks the original payment link for provider archival; closure at Paystack is asynchronous. Late verified funds remain attached to the original invoice as unapplied funds where appropriate. Direct bank transfer revalidates current invoice status. Paid messaging dispatch and reminder campaign execution already revalidate outstanding balances and eligible statuses. No dates, amounts, settlement references, or accounting status are changed by archival.
- The guardian list exposes successful or reversed payments on withdrawn invoices separately from the invoices. The existing student-scoped receipt route is reused. Native invoice data refetches on mount and guardian web refreshes the list and available methods on page visibility changes.

## Policy and schema

- Apply additive migration 20270210100000_invoice_archive before the application starts. A nullable timestamp hides a cancelled invoice in the default staff register without changing its financial status. The database check prevents archival of other statuses. Existing invoices require no backfill. The migration validates the existing payment-link foreign key under RESTRICT and requires a short DDL lock. A prior application version ignores the column. Preserve the column and audit history during rollback.
- Preview and apply use the invoice cancellation permission. Apply requires a reason and explicit confirmation. Each row uses its own tenant-scoped transaction and lock. Restoration returns the record to the cancelled register. Archived records remain directly addressable to authorized staff.
- Permanent deletion applies only to DRAFT records with no issuance timestamp, issuer, issuance audit or recorded financial activity. Payment links, transfer checkouts and claims, plans, adjustments and plain-ID dependencies are checked before deletion. The payment-link foreign key changes from CASCADE to RESTRICT, so even a link invisible to the application tenant cannot be deleted as a side effect. School deletion already walks the foreign-key graph child first. Any unexpected database rejection must be treated as a failed operation, with reload before retrying a bulk operation. Cancelled invoices and their evidence are retained; they can be archived.
- Regeneration uses the existing term advisory lock and updates only the requested student's cancelled sequence-zero slot. Staff can follow the original and replacement through recorded issue audit metadata. The individual replacement uses current fees and enrollment, with no due date unless issued through the existing term workflow.

## Verification plan

Run PostgreSQL migration and API integration tests for replacement cycles, overlapping requests, family visibility, financial dependencies and PDF scope. Run portal and native typechecks and browser verification for fresh and cancelled sessions, selection previews and historical receipts. No production records are required to benefit from the read filter.

## Cancelled PDF follow-up

Staff can still download historic invoices. Cancelled PDFs put a red CANCELLED / VOID — DO NOT PAY notice on every page, including any totals-only continuation. The fee columns and original totals remain intact. The payable balance uses the same status-aware formatter as the staff detail, register and exports. Paid, refunded and draft invoices show no payable balance, and issued, partially paid and overdue invoices show only what remains.

The regression uses a fictional NGN 145,000 bill. It verifies the pending verification queue, guardian claim detail and reconciliation after the invoice disappears from ordinary family lists. The archive preview blocks cleanup while the claim remains open. The original migration is unchanged.

A guardian now also sees a separate count of transfers awaiting verification on cancelled invoices. The count does not include invoice or payer details. It clears after approval, when unapplied funds instead appear in payment history. Native and web use the same server response. The staff queue still lists the original pending claim and requires explicit confirmation before posting unapplied funds.

## Phase 2 — completing C5/C6/C7/C10 and T1–T7 (11 Dec 2026)

Codex handed the draft over at 79201902 with C1, C2, C4, C8, C9 confirmed, C3
partial, C5/C7 open, C6 partial by design, C10 presentation-only, T1/T3 open.
The phase-2 work (design spec in the implementation workspace) closes the
remaining findings with no new migration:

- **C5 — waiting charges on cancelled anchors.** `waitingCharges()` now
  refuses CANCELLED (`ANCHOR_CANCELLED`), DRAFT (`ANCHOR_DRAFT`) and REFUNDED
  (`ANCHOR_REFUNDED`) anchors; only ISSUED / PARTIALLY_PAID / OVERDUE / PAID
  anchors bill. The guard lives in `waitingCharges()` only — the Store path
  (`issueChargesInvoiceInTransaction`) is untouched. Preview returns
  `waiting[]` and bill returns `skipped[]` with the reason per student.
  Billing uses the same term advisory lock with `SUPPLEMENTARY_SEQUENCE_CONFLICT`
  on P2002, so concurrent bills create exactly one supplementary invoice.
  The bill arm resolves from the student's current ENROLLED enrolment
  (exactly one); with none it waits `NO_CURRENT_ENROLMENT`, with two or more
  it keeps the anchor snapshot. Charges released by a cancel ride on the
  regeneration, never twice.
- **C6 — money reaching dead invoices.** Submitting a fresh bank-transfer
  claim against a DRAFT / CANCELLED / REFUNDED invoice is refused (409
  `BANK_TRANSFER_INVOICE_CANCELLED`, no claim row, proof not stored); a
  resubmission on an already-open checkout is accepted and the DTO is flagged
  (`invoiceStatus: "CANCELLED"`, `invoiceWithdrawn: true`). Cancelling expires
  open checkouts that have no PENDING claim (audit
  `bank-transfer.checkout.expired-on-cancel`). Approving can take
  `applyToInvoiceId` to post straight onto the replacement; a demanded target
  that is not payable fails with `BANK_TRANSFER_TARGET_NOT_PAYABLE` rather
  than silently holding funds. Unapplied approvals now notify the parent
  (generic "payment recorded" wording — a dedicated "funds held" message is a
  follow-up). `POST /bank-transfer/claims/:id/repoint` re-points held funds
  onto a replacement through the shared primitive; partial re-points are
  refused (`BANK_TRANSFER_REPOINT_PARTIAL`) and replayed calls are idempotent.
- **C7 — stuck payment links.** A 15-minute sweeper
  (`PaymentLinkArchiveSweeperService`, registered via `scheduledJobsModules()`
  and off when `SCHEDULED_JOBS=off`) retries ARCHIVE_PENDING links, at most
  100 per run and 10 per school, with backoff 5/10/20/40/80 min … 6 h cap,
  never giving up (error logged at retryCount >= 20). Archival GET-verifies
  before POSTing, so a lost response never double-archives. Paystack
  `getPaymentRequest` / `archivePaymentRequest` gained the same 15 s timeout
  as the other calls. Staff see stuck links (`GET /invoices/payment-links/stuck`)
  and, after 24 h, can create a replacement link anyway through an audited
  manual bypass (`POST /invoices/:id/payment-link/replacement-bypass`, reason
  required, GET-verify first, old link keeps retrying). Expiry ends the block.
- **C10 — instalment plans on cancel.** Cancelling keeps the plan as history
  and moves open PENDING / COUNTERED requests to terminal WITHDRAWN
  (audit `installment-request.withdrawn` each, no decision email). Staff and
  guardian views split into actionable/history server-side. Regeneration
  creates no plan and no requests; the response carries
  `previousPlan.hadPlan` so staff are prompted to offer a fresh plan.
- **§6 primitive.** `UnappliedFundsService.reapplyUnappliedFunds()` is the
  single shared re-point path (bank-transfer re-point and Paystack late
  payments). The payment row moves under a conditional update; both invoices'
  totals are recomputed from the ledger; the exception resolves to
  `RESOLVED_BY_REALLOCATION` (full) or stays OPEN with the remainder
  (partial, Paystack only). Same student, same term, sequence 0, payable
  target; refunded / instalment-targeted / already-allocated payments are
  refused.
- **T1–T7.** Cancel now counts SUCCESS payment rows and `totalPaid` before
  cancelling (`INVOICE_HAS_PAYMENTS` on a stale-total fixture). T2 is folded
  into the C5 lock; T3 into the §6 primitive; T5 is a one-line school-scoped
  `findFirst` in `cancelInTransaction`. T4 (markBilled sole BILLED writer),
  T6 (mobile 5-min staleTime, server-gated) and T7 (cancelled invoice with
  `totalPaid > 0` is unreachable for regeneration/re-key) need no code; each
  is pinned by a test.
- **Doc drift fixed.** The schema comment claiming re-generation after cancel
  is not supported now describes the #565/#605 flow, and the
  shareable-payment-links doc no longer claims a "retryable worker" — the real
  design is event-driven archival plus the sweeper, backoff, manual retry and
  bypass.
- **Web.** Regenerate now returns the nested `RegenerateInvoiceResponseDto`;
  the staff invoice page navigates to `replacement.invoice.id` and adds
  `?planPrompt=1` when the cancelled invoice had a plan.

41 new regression tests: `invoice-lifecycle-phase2.spec.ts` (19: C5 9, C10 6,
T1 2, T4 1, T7 1), `bank-transfer-lifecycle-phase2.spec.ts` (17: C6 12,
primitive 5), `payment-link-archive-sweeper.service.spec.ts` (9: C7 1–9, incl.
the sweeper's cron registration under ScheduleModule), plus 4 updated tests in
`student-charge.service.spec.ts`. Local test execution was not possible in the
implementation environment (no pnpm, no Postgres, no Docker); qualification
rests on CI at the final head. Two decisions stay open for the maintainer:
D-3 (build re-point vs hold-as-unapplied — the spec's recommended default,
build the primitive, was implemented) and D-7 (pre-#565 backfill — the branch
takes "no backfill"; the matrix's backfill assumption is not waived).
