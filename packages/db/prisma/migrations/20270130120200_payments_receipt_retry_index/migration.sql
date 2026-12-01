-- Direct Bank Transfer v1.2, part 3 of 6: the receipt retry job's work list.
--
-- CREATE INDEX CONCURRENTLY: writers to `payments` are NOT blocked while it builds (a plain CREATE INDEX holds a
-- SHARE lock for the whole scan). It must be the ONLY statement in its file (it cannot run inside a transaction).
-- If the build is interrupted PostgreSQL leaves an INVALID index; IF NOT EXISTS would then skip it on a re-run,
-- so check `SELECT indisvalid FROM pg_index WHERE indexrelid = 'payments_receipt_retry_idx'::regclass`
-- and DROP INDEX the invalid one first (docs/runbooks/direct-bank-transfer.md).
--
-- Rollback: DROP INDEX payments_receipt_retry_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS payments_receipt_retry_idx ON payments (school_id, created_at) WHERE status = 'SUCCESS' AND receipt_number IS NULL AND COALESCE(allocated_kobo, amount) > 0;
