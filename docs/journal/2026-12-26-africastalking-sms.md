# 2026-12-26 — Africa's Talking SMS provider (scoped handoff)

Workstream: SchoolKit SMS provider preparation. Owner: Muse session
2026-12-26. Base: main `86ce5e5be2237365add91dabff567989ee3b8d36`.
Open PRs at preflight: #652 (Dependabot), #623 (draft, dashboard identity);
neither claims messaging paths. Shared files claimed in this PR:
`apps/api/src/app.module.ts` (one module import), `.env.example`,
`docs/modules/unified-messaging.md`. No schema, migration, shared types,
pricing or dispatch changes.

Context: Africa's Talking Nigeria transactional sender ID "SchoolKit"
application ATPR-0007494 submitted for review 2026-12-25 (Lagos), all four
telcos; production app username `schoolkit`; account not fully active yet.
Basic transactional pricing seen on AT's public page: MTN NGN 5.80,
Airtel NGN 6.00, Glo NGN 5.50, T2 NGN 5.64 per page; sender ID free to
raise. No API key has been generated or stored by this workstream.

Delivered in this PR: default-off `AfricaTalkingService` (send outcome
classification mirroring Termii, no retries, no PII in logs), delivery
report parser + secret-token verifier, unit tests, env example, module
wiring. Not delivered: paid-dispatch provider selection, AT pricing key /
verified rate, report inbox + wallet reconciliation, callback endpoint,
real SMS. Termii remains the only dispatch provider; paid sending stays
off by default; schools still pay.

Next slices, in order: (1) sender-ID approval + API key into VPS env;
(2) generalize pricing key/account binding/report inbox with migration
claim; (3) sandbox then fictional-tenant send + DLR rehearsal; (4) only
then a provider-selection cutover decision by the maintainer.
