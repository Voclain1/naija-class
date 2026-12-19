# Usability: staff/delegated queues + finance print gating (2026-12-19)

Draft only — no merge/deploy without Voclain's approval. Staff web only
(`apps/web` + docs). No API, mobile, portal, migration or permission change.
Base: main `899eebc4`. From the 18–19 Dec audit limits (finance print
buttons not separately gated; delegated-staff usability).

## Changes
- Finance print = export on paper: Print on debtors/invoices now shares
  the export menu's `export.table` gate beside it, so a finance-visibility
  READ_ONLY viewer (no `reports_export`) gets neither. Expenses export +
  print were both ungated; both now use the same gate.
- Expenses 403-controls hidden: New expense (`expense.create`), Manage
  categories (`expense-category.*`), edit/upload-receipt
  (`expense.update`), delete (`expense.delete`) only render for holders;
  a read-only viewer sees the ledger. View receipt stays `expense.read`.
- Delegated role-queue strip no longer offers the page already on screen
  (counsellor on /behaviour, secretary on /admissions, HOD/Exam on
  /reports): `roleQueueFor(..., currentPath)`, component passes pathname.
- Finance visibility settings: find-a-person search (name/role) for big
  staff lists with an honest no-match state; owner/admin rows show no
  editor (a grant cannot change what they see — bursar rows keep theirs,
  the refunds-grant path); CUSTOM with nothing ticked cannot save and
  says why; READ_ONLY / reports-export copy now says print is included.

## Limits (honest)
- Print gating is UI consistency, not security: browser print of rows
  already on screen cannot be prevented client-side, and a viewer whose
  other duty carries `export.table` (teacher/HOD/exam/counsellor/
  secretary) still sees export/print. Server gates are unchanged.
- Single-invoice PDF (invoice detail, `invoice.read`) unchanged: that is
  reading one invoice/receipt, part of READ_ONLY; bulk zip stays
  `reports_export`-gated server-side.
- Finance dashboard export comment still describes the old ungated
  pattern; left untouched to avoid overlapping open draft PR #623.

## Tests
- `role-queue.spec.ts`: self-page card filtered per duty home.
- Full CI on the draft head is the gate; local staging is a partial
  snapshot, not a full checkout.
