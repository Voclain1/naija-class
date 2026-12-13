-- Grade-boundary overrides (Academic Flexibility 2.0): the same scopes as grading
-- overrides, for the letter grades. A school can grade nursery, primary, junior
-- secondary and senior secondary on different grading systems, and a subject can
-- have its own. Resolution matches grading: the most specific matching override
-- wins (subject 8 > class level 4 > term 2 > session 1 > school default 0), so
-- every cell (term x class level x subject) resolves to exactly one boundary set.
-- A term alone is the existing term pin (terms.boundary_set_id). History is kept:
-- an override is ended, never edited or deleted.
CREATE TABLE "grade_boundary_overrides" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "academic_year_id" TEXT,
  "term_id" TEXT,
  "class_level_id" TEXT,
  "subject_id" TEXT,
  "boundary_set_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "reason" TEXT,
  "operation_id" TEXT,
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ended_at" TIMESTAMP(3),
  "ended_by" TEXT,
  "ended_operation_id" TEXT,
  CONSTRAINT "grade_boundary_overrides_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "grade_boundary_overrides_scope_check" CHECK (
    ("academic_year_id" IS NULL OR "term_id" IS NULL)
    AND ("academic_year_id" IS NOT NULL OR "term_id" IS NOT NULL OR "class_level_id" IS NOT NULL OR "subject_id" IS NOT NULL)
    AND NOT ("term_id" IS NOT NULL AND "class_level_id" IS NULL AND "subject_id" IS NULL)
  ),
  CONSTRAINT "grade_boundary_overrides_ended_check" CHECK (("active" AND "ended_at" IS NULL) OR (NOT "active" AND "ended_at" IS NOT NULL)),
  CONSTRAINT "grade_boundary_overrides_set_fkey" FOREIGN KEY ("boundary_set_id") REFERENCES "grade_boundary_sets"("id") ON DELETE RESTRICT,
  CONSTRAINT "grade_boundary_overrides_year_fkey" FOREIGN KEY ("academic_year_id") REFERENCES "academic_years"("id") ON DELETE RESTRICT,
  CONSTRAINT "grade_boundary_overrides_term_fkey" FOREIGN KEY ("term_id") REFERENCES "terms"("id") ON DELETE RESTRICT,
  CONSTRAINT "grade_boundary_overrides_class_level_fkey" FOREIGN KEY ("class_level_id") REFERENCES "class_levels"("id") ON DELETE RESTRICT,
  CONSTRAINT "grade_boundary_overrides_subject_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "grade_boundary_overrides_active_scope_key" ON "grade_boundary_overrides"
  ("school_id", COALESCE("academic_year_id", ''), COALESCE("term_id", ''), COALESCE("class_level_id", ''), COALESCE("subject_id", ''))
  WHERE "active";
CREATE INDEX "grade_boundary_overrides_school_active_idx" ON "grade_boundary_overrides" ("school_id", "active");
CREATE INDEX "grade_boundary_overrides_set_idx" ON "grade_boundary_overrides" ("boundary_set_id");

ALTER TABLE "grade_boundary_overrides" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "grade_boundary_overrides" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "grade_boundary_overrides"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

CREATE OR REPLACE FUNCTION grade_boundary_override_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."active" AND NOT NEW."active"
       AND NEW."academic_year_id" IS NOT DISTINCT FROM OLD."academic_year_id" AND NEW."term_id" IS NOT DISTINCT FROM OLD."term_id"
       AND NEW."class_level_id" IS NOT DISTINCT FROM OLD."class_level_id" AND NEW."subject_id" IS NOT DISTINCT FROM OLD."subject_id"
       AND NEW."boundary_set_id" = OLD."boundary_set_id" AND NEW."version" = OLD."version" AND NEW."created_by" = OLD."created_by" THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'grade boundary override % is history; it can only be ended, then replaced by a new one', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM schools s WHERE s.id = OLD."school_id" AND s.deletion_started_at IS NOT NULL) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'grade boundary override % is history and is never deleted', OLD."id" USING ERRCODE = '23514';
END $$;
CREATE TRIGGER "grade_boundary_override_guard" BEFORE UPDATE OR DELETE ON "grade_boundary_overrides"
  FOR EACH ROW EXECUTE FUNCTION grade_boundary_override_guard();

-- The boundary set a subject's letter grade was computed under, stamped beside
-- grading_revision_id. NULL on grades written before this column existed.
ALTER TABLE "assessments" ADD COLUMN "boundary_set_id" TEXT;
