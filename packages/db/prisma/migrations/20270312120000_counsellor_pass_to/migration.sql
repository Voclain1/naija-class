-- Sprint 3 defaults (Voclain, 2026-12-18): Guidance Counsellor pass-to.
-- A counsellor may pass a discipline/welfare case on only to the
-- Principal, Head Teacher, a deputy (Vice Principal / Assistant Head
-- Teacher) or the student's own class teacher, always with a recorded
-- reason. Additive nullable columns + CHECKs; the service verifies the
-- recipient actually holds the named duty (class teacher = form teacher
-- of the student's current arm) and writes the audit row in the same
-- transaction. No RLS change: discipline_actions is already tenant-scoped.

ALTER TABLE "discipline_actions"
  ADD COLUMN IF NOT EXISTS "passed_to_kind" TEXT,
  ADD COLUMN IF NOT EXISTS "passed_to_user_id" TEXT,
  ADD COLUMN IF NOT EXISTS "passed_by" TEXT,
  ADD COLUMN IF NOT EXISTS "passed_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "pass_reason" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discipline_actions_passed_to_kind_check') THEN
    ALTER TABLE "discipline_actions"
      ADD CONSTRAINT "discipline_actions_passed_to_kind_check"
      CHECK ("passed_to_kind" IS NULL OR "passed_to_kind" IN ('PRINCIPAL', 'HEAD_TEACHER', 'DEPUTY', 'CLASS_TEACHER'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discipline_actions_pass_complete_check') THEN
    ALTER TABLE "discipline_actions"
      ADD CONSTRAINT "discipline_actions_pass_complete_check"
      CHECK (
        ("passed_to_kind" IS NULL AND "passed_to_user_id" IS NULL AND "pass_reason" IS NULL)
        OR ("passed_to_kind" IS NOT NULL AND "passed_to_user_id" IS NOT NULL
            AND "passed_by" IS NOT NULL AND "passed_at" IS NOT NULL
            AND length(btrim("pass_reason")) > 0)
      );
  END IF;
END $$;
