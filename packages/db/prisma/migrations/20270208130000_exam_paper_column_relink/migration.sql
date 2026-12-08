-- Academic & Results Flexibility 2.0 / Stage 1.
-- Narrow exemption in exam_paper_frozen_guard: an UPDATE of exam_papers that
-- changes ONLY component_id (and updated_at) is allowed on a FINAL paper, so a
-- grading-scheme change can re-point the paper to the matching column of the new
-- scheme. Every other change to a FINAL paper, and every change to its sections
-- and items, is still refused. Same function, same triggers, same grants.
CREATE OR REPLACE FUNCTION public.exam_paper_frozen_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_paper_id TEXT;
  v_status   "ExamPaperStatus";
BEGIN
  -- The whole school is being deleted (platform-admin delete, or the smoke
  -- prune): nothing is being edited, so there is nothing to freeze.
  IF TG_OP = 'DELETE' AND EXISTS (
    SELECT 1 FROM "schools"
    WHERE "id" = OLD."school_id" AND "deletion_started_at" IS NOT NULL
  ) THEN
    RETURN OLD;
  END IF;

  IF TG_TABLE_NAME = 'exam_papers' THEN
    -- Re-pointing the gradebook column a FINAL paper marks into is academic
    -- configuration, not paper content (the questions, marks and wording stay
    -- frozen). An academic change that moves a column to a new grading revision
    -- may change component_id and nothing else (Flexibility 2.0 / Stage 1).
    IF TG_OP = 'UPDATE'
       AND (to_jsonb(NEW) - 'component_id' - 'updated_at') = (to_jsonb(OLD) - 'component_id' - 'updated_at') THEN
      RETURN NEW;
    END IF;
    IF OLD."status" = 'FINAL' THEN
      RAISE EXCEPTION 'exam paper % is FINAL and cannot be changed', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_paper_id := COALESCE(NEW."paper_id", OLD."paper_id");
  SELECT "status" INTO v_status FROM "exam_papers" WHERE "id" = v_paper_id;
  -- A missing paper means its own cascade delete is running; nothing to guard.
  IF v_status = 'FINAL' THEN
    RAISE EXCEPTION 'exam paper % is FINAL and cannot be changed', v_paper_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$function$;
