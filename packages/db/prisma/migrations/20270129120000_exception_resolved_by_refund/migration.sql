-- Direct Bank Transfer (issue #577): a refund of a payment that held UNAPPLIED
-- funds closes that payment's reconciliation row. The review-status CHECK from
-- 20270121110000 only knew the four operator-set values, so the server-set
-- RESOLVED_BY_REFUND would have been refused by the database (found by the
-- reconciliation test, not by reading). Widening only: every existing value stays
-- valid, no row changes.
--
-- Rollback: UPDATE paystack_payment_exceptions SET review_status = 'ACKNOWLEDGED'
--   WHERE review_status = 'RESOLVED_BY_REFUND'; then re-create the old CHECK.
ALTER TABLE paystack_payment_exceptions DROP CONSTRAINT paystack_payment_exceptions_review_status_check;
ALTER TABLE paystack_payment_exceptions ADD CONSTRAINT paystack_payment_exceptions_review_status_check
  CHECK (review_status IN ('OPEN', 'ACKNOWLEDGED', 'PROVIDER_ESCALATED', 'EVIDENCE_RECORDED', 'RESOLVED_BY_REFUND'));
