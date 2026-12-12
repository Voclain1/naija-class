-- Academic & Results Flexibility 2.0, review fixes (PR #597).
-- Additive and non-destructive.
--
-- 1. A snapshot no longer has a fixed recovery deadline: expires_at becomes
--    optional (NULL = keep indefinitely). Existing rows keep their value, which is
--    now informational only; the application neither purges nor refuses on it.
ALTER TABLE "academic_snapshots" ALTER COLUMN "expires_at" DROP NOT NULL;
