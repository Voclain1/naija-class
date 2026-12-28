-- Default-arm backfill (2026-12-28). Arms are optional extras; every level
-- is seeded with one default arm ("Basic 1" -> "Basic 1A", code
-- "<level>-a") so naming the level is enough to place students. Schools
-- whose levels predate the seed, or whose default arm was deleted, can
-- hold levels with no arm at all — import/single/bulk then had nowhere to
-- put students. Give every armless level its default arm. Levels that
-- already have any arm (default or extra) are untouched, so a school that
-- deliberately replaced its default keeps its own arms.
-- One school at a time under its own GUC so FORCE RLS applies.

DO $$
DECLARE
  sch RECORD;
BEGIN
  FOR sch IN SELECT "id" FROM "schools" LOOP
    PERFORM set_config('app.current_school_id', sch."id", true);

    INSERT INTO "class_arms"
      ("id", "school_id", "class_level_id", "name", "code",
       "is_active", "created_at", "updated_at")
    SELECT
      gen_random_uuid()::text,
      lvl."school_id",
      lvl."id",
      left(lvl."name", 39) || 'A',
      lvl."code" || '-a',
      true,
      CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP
    FROM "class_levels" lvl
    WHERE lvl."school_id" = sch."id"
      AND NOT EXISTS (
        SELECT 1 FROM "class_arms" arm
        WHERE arm."class_level_id" = lvl."id"
      )
    ON CONFLICT ("school_id", "class_level_id", "code") DO NOTHING;
  END LOOP;
END $$;
