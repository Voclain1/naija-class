# 2026-12-12 — Invoice lifecycle Phase 6 acceptance (B5 + D-E01)

Branch `phase6-acceptance` from `64b6da6`, local only; PR #605 stays draft.
B5: historical regeneration fallback with eligibility assessment, impact
preview (`GET /invoices/:id/regenerate/preview`), reason/confirm/basis gate
and audit context; ineligible cases refused (active/no-enrolment,
left-before-billing, archived, missing snapshot arm). D-E01: truthful
sequence, `HISTORY` kind + `isHistorical`, batched lineage in staff list.
New `invoice-acceptance-phase6.spec.ts` (43 tests). Evidence: PG18.7
isolated, acceptance+lifecycle 62/62; typechecks api/web/portal/mobile/types
pass; mobile runtime not run (typecheck only). Decision register and
per-row evidence live with the coordinator's Phase 6 reports.
