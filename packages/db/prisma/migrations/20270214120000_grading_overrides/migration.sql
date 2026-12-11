-- Grading configuration overrides (Academic Flexibility 2.0, Stage 2).
--
-- A school has a default grading scheme. An override says "for this academic
-- session / class level / subject (any combination), use this saved revision
-- instead". The most specific matching override wins (subject > class level >
-- term > session), so every cell (term x class level x subject) resolves to
-- exactly one revision. Rows keep their history: an override is ended, never
-- edited or deleted, and a replacement is a new row with the next version.
--
-- A scope that is a term alone is the existing term pin (terms.grading_revision_id)
-- and is not repeated here.
CREATE TABLE "grading_overrides" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "academic_year_id" TEXT,
  "term_id" TEXT,
  "class_level_id" TEXT,
  "subject_id" TEXT,
  "revision_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "reason" TEXT,
  "operation_id" TEXT,
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ended_at" TIMESTAMP(3),
  "ended_by" TEXT,
  "ended_operation_id" TEXT,
  CONSTRAINT "grading_overrides_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "grading_overrides_scope_check" CHECK (
    ("academic_year_id" IS NULL OR "term_id" IS NULL)
    AND ("academic_year_id" IS NOT NULL OR "term_id" IS NOT NULL OR "class_level_id" IS NOT NULL OR "subject_id" IS NOT NULL)
    AND NOT ("term_id" IS NOT NULL AND "class_level_id" IS NULL AND "subject_id" IS NULL)
  ),
  CONSTRAINT "grading_overrides_ended_check" CHECK (("active" AND "ended_at" IS NULL) OR (NOT "active" AND "ended_at" IS NOT NULL)),
  CONSTRAINT "grading_overrides_revision_fkey" FOREIGN KEY ("revision_id") REFERENCES "grading_scheme_revisions"("id") ON DELETE RESTRICT,
  CONSTRAINT "grading_overrides_year_fkey" FOREIGN KEY ("academic_year_id") REFERENCES "academic_years"("id") ON DELETE RESTRICT,
  CONSTRAINT "grading_overrides_term_fkey" FOREIGN KEY ("term_id") REFERENCES "terms"("id") ON DELETE RESTRICT,
  CONSTRAINT "grading_overrides_class_level_fkey" FOREIGN KEY ("class_level_id") REFERENCES "class_levels"("id") ON DELETE RESTRICT,
  CONSTRAINT "grading_overrides_subject_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT
);
-- One active override per scope.
CREATE UNIQUE INDEX "grading_overrides_active_scope_key" ON "grading_overrides"
  ("school_id", COALESCE("academic_year_id", ''), COALESCE("term_id", ''), COALESCE("class_level_id", ''), COALESCE("subject_id", ''))
  WHERE "active";
CREATE INDEX "grading_overrides_school_active_idx" ON "grading_overrides" ("school_id", "active");
CREATE INDEX "grading_overrides_revision_idx" ON "grading_overrides" ("revision_id");

ALTER TABLE "grading_overrides" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "grading_overrides" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "grading_overrides"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

-- History is kept: the only change an existing row may undergo is being ended.
CREATE OR REPLACE FUNCTION grading_override_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."active" AND NOT NEW."active"
       AND NEW."academic_year_id" IS NOT DISTINCT FROM OLD."academic_year_id" AND NEW."term_id" IS NOT DISTINCT FROM OLD."term_id"
       AND NEW."class_level_id" IS NOT DISTINCT FROM OLD."class_level_id" AND NEW."subject_id" IS NOT DISTINCT FROM OLD."subject_id"
       AND NEW."revision_id" = OLD."revision_id" AND NEW."version" = OLD."version" AND NEW."created_by" = OLD."created_by" THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'grading override % is history; it can only be ended, then replaced by a new one', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM schools s WHERE s.id = OLD."school_id" AND s.deletion_started_at IS NOT NULL) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'grading override % is history and is never deleted', OLD."id" USING ERRCODE = '23514';
END $$;
CREATE TRIGGER "grading_override_guard" BEFORE UPDATE OR DELETE ON "grading_overrides"
  FOR EACH ROW EXECUTE FUNCTION grading_override_guard();

-- The revision a subject's total was computed under, stamped when the total is
-- written. NULL on totals written before this column existed (they resolve as
-- the term did).
ALTER TABLE "assessments" ADD COLUMN "grading_revision_id" TEXT;
