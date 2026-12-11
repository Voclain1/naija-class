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
