-- Smart Attendance presence role grants (2026-12-19 decision).
-- Admin: presence.read + presence.review + presence.export (matches the
-- API owner/admin branch and unhides permission-driven web/mobile nav).
-- Principal / Head Teacher: presence.read + presence.review (see staff
-- and student gate presence whole-school and correct/review it; bulk
-- export stays owner/admin, mirroring reports.teacher-activity/export).
-- Vice Principal / Assistant Head Teacher: presence.read only.
-- Owner holds the "*" wildcard. Gate arrival is not classroom
-- attendance; a missing scan is not absence; fingerprint is postponed.
-- Kept IN SYNC with packages/types/src/permissions.ts
-- (SCHOOL_OVERSIGHT_PERMISSIONS / DEPUTY_OVERSIGHT_PERMISSIONS) and
-- packages/db/src/seeds/system-roles.ts (ADMIN_PERMISSIONS).
-- Idempotent per-permission appends only; no existing grant is removed
-- and a partially-granted row never gains a duplicate.

UPDATE "roles"
SET "permissions" = "permissions" || '["presence.read"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'admin'
  AND NOT ("permissions" @> '["presence.read"]'::jsonb);

UPDATE "roles"
SET "permissions" = "permissions" || '["presence.review"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'admin'
  AND NOT ("permissions" @> '["presence.review"]'::jsonb);

UPDATE "roles"
SET "permissions" = "permissions" || '["presence.export"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'admin'
  AND NOT ("permissions" @> '["presence.export"]'::jsonb);

UPDATE "roles"
SET "permissions" = "permissions" || '["presence.read"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" IN ('principal', 'head_teacher')
  AND NOT ("permissions" @> '["presence.read"]'::jsonb);

UPDATE "roles"
SET "permissions" = "permissions" || '["presence.review"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" IN ('principal', 'head_teacher')
  AND NOT ("permissions" @> '["presence.review"]'::jsonb);

UPDATE "roles"
SET "permissions" = "permissions" || '["presence.read"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" IN ('vice_principal', 'assistant_head_teacher')
  AND NOT ("permissions" @> '["presence.read"]'::jsonb);

