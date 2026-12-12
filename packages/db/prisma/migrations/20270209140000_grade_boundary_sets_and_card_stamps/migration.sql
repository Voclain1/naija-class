-- Academic & Results Flexibility 2.0, review fixes (PR #597).
-- Grade boundaries become versioned like grading columns, and each report card is
-- stamped with the grading revision and boundary set it was built under.
--
-- ADDITIVE. Every school's existing boundaries become version 1 of its first
-- boundary set (same row ids), the school default points at it, and every
-- existing report card is stamped with the version-1 revision and set that were
-- the only ones that existed. Nothing is deleted or rewritten.
--
-- Rollback: roll the CODE back first; the old code ignores the new columns. The
-- only difference visible to old code is the unique index on boundaries, which is
-- strictly looser than the one it replaces for a school with a single set.
-- Do NOT roll back once a school has more than one boundary set: the old code
-- would read every set's rows together. Forward-fix instead (module doc, runbook).

CREATE TABLE "grade_boundary_sets" (
  "id"           TEXT NOT NULL,
  "school_id"    TEXT NOT NULL,
  "version"      INTEGER NOT NULL,
  "summary"      TEXT NOT NULL,
  "created_by"   TEXT,
  "reason"       TEXT,
  "operation_id" TEXT,
  "created_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "grade_boundary_sets_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "grade_boundary_sets_school_id_version_key" ON "grade_boundary_sets" ("school_id", "version");
CREATE INDEX "grade_boundary_sets_school_id_idx" ON "grade_boundary_sets" ("school_id");

ALTER TABLE "grade_boundaries"  ADD COLUMN IF NOT EXISTS "set_id" TEXT;
ALTER TABLE "grading_schemes"   ADD COLUMN IF NOT EXISTS "current_boundary_set_id" TEXT;
ALTER TABLE "terms"             ADD COLUMN IF NOT EXISTS "boundary_set_id" TEXT;
ALTER TABLE "report_cards"      ADD COLUMN IF NOT EXISTS "grading_revision_id" TEXT;
ALTER TABLE "report_cards"      ADD COLUMN IF NOT EXISTS "boundary_set_id" TEXT;

-- Backfill: one version-1 set per school that has a scheme or any boundary.
INSERT INTO "grade_boundary_sets" ("id", "school_id", "version", "summary")
SELECT gen_random_uuid()::text, x."school_id", 1,
       COALESCE((SELECT string_agg(b."letter" || ' ' || b."min_score"::text || '-' || b."max_score"::text, ', ' ORDER BY b."order_index")
                   FROM "grade_boundaries" b WHERE b."school_id" = x."school_id"), 'No bands')
FROM (SELECT "school_id" FROM "grading_schemes" UNION SELECT "school_id" FROM "grade_boundaries") x
WHERE NOT EXISTS (SELECT 1 FROM "grade_boundary_sets" s WHERE s."school_id" = x."school_id");

UPDATE "grade_boundaries" b SET "set_id" = s."id"
  FROM "grade_boundary_sets" s WHERE s."school_id" = b."school_id" AND s."version" = 1 AND b."set_id" IS NULL;
UPDATE "grading_schemes" g SET "current_boundary_set_id" = s."id"
  FROM "grade_boundary_sets" s WHERE s."school_id" = g."school_id" AND s."version" = 1 AND g."current_boundary_set_id" IS NULL;

ALTER TABLE "grade_boundaries" ALTER COLUMN "set_id" SET NOT NULL;
ALTER TABLE "grading_schemes"  ALTER COLUMN "current_boundary_set_id" SET NOT NULL;
ALTER TABLE "grade_boundaries"
  ADD CONSTRAINT "grade_boundaries_set_id_fkey" FOREIGN KEY ("set_id") REFERENCES "grade_boundary_sets" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

DROP INDEX IF EXISTS "grade_boundaries_school_id_letter_key";
CREATE UNIQUE INDEX "grade_boundaries_school_id_set_id_letter_key" ON "grade_boundaries" ("school_id", "set_id", "letter");
CREATE INDEX "grade_boundaries_school_id_set_id_idx" ON "grade_boundaries" ("school_id", "set_id");

-- Existing report cards were all built under version 1 of both.
UPDATE "report_cards" c
   SET "grading_revision_id" = (SELECT g."current_revision_id" FROM "grading_schemes" g WHERE g."school_id" = c."school_id"),
       "boundary_set_id"     = (SELECT g."current_boundary_set_id" FROM "grading_schemes" g WHERE g."school_id" = c."school_id")
 WHERE c."grading_revision_id" IS NULL;

-- A set's bands are what its letters MEAN: once a set exists its bands are never
-- edited in place. The application creates a new set instead; the database refuses
-- the in-place edit too, whoever connects. (Inserting bands into a brand-new set,
-- and deleting a set's bands together with their school, remain possible.)
CREATE OR REPLACE FUNCTION grade_boundary_immutable_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."letter" IS DISTINCT FROM OLD."letter" OR NEW."min_score" IS DISTINCT FROM OLD."min_score"
       OR NEW."max_score" IS DISTINCT FROM OLD."max_score" OR NEW."remark" IS DISTINCT FROM OLD."remark"
       OR NEW."order_index" IS DISTINCT FROM OLD."order_index" OR NEW."set_id" IS DISTINCT FROM OLD."set_id" THEN
      RAISE EXCEPTION 'grade boundary % belongs to a saved boundary set; create a new set instead of editing it', OLD."id"
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "grade_boundary_immutable_guard"
  BEFORE UPDATE ON "grade_boundaries"
  FOR EACH ROW EXECUTE FUNCTION grade_boundary_immutable_guard();

ALTER TABLE grade_boundary_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE grade_boundary_sets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON grade_boundary_sets
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
