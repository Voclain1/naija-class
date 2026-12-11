ALTER TABLE "invoices" ADD COLUMN "archived_at" TIMESTAMP(3);

ALTER TABLE "invoices" ADD CONSTRAINT "invoice_archive_requires_cancelled"
  CHECK ("archived_at" IS NULL OR "status" = 'CANCELLED') NOT VALID;
ALTER TABLE "invoices" VALIDATE CONSTRAINT "invoice_archive_requires_cancelled";

-- Deleting an unused draft must never cascade into a payment link.
ALTER TABLE "payment_links"
  DROP CONSTRAINT "payment_links_invoice_id_fkey",
  ADD CONSTRAINT "payment_links_invoice_id_fkey"
  FOREIGN KEY ("invoice_id") REFERENCES "invoices" ("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payment_links" VALIDATE CONSTRAINT "payment_links_invoice_id_fkey";
