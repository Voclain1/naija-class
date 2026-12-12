# PR #605 phase 9 — three release-blocking findings (2026-12-12)

Scope: only the three verified financial-workflow defects from the Codex
release review, plus the approved mobile freshness correction (separate
journal). No migration identity or release-tooling changes — those remain
Codex-owned pending production ledger evidence. PR stays draft; no merge,
deploy, production marking or financial modification.

## Finding 1 — atomic full-credit replacement approval

- `PaymentsService.postVerifiedBankTransfer` gained `requireFullAllocation`:
  when an officer explicitly selected a replacement invoice, the ENTIRE
  verified credit must allocate, enforced under the invoice lock against the
  fresh balance. `confirmUnapplied` cannot bypass it; ordinary approvals
  (no explicit target) keep held-unapplied handling unchanged.
- Approve target validation now locks the target before validating, and a
  live source invoice cannot be bypassed by naming a different target
  (`BANK_TRANSFER_TARGET_MISMATCH`, after the dead-target precedence).
- Replay identity includes the requested target (read from the approval
  audit row); adding/dropping/changing it on replay is a 409. Replay outcome
  is the original approval snapshot, not wherever a later repoint moved the
  payment. Repoint replay refuses reversed or partially-applied payments.
- Tests P2-C6-13/14/15: deterministic holder-transaction concurrency (winning
  payment shrinks the replacement; losing approval fails atomically, claim
  PENDING, no payment/receipt/exception/approval audit, retry held exactly
  once), replay target identity + snapshot outcome, live-source mismatch,
  repoint replay guards.

## Finding 2 — archived regeneration restore-first

- `termInvoiceSlots` selects `archivedAt`; `blocksTermGeneration` blocks
  archived slots for arm preview/generation and billing-run preview/
  execution; the final re-key UPDATE requires `archived_at IS NULL`.
  Individual regeneration and historical fallback already blocked archived
  sources (`INVOICE_ARCHIVED_RESTORE_FIRST`).
- Tests: archived excluded from arm preview/generation and billing preview
  (execution blocked / preview hash invalidated by archiving after preview),
  individual regeneration refused until restore, archive-wins deterministic
  race (re-key matches nothing), regeneration-vs-archive consistent final
  state, restore → regenerate exactly once, original preserved as history.

## Finding 3 — Paystack archival sweeper

- Due selection precedes batch limits: retry-due buckets are computed from
  `archiveRetryDelayMs` in SQL; eligible unarchived PAID requests are in the
  durable retry set and archival preserves PAID status/`paidAt`.
- Per-school cap 10, global cap 100 allocated round-robin across schools so
  no school's due work is starved by another's backlog or by not-due rows.
- Exactly one successful archival audit per completed link (audit only when
  the conditional update matched a row).
- Tests P2-C7-11…14: PAID failure → backoff → recovery, batch-before-due
  regression, multi-batch drain + concurrent PAID sweepers, fair allocation
  across 11 schools.

## Coordination

Codex owns migration ordering/identities (incl. OUT_OF_ORDER_MIGRATION),
release classification/rollback compatibility, production diagnostics and
independent re-review of the new head. Unsafe manual rollback /
migration-ledger deletion instructions were removed from the release
documentation in favour of a controlled fix-forward procedure; the
conservative SCHEMA/breaking posture is retained.
