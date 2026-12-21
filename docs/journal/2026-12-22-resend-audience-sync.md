# Resend audience sync — 2026-12-22

Platform-admin Schools page gains a Resend audience card: dry-run counts
first, then Sync. Registered school owners + setup-call bookers, deduped by
email, into Resend segments "Registered schools" / "Setup call booked" with
`source` and `school_name` properties.

Excluded: internal-test, suspended/archived and test/demo/QA schools,
example/invalid/internal addresses, and schools with email notifications
off. Existing Resend unsubscribes are never overwritten (updates omit the
field). Responses, logs and audit rows carry counts only.

Uses the existing `RESEND_API_KEY`. Contacts/segments need a full-access
Resend key; a send-only key surfaces as a clear console message
(`RESEND_RESTRICTED_KEY`) rather than a partial sync. No migration.
