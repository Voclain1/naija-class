-- A saved boundary set's bands are never deleted either: deleting one would change
-- what a letter on an old result means just as surely as editing it. The one
-- exception is the platform admin deleting a whole school, which sets
-- schools.deletion_started_at first (the same step-aside exam_paper_frozen_guard uses).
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
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM schools s WHERE s.id = OLD."school_id" AND s.deletion_started_at IS NOT NULL) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'grade boundary % belongs to a saved boundary set; saved sets are never deleted', OLD."id"
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS "grade_boundary_immutable_guard" ON "grade_boundaries";
CREATE TRIGGER "grade_boundary_immutable_guard"
  BEFORE UPDATE OR DELETE ON "grade_boundaries"
  FOR EACH ROW EXECUTE FUNCTION grade_boundary_immutable_guard();
