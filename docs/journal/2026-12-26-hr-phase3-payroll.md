# HR Phase 3 — connected payroll

Draft PR work from main f870f15. Payroll connected to the HR employee
record: salary structures/components, pay profiles with masked bank/tax/
pension identifiers, configurable PAYE bands/pension/NHF (starting defaults
only, no statutory claim — school confirms with its accountant and state
IRS), attendance/unpaid-leave/late inputs with absence deduction off by
default, loans/advances, pro-rata joiner/leaver, maker-checker (bursar
maker, owner/admin checker; solo owner/admin self-approve with password +
confirm), immutable approved runs with supplementary corrections, own-only
payslip self-service, generic bank CSV export in kobo (`payroll.transfer`,
audited), remittance summary. Entitlement paid/pioneer unchanged; deputies
no pay access; health excluded. Money integer kobo, idempotency keys,
audit entries. Migration `20270403120000_hr_payroll` (RLS tenant isolation).
Docs: `docs/modules/hr-core.md` Phase 3 section, onboarding guide HR section
+ regenerated help index. `what-changed.ts` deliberately untouched until
live. Not merged/deployed; preview + Voclain approval required.
