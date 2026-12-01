-- Direct Bank Transfer v1.2, part 2 of 6: receipt reliability bookkeeping on `payments` (the large table).
--
-- Three columns, nothing else: receipt_attempts INTEGER NOT NULL DEFAULT 0 (a constant default, so PostgreSQL 11+
-- adds it WITHOUT rewriting the table), and two nullable columns. Deliberately NO CHECK constraint on
-- receipt_last_error_class: a CHECK on a new column makes PostgreSQL scan the whole table under the exclusive
-- lock (measured: 1.2 s on 1.2 million payments). The value is a closed set written only by ReceiptRetry/
-- PaymentsService (STORAGE | DATA | OTHER); the API maps anything else to OTHER.
--
-- Lock: ACCESS EXCLUSIVE on payments for milliseconds (metadata only). `lock_timeout` makes it fail fast rather
-- than queue behind a long transaction and stall every payment write behind it; a failed run changes nothing.
--
-- Rollback: ALTER TABLE payments DROP COLUMN receipt_attempts, DROP COLUMN receipt_last_attempt_at,
--   DROP COLUMN receipt_last_error_class;
SET lock_timeout = '3s';

ALTER TABLE payments
  ADD COLUMN receipt_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN receipt_last_attempt_at TIMESTAMP(3),
  ADD COLUMN receipt_last_error_class TEXT;
