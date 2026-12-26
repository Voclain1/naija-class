-- Setup-call confirmation email to the school (2026-12-26,
-- docs/modules/onboarding-call.md). Additive columns only: existing bookings
-- keep NULL status = never attempted, so the platform admin can send one
-- backfill confirmation per booking after deploy. No new table, so the
-- booking table's existing FORCE RLS policy covers these columns.
ALTER TABLE "onboarding_call_bookings"
  ADD COLUMN "confirmation_email_status" TEXT,
  ADD COLUMN "confirmation_email_sent_at" TIMESTAMP(3),
  ADD COLUMN "confirmation_email_provider_ref" TEXT,
  ADD COLUMN "confirmation_email_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "confirmation_email_last_error" TEXT;
