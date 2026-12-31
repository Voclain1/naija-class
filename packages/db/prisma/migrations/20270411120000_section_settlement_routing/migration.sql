-- Section settlement routing (2026-12-31, docs/modules/section-settlement-routing.md).
--
-- One optional account per (school, section): Nursery & Primary money and
-- Secondary money can settle to different bank accounts / Paystack
-- subaccounts inside one tenant. A configured row is authoritative for its
-- section (fail closed, never fall back to the other account); no row means
-- the school-level fields on schools, unchanged. Additive only; the running
-- code is unaffected. FORCE RLS by school_id like every tenant table.

CREATE TYPE "SettlementSection" AS ENUM ('NURSERY_PRIMARY', 'SECONDARY');

CREATE TABLE "school_settlement_accounts" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "section" "SettlementSection" NOT NULL,
  "bank_name" TEXT,
  "bank_account_name" TEXT,
  "bank_account_number" TEXT,
  "bank_details_enabled" BOOLEAN NOT NULL DEFAULT false,
  "paystack_subaccount_code" TEXT,
  "paystack_split_code" TEXT,
  "paystack_payments_enabled" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "school_settlement_accounts_pkey" PRIMARY KEY ("id"),
  -- Paystack can only be on with a subaccount to route to.
  CONSTRAINT "school_settlement_accounts_paystack_check" CHECK (
    "paystack_payments_enabled" = false OR "paystack_subaccount_code" IS NOT NULL
  )
);
CREATE UNIQUE INDEX "school_settlement_accounts_school_id_section_key"
  ON "school_settlement_accounts"("school_id", "section");
CREATE INDEX "school_settlement_accounts_school_id_idx"
  ON "school_settlement_accounts"("school_id");
ALTER TABLE "school_settlement_accounts" ADD CONSTRAINT "school_settlement_accounts_school_id_fkey"
  FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "school_settlement_accounts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "school_settlement_accounts" FORCE ROW LEVEL SECURITY;
CREATE POLICY "school_settlement_accounts_tenant_isolation" ON "school_settlement_accounts"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "school_settlement_accounts" TO app_user;
