-- Student credit Phase B (docs/modules/student-credit.md). Additive only;
-- the `student-credit` platform switch stays off by default and nothing
-- here turns it on for any school.
--
-- 1. Per-school auto-apply config, OFF by default. Only acts while the
--    platform switch is on. Vocabulary: STUDENT_CREDIT_AUTO_APPLY_MODES in
--    packages/types/src/finance/student-credit.dto.ts.
ALTER TABLE "schools"
  ADD COLUMN "student_credit_auto_apply" TEXT NOT NULL DEFAULT 'OFF';
ALTER TABLE "schools"
  ADD CONSTRAINT "schools_student_credit_auto_apply_check"
  CHECK ("student_credit_auto_apply" IN ('OFF', 'ON_INVOICE_ISSUE', 'OLDEST_ARREARS_FIRST'));

-- 2. Granting unapplied funds as credit closes (or reduces) the payment's
--    reconciliation exception as RESOLVED_BY_CREDIT, so the queue and the
--    finance unapplied totals never double-count granted money. Widen the
--    review-status CHECK (20270121110000, widened 20270129120000 and
--    20270216130000).
ALTER TABLE "paystack_payment_exceptions"
  DROP CONSTRAINT "paystack_payment_exceptions_review_status_check";
ALTER TABLE "paystack_payment_exceptions"
  ADD CONSTRAINT "paystack_payment_exceptions_review_status_check"
  CHECK ("review_status" IN ('OPEN', 'ACKNOWLEDGED', 'PROVIDER_ESCALATED',
    'EVIDENCE_RECORDED', 'RESOLVED_BY_REFUND', 'RESOLVED_BY_REALLOCATION',
    'RESOLVED_BY_CREDIT'));

-- 3. student-credit.adjust: admin gains it (owner holds the "*" wildcard;
--    bursar deliberately does not — manual grant/adjust/refund-out/
--    wrong-account are owner/admin only, like payment.refund). Kept IN SYNC
--    with packages/types/src/permissions.ts (STUDENT_CREDIT_PERMISSIONS) and
--    packages/db/src/seeds/system-roles.ts (ADMIN_PERMISSIONS).
UPDATE "roles"
SET "permissions" = "permissions" || '["student-credit.adjust"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'admin'
  AND NOT ("permissions" @> '["student-credit.adjust"]'::jsonb);
