-- PR #605: nullable archived_at (archive = archived_at on a CANCELLED row,
-- enforced by invoice_archive_requires_cancelled) and payment_links FK
-- CASCADE -> RESTRICT so deleting a draft can never cascade into a link.
-- Additive only; no row changes.
--
-- Rollback (guard-and-refuse, maintainer policy PR #605): only if
--   SELECT COUNT(*) FROM invoices WHERE archived_at IS NOT NULL
--   is 0 may archived_at be dropped and the CASCADE FK restored (restoring
--   CASCADE reintroduces defect C9 — re-migration plan required, never a
--   steady state). If any archived row exists, DO NOT roll back and never
--   clear archived_at to force it — archived rows are the audit record;
--   forward-fix instead. Code rollback keeps this migration in place.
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
