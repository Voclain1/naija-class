-- Report card revision history (Academic Flexibility 2.0, Stage 2).
--
-- When a card that has moved through review or release is reopened, the version
-- it held is kept here, whole, before anything changes. The row is the record of
-- what the family or the school was shown at that time: totals, positions,
-- comments, the grading stamp and, per subject, the grade. It is never edited
-- and never deleted (the school's own deletion excepted), so a correction
-- creates the next version instead of replacing the last.
ALTER TABLE "report_cards" ADD COLUMN "revision_number" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "report_card_revisions" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "report_card_id" TEXT NOT NULL,
  "student_id" TEXT NOT NULL,
  "term_id" TEXT NOT NULL,
  "class_arm_id" TEXT NOT NULL,
  "revision_number" INTEGER NOT NULL,
  -- The status the card held when it was superseded.
  "status" "ReportCardStatus" NOT NULL,
  -- True when families could see this version (it had been released).
  "was_issued" BOOLEAN NOT NULL,
  "snapshot" JSONB NOT NULL,
  "reason" TEXT,
  "operation_id" TEXT,
  "archived_by" TEXT NOT NULL,
  "archived_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "report_card_revisions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "report_card_revisions_number_check" CHECK ("revision_number" >= 1)
);
CREATE UNIQUE INDEX "report_card_revisions_card_number_key" ON "report_card_revisions" ("report_card_id", "revision_number");
CREATE INDEX "report_card_revisions_school_term_arm_idx" ON "report_card_revisions" ("school_id", "term_id", "class_arm_id");
CREATE INDEX "report_card_revisions_school_student_idx" ON "report_card_revisions" ("school_id", "student_id", "term_id");

ALTER TABLE "report_card_revisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "report_card_revisions" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "report_card_revisions"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

CREATE OR REPLACE FUNCTION report_card_revision_immutable_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'report card revision % is a saved version; a correction creates the next version', OLD."id"
      USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM schools s WHERE s.id = OLD."school_id" AND s.deletion_started_at IS NOT NULL) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'report card revision % is a saved version and is never deleted', OLD."id"
    USING ERRCODE = '23514';
END $$;
CREATE TRIGGER "report_card_revision_immutable_guard"
  BEFORE UPDATE OR DELETE ON "report_card_revisions"
  FOR EACH ROW EXECUTE FUNCTION report_card_revision_immutable_guard();
