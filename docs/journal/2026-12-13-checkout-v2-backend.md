# Checkout 2.0 backend workstream (#613)

Base e7fa5701f2df8a41e852d370d90eb3df002885e1. Codex owns this isolated workstream at the maintainer's request. Reviewed open pull requests: dependency update only. Scope covers public checkout, compatibility link issuance, payment initiation and scoped verification, reminder producers, shared types and one additive migration. No frontend changes or dependency on parallel client work.

Existing flow: staff sharing opens a legacy Paystack Payment Request. Existing SchoolKit public links use a hashed capability and handle Direct Bank Transfer. Target: issue the same SchoolKit capability for staff and approved reminders without calling a provider; a parent selects an eligible method; Paystack initiation reserves the exact invoice/instalment and amount under the invoice lock and uses the existing payment posting engine.

Reservations bind a generated provider reference and parent-supplied idempotency key to the capability before calling the provider. Ambiguous initialization has no automatic repeat or fallback. Receipt/status access is capability scoped. Archived legacy links, verified late funds, refunds and historic records continue through existing routes.

Final integration review for PRs #614–#616 reserves guardian Paystack references before network I/O, adds request-scoped replay and preserves unknown outcomes for verification. Shared callback and receipt-state requirements are in the backend contract. The health assertion now identifies the initial officer update by child and actor, asserts both separate medication audits and retains the full privacy scan. A local permutation of valid rows reproduced the original selector failure before editing. No migration or frontend files changed in this review.
