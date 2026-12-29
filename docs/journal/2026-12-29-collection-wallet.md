# 2026-12-29
## Today's outcome
Collection fixes + wallet QA in one sprint.
## Decisions
- Direct discount requires a UUID idempotency key; replay returns original, different shape 409.
- Finance Transactions money totals/CSV share Africa/Lagos window (max 1 year), DB aggregates; pending/unmatched queue counts all-time.
- Collection inbound never grants while student wallet off/platform-killed: queues UNMATCHED, resolve refused.
- Doc corrected: no collection auto-apply, no receipt/email on match yet.
## Stuck on
- CLAUDE.md is empty on main; hard rules unverifiable from repo.
- Real-device wallet journey still pending; no school opted in.
## Tomorrow's first task
Preview + Voclain merge decision; then Demo wallet journey.
