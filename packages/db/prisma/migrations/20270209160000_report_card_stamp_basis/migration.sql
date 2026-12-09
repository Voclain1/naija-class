-- Report cards that existed before configuration was versioned were stamped by
-- the previous migration with the configuration the school had AT THAT MOMENT.
-- That is the only configuration on record, not proof of what the card was built
-- under (grade bands and labels could be edited in place before). Say so, so no
-- reader treats a backfilled stamp as verified history.
ALTER TABLE "report_cards" ADD COLUMN "config_stamp_basis" TEXT;
UPDATE "report_cards" SET "config_stamp_basis" = 'BACKFILLED_AT_MIGRATION' WHERE "grading_revision_id" IS NOT NULL;
ALTER TABLE "report_cards" ADD CONSTRAINT "report_cards_config_stamp_basis_check"
  CHECK ("config_stamp_basis" IS NULL OR "config_stamp_basis" IN ('BUILT', 'BACKFILLED_AT_MIGRATION'));
