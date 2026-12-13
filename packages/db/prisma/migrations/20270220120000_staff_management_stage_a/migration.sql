-- Staff Management 2.0, Stage A (docs/modules/staff-management-v2.md §4).
--
-- Purely additive: every new column is nullable or defaulted, no existing
-- column changes meaning, no row is rewritten beyond the column defaults, and
-- the application of the previous release keeps working against this schema.
--
-- `users` already has FORCE ROW LEVEL SECURITY and its tenant policy; no new
-- table is created, so no policy is added and the runtime role's grants (the
-- default privileges on public) already cover the new columns. No SECURITY
-- DEFINER function is added or changed (the inventory stays at 23).
--
-- Ordering: sorts after 20270214120000_grading_overrides (academic workstream,
-- #598), the newest migration of any open workstream when this was written.

CREATE TYPE "EmploymentStatus" AS ENUM ('ACTIVE', 'ENDED');
CREATE TYPE "EmploymentType" AS ENUM ('FULL_TIME', 'PART_TIME', 'CONTRACT', 'VOLUNTEER');

ALTER TABLE "users"
  ADD COLUMN "middle_name"            TEXT,
  ADD COLUMN "department"             TEXT,
  ADD COLUMN "job_title"              TEXT,
  ADD COLUMN "employment_type"        "EmploymentType",
  ADD COLUMN "employment_start_date"  DATE,
  ADD COLUMN "employment_status"      "EmploymentStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "employment_end_date"    DATE,
  ADD COLUMN "employment_end_reason"  TEXT,
  ADD COLUMN "suspended_at"           TIMESTAMP(3),
  ADD COLUMN "suspension_reason"      TEXT,
  ADD COLUMN "archived_at"            TIMESTAMP(3),
  ADD COLUMN "access_version"         INTEGER NOT NULL DEFAULT 0;

-- An end date or reason only means something on an ended employment, and a
-- suspension reason only on a suspension.
ALTER TABLE "users"
  ADD CONSTRAINT "users_employment_end_requires_ended"
    CHECK (("employment_end_date" IS NULL AND "employment_end_reason" IS NULL) OR "employment_status" = 'ENDED'),
  ADD CONSTRAINT "users_suspension_reason_requires_suspended"
    CHECK ("suspension_reason" IS NULL OR "suspended_at" IS NOT NULL),
  ADD CONSTRAINT "users_access_version_nonnegative" CHECK ("access_version" >= 0);

CREATE INDEX "users_school_id_archived_at_idx" ON "users" ("school_id", "archived_at");
