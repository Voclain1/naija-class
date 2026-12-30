-- Payroll account number (2026-12-30) — staff bank accounts a school can
-- actually reach and save.
--
-- The CP4a table required a Paystack bank code + recipient code, and no web
-- screen ever called it, so payroll showed no account-number field at all.
-- Schools that pay salaries from their own bank app still need the bank
-- name, account number and account name on the staff member's payroll
-- profile. This migration:
--   * adds bank_name (typed, e.g. "GTBank") — the name a human recognises;
--   * makes bank_code and paystack_recipient_code nullable, so a manual
--     (unverified) account can be saved without a payment provider.
-- Existing rows keep their code/recipient and stay verified; a NULL
-- recipient means manual payment only — the transfer path refuses it.
-- No data is rewritten and RLS/grants are unchanged (same table).

ALTER TABLE "staff_bank_accounts" ADD COLUMN "bank_name" TEXT;
ALTER TABLE "staff_bank_accounts" ALTER COLUMN "bank_code" DROP NOT NULL;
ALTER TABLE "staff_bank_accounts" ALTER COLUMN "paystack_recipient_code" DROP NOT NULL;
