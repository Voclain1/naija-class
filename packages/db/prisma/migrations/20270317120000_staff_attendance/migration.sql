-- Staff attendance (2026-12-19): employees clock in/out; owner, admin,
-- Principal, Head Teacher and deputies see the whole school; corrections
-- are owner/admin/Principal/Head Teacher (deputies read only). Separate
-- from student registers and from Smart Attendance gate presence
-- (#619/#621, whose migrations are 20270304-20270306 and unapplied in
-- production at authoring time — if those are renumbered past this one,
-- the integrator renumbers whichever lands second; the tables and
-- permissions do not depend on each other).
--
-- Additive only: two defaulted school settings, one new tenant table
-- under FORCE RLS, and idempotent permission grants. Keep permission
-- lists IN SYNC with packages/types/src/permissions.ts and
-- packages/db/src/seeds/system-roles.ts. No SECURITY DEFINER function:
-- every read/write is tenant-scoped.

ALTER TABLE "schools"
  ADD COLUMN "staff_attendance_start_minute" INTEGER NOT NULL DEFAULT 450,
  ADD COLUMN "staff_attendance_late_grace_minutes" INTEGER NOT NULL DEFAULT 15;

ALTER TABLE "schools"
  ADD CONSTRAINT "schools_staff_attendance_settings_check" CHECK (
    "staff_attendance_start_minute" BETWEEN 0 AND 1439
    AND "staff_attendance_late_grace_minutes" BETWEEN 0 AND 240
  );

CREATE TABLE "staff_attendance_records" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PRESENT',
  "clock_in_at" TIMESTAMP(3),
  "clock_out_at" TIMESTAMP(3),
  "expected_start_minute" INTEGER NOT NULL DEFAULT 450,
  "late_grace_minutes" INTEGER NOT NULL DEFAULT 15,
  "note" TEXT,
  "corrected_by" TEXT,
  "corrected_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "staff_attendance_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "staff_attendance_records_status_check" CHECK (
    "status" IN ('PRESENT', 'LATE', 'ABSENT', 'EXCUSED')
  ),
  CONSTRAINT "staff_attendance_records_times_check" CHECK (
    "clock_out_at" IS NULL OR "clock_in_at" IS NULL OR "clock_out_at" > "clock_in_at"
  ),
  CONSTRAINT "staff_attendance_records_note_check" CHECK (
    char_length(coalesce("note", '')) <= 500
  ),
  CONSTRAINT "staff_attendance_records_school_fkey" FOREIGN KEY ("school_id")
    REFERENCES "schools"("id") ON DELETE CASCADE,
  CONSTRAINT "staff_attendance_records_user_fkey" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX "staff_attendance_records_school_user_date_key"
  ON "staff_attendance_records" ("school_id", "user_id", "date");
CREATE INDEX "staff_attendance_records_school_date_idx"
  ON "staff_attendance_records" ("school_id", "date");
CREATE INDEX "staff_attendance_records_school_user_date_idx"
  ON "staff_attendance_records" ("school_id", "user_id", "date");

ALTER TABLE "staff_attendance_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "staff_attendance_records" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "staff_attendance_records"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "staff_attendance_records" TO app_user;

-- staff-attendance.clock: every system staff role may clock themselves
-- in/out and see their own record (owner holds the "*" wildcard).
UPDATE "roles"
SET "permissions" = "permissions" || '["staff-attendance.clock"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" <> 'owner'
  AND NOT ("permissions" @> '["staff-attendance.clock"]'::jsonb);

-- staff-attendance.read: whole-school visibility for admin, Principal,
-- Head Teacher and the deputies (Vice Principal / Assistant Head).
UPDATE "roles"
SET "permissions" = "permissions" || '["staff-attendance.read"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true
  AND "key" IN ('admin', 'principal', 'head_teacher', 'vice_principal', 'assistant_head_teacher')
  AND NOT ("permissions" @> '["staff-attendance.read"]'::jsonb);

-- staff-attendance.manage: corrections for admin, Principal and Head
-- Teacher only. Deputies deliberately read-only.
UPDATE "roles"
SET "permissions" = "permissions" || '["staff-attendance.manage"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true
  AND "key" IN ('admin', 'principal', 'head_teacher')
  AND NOT ("permissions" @> '["staff-attendance.manage"]'::jsonb);
