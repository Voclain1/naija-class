# PR #605 phase 10 — Paystack archival ownership + sweeper fairness (2026-12-12)

Scope: only the two remaining release-blocking Paystack archival defects
from the Codex review at `33d09bfd`. Full-credit approval, approval/re-point
replay and archived restore-first were cleared by Codex and were not
reopened. No migration, migration-identity or release-tooling changes —
those remain Codex-owned. PR stays draft; no merge, deploy, production
marking or financial modification.

## Defect 1 — atomic archival ownership and completion

- The old claim was only a `lastAttemptAt` stamp: a second caller reading
  the row after the first caller stamped it matched its own claim predicate
  and acquired the same attempt.
- Ownership is now a lease token (`ARCHIVE_CLAIM:<uuid>` in `failureCode`,
  no migration; cleared on completion, restored to the failure code on
  failure) claimed by one conditional UPDATE: unarchived, archivable
  status, and unclaimed or claimed longer than the 2-minute lease
  (provider GET+POST are each capped at 15 s, so a live worker's lease
  cannot expire; termination recovery is bounded by the lease). No
  database transaction is held across provider calls.
- All paths share the lease: event-driven `archivePending`, the scheduled
  sweeper, manual retry (`PaymentLinksService.archive`, LIVE or
  ARCHIVE_PENDING) and the bypass verified-archived check (claim, GET,
  complete or release restoring pre-claim failure state).
- Completion and failure recording are conditional on holding the token
  AND `archivedAt IS NULL`, for both ARCHIVE_PENDING and PAID (PAID status
  and `paidAt` preserved). Transition + audit commit in one transaction:
  exactly one successful local archival transition and one successful
  archival audit per link. A stale worker cannot overwrite archival
  metadata, increment retry counters, or record failure after another
  worker completes. External provider exactly-once is not claimed: if a
  lease expires mid-POST, GET-verify normally prevents a second POST, but
  a duplicate provider archive POST remains possible in that window; it is
  idempotent provider-side and local state/audit stay exactly-once.
- The sweeper also passes the `lastAttemptAt` observed at due-selection;
  the claim requires it unchanged, so an overlapping run cannot re-attempt
  after another run's failure and bypass bounded backoff.
- Tests P2-C7-15…18, 21: B starts after A claimed (scheduled path + manual
  retry conflict, zero provider calls), expired-claim recovery with stale
  failure (PAID preserved), stale success, lost-response GET recovery,
  overlapping sweepers with provider down attempt once.

## Defect 2 — cross-run retry fairness

- Deterministic time-slotted rotation of the school list:
  `offset = (slot × GLOBAL_CAP) mod S`, slot = 15-minute cron slot, S =
  total schools. Due-before-limit SQL, global cap 100, per-school cap 10,
  bounded backoff, tenant isolation and per-school failure handling are
  unchanged.
- Bound: a continuously-due school is allocated within
  `ceil(S/GLOBAL_CAP)` consecutive slots (S=101 → 2), regardless of
  due-set churn or backlog depth. Stateless/clock-derived: restarts lose
  nothing; same-slot overlapping runs allocate identically and the lease
  prevents duplicate provider effect. Assumes a run starts each slot
  while the API is up — do not add `waitForCompletion` or a
  skip-if-running lock to this job without revisiting the bound.
- Tests P2-C7-19/20: 101 continuously due schools all served within the
  bound across fresh instances (restart), overlapping same-slot sweeps
  share a window with per-school cap intact and tail schools served in
  subsequent slots, large single-school backlog capped at 10/run.

## Evidence

- Before: new P2-C7-15/16/19/20 failed on the unfixed code (duplicate
  provider attempt, stale retry increment, tail-school starvation);
  P2-C7-21 failed on backoff bypass. P2-C7-17/18 already passed.
- After: sweeper spec 21/21, payment-links + marking-pass 16/16, invoice
  lifecycle phase 2 19/19 (isolated local PostgreSQL, fictional fixtures;
  CI PG18 at the pushed head is authoritative). API typecheck and ESLint
  on changed files pass.
- Handover: exact pushed head + CI to Codex for focused re-review of these
  two findings only. Remaining gates unchanged: Codex re-review, D-E05
  device/waiver, authorised production diagnostics, separate D-M06
  approval, final maintainer sign-off.
