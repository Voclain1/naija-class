# PR #605 phase 11 — webhook lease preservation + manual archival recovery (2026-12-12)

Scope: only the two narrowly scoped archival defects from the Codex
Phase 10 re-review at `13fba2b5`. Cross-run scheduling fairness was
cleared (101-school reproduction, rotation 1–1,000 schools) and was not
changed; full-credit approval, approval/re-point replay and archived
restore-first were not reopened. No migration, migration-identity or
release-tooling changes — those remain Codex-owned. PR stays draft; no
merge, deploy, production marking or financial modification.

## Defect 1 — webhook lease preservation

- `handlePaymentRequestWebhook` transitioned the link to PAID and cleared
  `failureCode` unconditionally. When a verified payment's `paidAt`
  preceded the invalidation cutoff while an archival worker held the
  Phase 10 `ARCHIVE_CLAIM` lease mid-provider-call, the webhook erased
  the token: the holder's completion/failure became no-ops (lost
  transition + audit) and exclusivity was void — the webhook's own
  post-commit `archivePending` immediately re-claimed and could issue a
  duplicate provider POST.
- Fix: the PAID transition is one raw conditional UPDATE under the
  existing link row `FOR UPDATE` lock, preserving `failure_code`
  verbatim when it starts with `ARCHIVE_CLAIM:` (and never touching
  `last_attempt_at`, the ownership stamp); ordinary failure codes still
  clear to null. Valid payments allocate exactly as before; the holder
  completes via the PAID branch (PAID/`paidAt` preserved, one audit), a
  failing holder records guarded failure, and a dead holder is recovered
  after the 120 s lease. Preserving an expired token is safe: the claim
  predicate's lease-expiry arm still allows recovery.
- Tests P2-C7-22 (manual archival held in flight → valid webhook →
  PAID with original token + stamp preserved, second worker cannot
  claim, holder completes exactly once, allocation/receipt history
  intact) and P2-C7-23 (ordinary failure code still cleared, stamp
  unchanged). Before: P2-C7-22 failed — token erased and re-claimed by
  the webhook's `archivePending` under a different token.

## Defect 2 — manual archival lost-response recovery

- `PaymentLinksService.archive()` POSTed blind, unlike the
  scheduled/event-driven paths. After a lost POST response (provider
  archived, local row still ARCHIVE_PENDING), a manual retry re-POSTed
  against an already-archived request.
- Fix: GET-before-POST inside the existing lease/try, identical to
  `archivePending`. Provider-archived → complete locally with no second
  POST, same single `payment-link.archive` audit (staff user, IP,
  `reason: "manually-requested"`). GET failure fails closed into the
  same guarded `failArchiveAttempt` accounting (one increment, rethrow,
  no POST). Lease ownership, authorization and 15 s provider timeouts
  unchanged.
- Tests P2-C7-24 (lost response → manual retry verifies via GET, zero
  duplicate POST, one audit, retryCount unchanged) and P2-C7-25 (GET
  failure → no POST, one guarded increment, no audit). Before: both
  failed (duplicate POST; GET failure ignored and archive succeeded).

## Lease-writer completeness check

Every writer of `payment_links.failure_code`, `last_attempt_at`,
`status` and `archived_at` was inventoried (14 writers, 4 files; no
upsert/delete/nested writes; sweeper/manual/bypass/event paths funnel
through the claim/complete/release/fail helpers). The webhook was the
only reachable writer that could invalidate an active lease. No
reachable writer overwrites completed archival state (`archivedAt` is
set once, never cleared; completion predicates require it null).
Residual non-lease findings recorded for Codex, not changed in this
narrow phase: bypass release restores a pre-claim snapshot, which can
rewind backoff eligibility (lease integrity intact); create-flow
updates are `where: { id }`-only but unreachable for leased/archived
rows because the row is still CREATING (latent hardening candidate).

## Evidence

Before (unfixed code + new tests, isolated PostgreSQL 18.7, fictional
fixtures): P2-C7-22/24/25 FAIL, P2-C7-23 control PASS. After: P2-C7-22…25
PASS; sweeper + payment-links + payment-request-webhook + marking-pass
suites 44/44; API typecheck and ESLint on changed files pass. Exact-head
CI governs; head + evidence returned to Codex for focused clearance of
these two findings only.
