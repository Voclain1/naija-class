ALTER TABLE "invoices" ADD COLUMN "archived_at" TIMESTAMP(3);

ALTER TABLE "invoices" ADD CONSTRAINT "invoice_archive_requires_cancelled"
  CHECK ("archived_at" IS NULL OR "status" = 'CANCELLED') NOT VALID;
ALTER TABLE "invoices" VALIDATE CONSTRAINT "invoice_archive_requires_cancelled";
