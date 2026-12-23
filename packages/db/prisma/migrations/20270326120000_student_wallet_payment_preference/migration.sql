-- Student wallet payment preference (docs/modules/student-credit.md).
-- Additive only: existing schools keep invoice-first behaviour, and the
-- wallet itself stays off by default in schools.feature_switches until an
-- owner/admin turns it on. Nothing here enables the wallet for any school.
ALTER TABLE "schools"
  ADD COLUMN "student_wallet_payment_preference" TEXT NOT NULL DEFAULT 'INVOICE_FIRST';
ALTER TABLE "schools"
  ADD CONSTRAINT "schools_student_wallet_payment_preference_check"
  CHECK ("student_wallet_payment_preference" IN ('INVOICE_FIRST', 'WALLET_FIRST', 'PARENT_CHOOSES'));
