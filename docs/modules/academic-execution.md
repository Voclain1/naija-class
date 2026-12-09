# Durable execution of academic changes

Status: engine built (Stage 4 foundation, designed before the Stage 2 and 3 handlers so they never need rewriting). Large-school qualification is separate and not yet done.

## Why

Stage 1 ran every confirmed change inside one request and one transaction (120 s limit). That is right for a change that is quick and wrong for a school with hundreds of thousands of scores. Splitting such a change into independent transactions would leave the school half-changed in between, which is worse than a timeout. So the engine separates **preparing** from **applying**.

## Model

```
PREVIEWED -> QUEUED -> [STAGING] -> READY -> (COMMITTING) -> COMPLETED
                 \________ retryable failure: back to QUEUED/READY with next_attempt_at ________/
                 FAILED  (fatal error, or attempts exhausted)      CANCELLED (before COMMITTING only)
```

- **Confirm now, run later.** Typed phrase, acknowledgement, reason and password re-entry are checked in the request, with the person present, and the preview is claimed single-use. Nothing secret is stored. The background worker needs no credentials; the operation records who confirmed and how.
- **STAGING (optional, per handler).** `stage()` computes work ahead of time in many short transactions, each without the school's lock, and may write only to `academic_change_staged_rows` (idempotent upserts by operation, bucket and key). Nothing a reader can see changes. The resume cursor and progress are rows, so a restart continues where it stopped.
- **COMMIT.** One transaction: wait for the school's exclusive lock (bounded by `lock_timeout`, default 15 s), re-verify the preview's fingerprint, apply (set-based and short), audit, delete staged rows and write COMPLETED. Because COMPLETED is written in that transaction, "committing" is never durable: a crash mid-commit rolls back to READY, and a crash after leaves COMPLETED. There is no partially applied change and no compensation to run. Locks are never held across staging or while waiting between attempts.
- **Stale means stop.** If the data the preview described has moved by commit time, the operation fails `PREVIEW_STALE` immediately (not retried): the person approved a specific impact.
- **Retries.** Infrastructure failures (lock timeout, deadlock, lost connection, an unexpected error) retry with exponential backoff (5 s, 10 s, …, capped at 5 min) up to `max_attempts` (3). Fatal errors (validation, blockers, restore conflicts, stale preview) end the operation at once. Both leave a value-free `failure` record (`code`, `retryable`, `attempt`, `at`) and, when terminal, an `academic-change.failed` audit row.
- **Leases.** A worker claims an operation with a 90 s lease, extended on each chunk. A worker that dies simply stops extending; any other worker (or the minute sweep) takes it over once the lease expires. Two workers racing for one operation: the database lets one claim, and the commit re-checks `status = READY AND lease_owner = me` under the lock.
- **Cancel.** Allowed in QUEUED, STAGING and READY; one atomic status flip that wins only if the commit has not begun. It clears staged rows; a running chunk notices at its next heartbeat. After COMMITTING the answer is `OPERATION_NOT_CANCELLABLE`: undo it with its snapshot restore (itself an operation on this engine).
- **One open operation per school** (`CHANGE_IN_PROGRESS`), so two long changes never interleave.
- **Recovery sweep.** `schools.academic_work_pending` marks schools with open work (no RLS, no academic data), so the minute sweep reads a few rows rather than every school. It resumes due operations, clears orphaned staged rows of finished ones and unsets the flag when idle.

## What stays synchronous

`mode: "SYNC"` (the default) is unchanged and shares `commitOperation` with the background path, so a change behaves identically either way.

## Adding a kind of change

Implement `ChangeHandler` (`parse`, `analyse`, `apply`, optionally `stage`) and register it. The service owns permissions, locking, tokens, confirmation, idempotency, staleness, audit, state and recovery; a handler cannot skip them.

## Not yet done

- No shipped handler implements `stage` yet; the engine is exercised by specs with a staging handler. The grading MIGRATE strategy still computes in memory inside its commit.
- Large-school qualification on PostgreSQL 18 (representative datasets, commit time and lock hold time) has not been run.
