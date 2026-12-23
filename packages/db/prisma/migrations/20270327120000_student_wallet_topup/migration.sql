-- Student wallet top-up (docs/modules/student-credit.md, wallet PR2).
--
-- A parent may pay any amount into a student's wallet (the student-credit
-- ledger) without an invoice. That payment is a payments row with
-- purpose = 'WALLET' and no invoice; on verified Paystack success the full
-- amount is granted to the ledger (allocated_kobo = 0, GRANT reference
-- wallet-topup:{paymentId}). Every existing row is an invoice payment.
--
-- Additive: purpose defaults to INVOICE, invoice_id only loses NOT NULL,
-- and the CHECK keeps the two shapes apart so a wallet payment can never
-- masquerade as invoice money (or vice versa). RLS policy on payments is
-- unchanged (school_id keyed). Rollback: revert code, disable the
-- student-credit switch; wallet rows/ledger entries are retained.
ALTER TABLE "payments"
  ADD COLUMN "purpose" TEXT NOT NULL DEFAULT 'INVOICE';
ALTER TABLE "payments"
  ALTER COLUMN "invoice_id" DROP NOT NULL;
ALTER TABLE "payments"
  ADD CONSTRAINT "payments_purpose_check" CHECK (
    ("purpose" = 'INVOICE' AND "invoice_id" IS NOT NULL)
    OR ("purpose" = 'WALLET' AND "invoice_id" IS NULL AND "installment_id" IS NULL
        AND "public_checkout_link_id" IS NULL)
  );
