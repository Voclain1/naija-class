# 2026-12-24 — Resend sync fix (draft)

Dry run counted 185 contacts (92 new) but Sync failed with a generic
"unexpected error" three times; no contacts were added.

- Root cause: segment setup in `syncCandidates` ran outside any try/catch,
  so a Resend refusal (plan/segment limit, rate limit, API error) escaped
  as an unhandled 500. Now wrapped: actionable message + `resendError`
  code + audit, never generic.
- Contact properties `source`/`school_name` are ensured via
  `/contact-properties` before syncing (Resend rejects unknown keys).
- 429s retried honouring `retry-after` (capped), concurrency 4 -> 2.
- Tests: segment-setup failure propagation, 429 retry, property creation.
