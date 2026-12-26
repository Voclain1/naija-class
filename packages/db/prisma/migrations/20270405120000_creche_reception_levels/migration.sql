-- Creche + Reception default class levels (2026-12-26).
-- Audit finding: defaults began at KG 1; Creche/Reception/Nursery names were
-- only reachable by adding/renaming custom levels. New schools now seed
-- Creche (NURSERY, order 0) and Reception (NURSERY, order 1) before KG 1.
-- Existing schools: shift every level's order_index by +2 (relative order
-- preserved, custom levels included), then insert whichever of
-- creche/reception the school does not already have (matched on code or
-- normalised name, so a hand-made "Crèche" is never duplicated), each with
-- its default arm. Schools that do not run them deactivate in Settings.
-- One school at a time under its own GUC so FORCE RLS applies.

DO $$
DECLARE
  sch RECORD;
  lvl RECORD;
  new_id TEXT;
BEGIN
  FOR sch IN SELECT "id" FROM "schools" LOOP
    PERFORM set_config('app.current_school_id', sch."id", true);

    UPDATE "class_levels"
    SET "order_index" = "order_index" + 2, "updated_at" = CURRENT_TIMESTAMP
    WHERE "school_id" = sch."id";

    FOR lvl IN
      SELECT * FROM (VALUES
        ('creche', 'Crèche', 0, 'CrècheA', 'creche-a'),
        ('reception', 'Reception', 1, 'ReceptionA', 'reception-a')
      ) AS v(code, name, order_index, arm_name, arm_code)
    LOOP
      IF NOT EXISTS (
        SELECT 1 FROM "class_levels"
        WHERE "school_id" = sch."id"
          AND (lower("code") = lvl.code
               OR regexp_replace(lower("name"), '[^a-z]', '', 'g') = lvl.code)
      ) THEN
        new_id := gen_random_uuid()::text;
        INSERT INTO "class_levels"
          ("id", "school_id", "name", "code", "stage", "order_index",
           "is_active", "created_at", "updated_at")
        VALUES
          (new_id, sch."id", lvl.name, lvl.code, 'NURSERY', lvl.order_index,
           true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        INSERT INTO "class_arms"
          ("id", "school_id", "class_level_id", "name", "code",
           "is_active", "created_at", "updated_at")
        VALUES
          (gen_random_uuid()::text, sch."id", new_id, lvl.arm_name,
           lvl.arm_code, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        ON CONFLICT ("school_id", "class_level_id", "code") DO NOTHING;
      END IF;
    END LOOP;
  END LOOP;
END $$;
