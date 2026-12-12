-- PR #605 phase 2 / §6: the reapplyUnappliedFunds primitive closes a
-- payment's reconciliation row as RESOLVED_BY_REALLOCATION when the held
-- funds move onto a replacement invoice. The review-status CHECK from
-- 20270121110000 (widened by 20270129120000 for RESOLVED_BY_REFUND) does not
-- know this value, so the server-set close would have been refused by the
-- database (found by the RP tests, not by reading). Widening only: every
-- existing value stays valid, no row changes. Same shape as
-- 20270129120000_exception_resolved_by_refund.
--
-- Rollback (guard-and-refuse, maintainer policy PR #605): only if
--   SELECT COUNT(*) FROM paystack_payment_exceptions
--     WHERE review_status = 'RESOLVED_BY_REALLOCATION'
--   is 0 may the old CHECK be re-created. If any such row exists, DO NOT
--   roll back and never rewrite it to ACKNOWLEDGED — it is the audit record
--   of the reallocation; forward-fix instead. Code rollback keeps this
--   migration in place (old code never writes RESOLVED_BY_REALLOCATION).
ALTER TABLE paystack_payment_exceptions DROP CONSTRAINT paystack_payment_exceptions_review_status_check;
ALTER TABLE paystack_payment_exceptions ADD CONSTRAINT paystack_payment_exceptions_review_status_check
  CHECK (review_status IN ('OPEN', 'ACKNOWLEDGED', 'PROVIDER_ESCALATED', 'EVIDENCE_RECORDED', 'RESOLVED_BY_REFUND', 'RESOLVED_BY_REALLOCATION'));
