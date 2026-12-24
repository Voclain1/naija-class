-- Collection alternative + virtual-account plug-in rail
-- (docs/modules/collection-alternative.md). Additive; VA assignments are
-- DISABLED by default and nothing creates one until an issuer is verified
-- in writing. Rollback: revert code; tables/rows retained for audit.
CREATE TABLE "collection_inbound_credits" (
  "id" TEXT NOT NULL, "school_id" TEXT NOT NULL, "student_id" TEXT,
  "payment_id" TEXT, "status" TEXT NOT NULL, "amount_kobo" INTEGER NOT NULL,
  "narration" TEXT NOT NULL, "parsed_reference" TEXT, "payer_name" TEXT NOT NULL,
  "bank_reference" TEXT NOT NULL, "credited_at" TIMESTAMP(3) NOT NULL,
  "resolved_by" TEXT, "resolved_at" TIMESTAMP(3), "resolution_note" TEXT,
  "created_by" TEXT, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "collection_inbound_credits_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "collection_inbound_credits_status_check" CHECK ("status" IN ('MATCHED','UNMATCHED','DUPLICATE','REJECTED')),
  CONSTRAINT "collection_inbound_credits_amount_check" CHECK ("amount_kobo" > 0),
  CONSTRAINT "collection_inbound_credits_school_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "collection_inbound_credits_school_bank_reference_key" ON "collection_inbound_credits" ("school_id","bank_reference");
CREATE UNIQUE INDEX "collection_inbound_credits_payment_id_key" ON "collection_inbound_credits" ("payment_id") WHERE "payment_id" IS NOT NULL;
CREATE INDEX "collection_inbound_credits_school_status_idx" ON "collection_inbound_credits" ("school_id","status","created_at");
CREATE INDEX "collection_inbound_credits_school_student_idx" ON "collection_inbound_credits" ("school_id","student_id");
ALTER TABLE "collection_inbound_credits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "collection_inbound_credits" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "collection_inbound_credits"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

CREATE TABLE "virtual_account_assignments" (
  "id" TEXT NOT NULL, "school_id" TEXT NOT NULL, "student_id" TEXT NOT NULL,
  "provider" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'DISABLED',
  "account_number" TEXT, "display_name" TEXT, "bank_name" TEXT, "provider_ref" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "virtual_account_assignments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "virtual_account_assignments_status_check" CHECK ("status" IN ('DISABLED','PENDING','ACTIVE','DEACTIVATED')),
  CONSTRAINT "virtual_account_assignments_school_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "virtual_account_assignments_school_student_provider_key" ON "virtual_account_assignments" ("school_id","student_id","provider");
CREATE INDEX "virtual_account_assignments_school_status_idx" ON "virtual_account_assignments" ("school_id","status");
ALTER TABLE "virtual_account_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "virtual_account_assignments" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "virtual_account_assignments"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
