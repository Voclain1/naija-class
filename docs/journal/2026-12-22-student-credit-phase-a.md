# 2026-12-22 — Student credit Phase A (draft, flag off)

Scoped handoff for the student-credit workstream (parallel-development
protocol §4). Base: main `5704b270`. Branch: `feat/student-credit-phase-a`.
Draft PR only — no merge, no deploy, no school switched on.

## What landed in the draft

- `student-credit` feature key (off by default) + label.
- `StudentCreditEntry` Prisma model + migration
  `20270322120000_student_credit_entries`: append-only signed ledger, kind /
  direction / shape CHECKs, unique `[school_id, kind, reference]`, partial
  unique on `reverses_entry_id`, FORCE RLS `tenant_isolation`, immutability
  trigger (whole-school-deletion escape), no UPDATE privilege, TRUNCATE
  revoked from `app_user`.
- `StudentCreditService` (balance / grantFromUnapplied / applyToInvoice /
  reverseEntry / reallocateWrongAccount), wired into `PaymentsModule`, no
  controller/UI/payment-path hook. Flag checked inside the caller's tenant
  transaction via `isOnFromStored`; lock order school → student(s) →
  payment → invoice; idempotent references; audit rows in-transaction.
- `invoiceAllocatedTotal` counts APPLY/REVERSE_APPLY credit (unchanged
  while no entries exist); `UnappliedFundsService` subtracts net grants so
  grant-then-repoint cannot double-move funds.
- `docs/modules/student-credit.md` — spec, invariants, enablement blockers.
- Unit spec with a lock-modelling fake: idempotency, partial apply,
  concurrent-apply overdraw prevention, flag off, cross-tenant,
  wrong-account dual entry.

## Not done / blockers before any school is switched on

See `docs/modules/student-credit.md` §6: exception close-down on grant +
finance unapplied totals, refund-after-grant, invoice-cancel guard,
controller + `student-credit.adjust` permission + UI, real-Postgres
RLS/trigger integration tests, partner API/webhooks (Phase C).

## Evidence

Test/typecheck evidence is recorded in the PR body (exact commands and
results); CI on the draft is the qualification gate. Nothing here is
merged, deployed or production-verified.
