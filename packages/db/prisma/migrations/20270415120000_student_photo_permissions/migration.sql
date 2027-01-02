-- Pupil photo permissions (Voclain, 2027-01-02): front desk (secretary) and
-- form teachers (service-scoped) add directly; parents/students submit to
-- pending, school approves. Additive columns + idempotent role grants.
-- IN SYNC with packages/types/src/permissions.ts + seeds/system-roles.ts.
ALTER TABLE "students"
  ADD COLUMN "photo_pending_uploaded_at" TIMESTAMP(3),
  ADD COLUMN "photo_pending_source" TEXT,
  ADD COLUMN "photo_pending_submitted_by" TEXT;
ALTER TABLE "students" ADD CONSTRAINT "students_photo_pending_source_check"
  CHECK ("photo_pending_source" IS NULL OR "photo_pending_source" IN ('guardian','student'));

UPDATE "roles" SET "permissions" = "permissions" || '["student.photo.update"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true
  AND "key" IN ('admin','secretary','teacher')
  AND NOT ("permissions" @> '["student.photo.update"]'::jsonb);
UPDATE "roles" SET "permissions" = "permissions" || '["student.photo.approve"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true
  AND "key" IN ('admin','secretary')
  AND NOT ("permissions" @> '["student.photo.approve"]'::jsonb);
