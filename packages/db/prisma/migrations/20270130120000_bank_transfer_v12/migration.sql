-- Direct Bank Transfer v1.2 (issue #581). ADDITIVE; no payment, invoice or claim STATUS changes.
--
-- 1. Approval evidence. A bank transaction id becomes OPTIONAL. The claim records HOW the credit was
--    identified (identifier_kind / identifier_source), whether the officer confirmed the statement
--    (statement_verified) and what the duplicate review showed (duplicate_review). `bank_txn_norm`
--    is now filled ONLY for a specific identifier (kind BANK_REFERENCE): that is the value the
--    existing partial unique index protects, so a generic or absent id can no longer collide.
-- 2. Receipt reliability. Attempt bookkeeping on payments so a durable job can retry receipts that
--    failed (storage outage) or were lost (process stopped between commit and issue), and so every
--    surface can show a status.
-- 3. Student finance search: prefix indexes (lower(name) text_pattern_ops, admission number).
--
-- Production pilot data: the UPDATE below touches only claims that are ALREADY APPROVED, deriving
-- the evidence columns from values they already hold (kind BANK_REFERENCE, source STATEMENT,
-- verified true). It changes no amount, status, payment or index entry.
--
-- Rollback (manual):
--   DROP INDEX payments_receipt_retry_idx, students_school_lower_first_name_idx,
--     students_school_lower_last_name_idx, students_school_admission_number_prefix_idx;
--   ALTER TABLE payments DROP COLUMN receipt_attempts, DROP COLUMN receipt_last_attempt_at,
--     DROP COLUMN receipt_last_error_class;
--   ALTER TABLE bank_transfer_claims DROP COLUMN identifier_kind, DROP COLUMN identifier_source,
--     DROP COLUMN statement_verified, DROP COLUMN duplicate_review;
--   (the relaxed CHECK can be restored only while every APPROVED claim has bank_txn_norm.)

ALTER TABLE bank_transfer_claims
  ADD COLUMN identifier_kind TEXT CHECK (identifier_kind IN ('BANK_REFERENCE', 'WEAK_REFERENCE', 'NONE')),
  ADD COLUMN identifier_source TEXT CHECK (identifier_source IN ('STATEMENT', 'PARENT_REFERENCE')),
  ADD COLUMN statement_verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN duplicate_review JSONB;

UPDATE bank_transfer_claims
   SET identifier_kind = 'BANK_REFERENCE', identifier_source = 'STATEMENT', statement_verified = true
 WHERE status = 'APPROVED' AND bank_txn_norm IS NOT NULL AND identifier_kind IS NULL;

ALTER TABLE bank_transfer_claims DROP CONSTRAINT bank_transfer_claims_approved_complete;
ALTER TABLE bank_transfer_claims ADD CONSTRAINT bank_transfer_claims_approved_complete CHECK (
  (status = 'APPROVED' AND payment_id IS NOT NULL AND verified_kobo IS NOT NULL AND applied_kobo IS NOT NULL
     AND bank_credited_at IS NOT NULL AND decided_at IS NOT NULL AND identifier_kind IS NOT NULL
     -- a unique-index value exists exactly when the identifier is a specific bank reference
     AND ((identifier_kind = 'BANK_REFERENCE') = (bank_txn_norm IS NOT NULL)))
  OR (status <> 'APPROVED' AND payment_id IS NULL AND bank_txn_norm IS NULL)
);

-- candidates for the evidence-based duplicate review: same school, same amount, near in time
CREATE INDEX bank_transfer_claims_credit_review_idx
  ON bank_transfer_claims (school_id, verified_kobo, bank_credited_at) WHERE status = 'APPROVED';

ALTER TABLE payments
  ADD COLUMN receipt_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN receipt_last_attempt_at TIMESTAMP(3),
  ADD COLUMN receipt_last_error_class TEXT CHECK (receipt_last_error_class IN ('STORAGE', 'DATA', 'OTHER'));

-- the retry job's work list: confirmed, applied, no receipt yet
CREATE INDEX payments_receipt_retry_idx ON payments (school_id, created_at)
  WHERE status = 'SUCCESS' AND receipt_number IS NULL AND COALESCE(allocated_kobo, amount) > 0;

CREATE INDEX students_school_lower_first_name_idx ON students (school_id, lower(first_name) text_pattern_ops);
CREATE INDEX students_school_lower_last_name_idx ON students (school_id, lower(last_name) text_pattern_ops);
CREATE INDEX students_school_admission_number_prefix_idx ON students (school_id, lower(admission_number) text_pattern_ops);
