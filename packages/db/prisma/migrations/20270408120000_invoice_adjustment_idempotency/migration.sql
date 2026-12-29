ALTER TABLE "invoice_adjustments" ADD COLUMN "idempotency_key" TEXT;
CREATE UNIQUE INDEX "invoice_adjustments_school_id_idempotency_key_key" ON "invoice_adjustments"("school_id", "idempotency_key");
