-- Direct Bank Transfer v1.2 (issue #581), part 1 of 6: the claims table only.
--
-- Parts (each its own file so each is its own short lock, and so the index builds can be CONCURRENTLY, which
-- Prisma only allows as a file holding a single statement):
--   1  20270130120000_bank_transfer_v12                      this file  — claims columns + CHECK + review index
--   2  20270130120100_payments_receipt_attempts              payments columns (metadata-only)
--   3  20270130120200_payments_receipt_retry_index           CREATE INDEX CONCURRENTLY
--   4-6 20270130120300 … 20270130120500 students_*_search_index   CREATE INDEX CONCURRENTLY
--
-- What this file does:
--   * records HOW a credit was identified on each approved claim: identifier_kind / identifier_source,
--     statement_verified, duplicate_review. A bank transaction id becomes OPTIONAL: `bank_txn_norm` (the value
--     the existing partial unique index protects) is filled ONLY for a specific bank reference.
--   * REPLACES the "approved claim is complete" CHECK with one that
--       - no longer demands a bank_txn_norm when the credit has no specific identifier, and
--       - STILL ACCEPTS what release v1.1 writes (identifier_kind NULL with a bank_txn_norm), so rolling the
--         application back to v1.1 after this migration cannot make an approval fail.
--
-- NO DATA IS CHANGED. There is no backfill: rows approved by v1.1 (kind NULL, norm set) are valid under the new
-- CHECK and are read as "specific identifier, typed from the statement" by the application.
--
-- Locks: ACCESS EXCLUSIVE on bank_transfer_claims for the length of this transaction. Measured on 30,000 claims
-- (far above any real pilot): ~85 ms. `lock_timeout` (3 s) makes it fail fast instead of queueing behind a long
-- transaction (a failed run leaves nothing applied; re-run it).
--
-- Rollback (manual): DROP INDEX bank_transfer_claims_credit_review_idx; restore the v1.1 CHECK from
--   20270127120000_direct_bank_transfer (valid only while every APPROVED claim has bank_txn_norm); then
--   ALTER TABLE bank_transfer_claims DROP COLUMN identifier_kind, DROP COLUMN identifier_source,
--     DROP COLUMN statement_verified, DROP COLUMN duplicate_review;

SET lock_timeout = '3s';

ALTER TABLE bank_transfer_claims
  ADD COLUMN identifier_kind TEXT CHECK (identifier_kind IN ('BANK_REFERENCE', 'WEAK_REFERENCE', 'NONE')),
  ADD COLUMN identifier_source TEXT CHECK (identifier_source IN ('STATEMENT', 'PARENT_REFERENCE')),
  ADD COLUMN statement_verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN duplicate_review JSONB;

ALTER TABLE bank_transfer_claims DROP CONSTRAINT bank_transfer_claims_approved_complete;
ALTER TABLE bank_transfer_claims ADD CONSTRAINT bank_transfer_claims_approved_complete CHECK (
  (status = 'APPROVED' AND payment_id IS NOT NULL AND verified_kobo IS NOT NULL AND applied_kobo IS NOT NULL
     AND bank_credited_at IS NOT NULL AND decided_at IS NOT NULL
     AND (
          (identifier_kind IS NULL AND bank_txn_norm IS NOT NULL)                              -- written by v1.1
       OR (identifier_kind = 'BANK_REFERENCE' AND bank_txn_norm IS NOT NULL)                   -- a specific identifier is unique
       OR (identifier_kind IS NOT NULL AND identifier_kind IN ('WEAK_REFERENCE', 'NONE') AND bank_txn_norm IS NULL)  -- never a unique key (the IS NOT NULL guard matters: a NULL kind would make this branch NULL, and a CHECK passes on NULL)
     ))
  OR (status <> 'APPROVED' AND payment_id IS NULL AND bank_txn_norm IS NULL)
);

-- candidates for the evidence-based duplicate review: same school, same amount, near in time
CREATE INDEX bank_transfer_claims_credit_review_idx
  ON bank_transfer_claims (school_id, verified_kobo, bank_credited_at) WHERE status = 'APPROVED';
