-- #630 — student health records at admission, owner/admin/health-officer only.
--
-- health_profiles already exists (20261022120000, tenant table, RLS forced,
-- app_user grants). This forward migration only:
--   1. adds the emergency-contact, doctor-notes and consent-state fields the
--      admission form now captures;
--   2. adds health.write and strips every health permission from every role
--      except admin and health_officer (owner holds the "*" wildcard).
--      That removes the teacher "note" grant and any custom-role grant:
--      Voclain's #630 decision is owner/admin/health-officer ONLY — not
--      class teachers, deputies, counsellor or principal (unless they also
--      hold owner/admin/health_officer). The parent-portal health routes are
--      removed in code in the same PR.
-- Keep permission lists IN SYNC with packages/types/src/permissions.ts and
-- packages/db/src/seeds/system-roles.ts. No SECURITY DEFINER function.

ALTER TABLE "health_profiles"
  ADD COLUMN "emergency_contact_name" TEXT,
  ADD COLUMN "emergency_contact_phone" TEXT,
  ADD COLUMN "emergency_contact_relationship" TEXT,
  ADD COLUMN "doctor_notes" TEXT,
  ADD COLUMN "consent_status" TEXT NOT NULL DEFAULT 'NOT_ASKED',
  ADD COLUMN "consent_recorded_at" TIMESTAMP(3),
  ADD COLUMN "consent_recorded_by" TEXT;

ALTER TABLE "health_profiles"
  ADD CONSTRAINT "health_profiles_consent_status_check"
    CHECK ("consent_status" IN ('NOT_ASKED', 'GIVEN', 'DECLINED')),
  ADD CONSTRAINT "health_profiles_admission_text_lengths" CHECK (
    char_length(coalesce("emergency_contact_name", '')) <= 120 AND
    char_length(coalesce("emergency_contact_phone", '')) <= 30 AND
    char_length(coalesce("emergency_contact_relationship", '')) <= 60 AND
    char_length(coalesce("doctor_notes", '')) <= 2000
  );

-- RLS and grants from 20261022120000 already cover the table and its new
-- columns (policies are row-level, grants are table-level). Re-assert them so
-- this migration is self-evidently tenant-scoped if read on its own.
ALTER TABLE "health_profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "health_profiles" FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON "health_profiles" TO app_user;

-- Strip health permissions from every role that is not admin/health_officer.
-- Covers system roles (teacher's health.note.read) and any school custom
-- role that was granted a health permission.
UPDATE "roles"
SET "permissions" = COALESCE(
  (SELECT jsonb_agg(p) FROM jsonb_array_elements_text("permissions") AS p
   WHERE p NOT IN ('health.read', 'health.write', 'health.manage', 'health.note.read', 'sickbay.manage')),
  '[]'::jsonb)
WHERE NOT ("is_system" = true AND "school_id" IS NULL AND "key" IN ('admin', 'health_officer', 'owner'))
  AND ("permissions" @> '["health.read"]'::jsonb
    OR "permissions" @> '["health.write"]'::jsonb
    OR "permissions" @> '["health.manage"]'::jsonb
    OR "permissions" @> '["health.note.read"]'::jsonb
    OR "permissions" @> '["sickbay.manage"]'::jsonb);

-- Admin and Health officer gain health.write (the write permission the API
-- now requires; health.manage stays for compatibility).
UPDATE "roles"
SET "permissions" = "permissions" || (
  SELECT COALESCE(jsonb_agg(p), '[]'::jsonb)
  FROM jsonb_array_elements_text('["health.read","health.write","health.manage","sickbay.manage"]'::jsonb) AS p
  WHERE NOT ("roles"."permissions" @> jsonb_build_array(p))
)
WHERE "school_id" IS NULL AND "is_system" = true AND "key" IN ('admin', 'health_officer');
