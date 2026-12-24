-- Maker-checker invoice adjustments. Original invoice items/totals are
-- preserved; an approved adjustment only moves invoices.total_due.
CREATE TYPE "InvoiceAdjustmentStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'REVERSED');

CREATE TABLE "invoice_adjustments" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "invoice_id" TEXT NOT NULL,
  "status" "InvoiceAdjustmentStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
  "delta_kobo" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "original_total_due_kobo" INTEGER NOT NULL,
  "resulting_total_due_kobo" INTEGER NOT NULL,
  "maker_id" TEXT NOT NULL,
  "checker_id" TEXT,
  "decision_note" TEXT,
  "decided_at" TIMESTAMP(3),
  "reversed_by_id" TEXT,
  "reversal_reason" TEXT,
  "reversed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "invoice_adjustments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "invoice_adjustments_delta_nonzero" CHECK ("delta_kobo" <> 0),
  CONSTRAINT "invoice_adjustments_resulting_nonnegative" CHECK ("resulting_total_due_kobo" >= 0)
);

CREATE INDEX "invoice_adjustments_school_id_invoice_id_created_at_idx" ON "invoice_adjustments" ("school_id", "invoice_id", "created_at");
CREATE INDEX "invoice_adjustments_school_id_status_idx" ON "invoice_adjustments" ("school_id", "status");
-- At most one undecided adjustment per invoice.
CREATE UNIQUE INDEX "invoice_adjustments_one_pending_per_invoice" ON "invoice_adjustments" ("invoice_id") WHERE "status" = 'PENDING_APPROVAL';

ALTER TABLE "invoice_adjustments" ADD CONSTRAINT "invoice_adjustments_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "invoice_adjustments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invoice_adjustments" FORCE ROW LEVEL SECURITY;
CREATE POLICY "invoice_adjustments_tenant_isolation" ON "invoice_adjustments"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
