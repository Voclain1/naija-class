-- Sprint 3 (Voclain, 2026-12-18): admission.manage implies admission.review.
--
-- Review is the earlier, narrower admissions step (start review, book/change
-- the assessment, record the result); offer/reject/withdraw/acceptance stay
-- admission.manage. A role trusted with the decision must never be locked
-- out of the step before it. System bundles already satisfy this (admin and
-- admission_officer gained admission.review in 20270310120000; leadership
-- holds review without manage). The gap is CUSTOM roles (school-scoped,
-- is_system = false) granted admission.manage without admission.review.
--
-- 1. Backfill: every such custom role gains admission.review, with one
--    audit_logs row per role recording the auto-grant (before/after).
--    Idempotent: a re-run matches zero roles and writes zero audit rows.
-- 2. Guard: there is no role-permission create/edit endpoint in the API yet,
--    so the only write path a custom role can take is this table. A trigger
--    maintains the invariant on any future INSERT/UPDATE of a custom role
--    and writes the same audit row in the same transaction — if the audit
--    insert fails, the role write fails with it; there is no unaudited
--    auto-grant. A future role CRUD endpoint must additionally normalise
--    through withImpliedAdmissionReview (@school-kit/types) so its response
--    shows the effective permissions.
--
-- Scope is deliberately custom roles only: system roles are seed/migration
-- managed and already conform; the trigger must not fight a future seed
-- change to a system bundle.

WITH affected AS (
  SELECT "id", "school_id", "key", "permissions"
  FROM "roles"
  WHERE "is_system" = false
    AND "school_id" IS NOT NULL
    AND "permissions" @> '["admission.manage"]'::jsonb
    AND NOT ("permissions" @> '["admission.review"]'::jsonb)
),
updated AS (
  UPDATE "roles" AS r
  SET "permissions" = r."permissions" || '["admission.review"]'::jsonb
  FROM affected AS a
  WHERE r."id" = a."id"
  RETURNING r."id", r."school_id", r."key", a."permissions" AS "permissions_before", r."permissions" AS "permissions_after"
)
INSERT INTO "audit_logs" (
  "id", "school_id", "user_id", "action", "entity_type", "entity_id",
  "metadata", "ip_address", "created_at"
)
SELECT
  gen_random_uuid()::text,
  u."school_id",
  NULL,
  'role.permission.auto-grant',
  'role',
  u."id",
  jsonb_build_object(
    'granted', 'admission.review',
    'impliedBy', 'admission.manage',
    'roleKey', u."key",
    'permissionsBefore', u."permissions_before",
    'permissionsAfter', u."permissions_after",
    'source', 'migration:20270313120000_custom_role_admission_review'
  ),
  NULL,
  CURRENT_TIMESTAMP
FROM updated AS u;

CREATE OR REPLACE FUNCTION "roles_admission_review_guard"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."is_system" = false
     AND NEW."school_id" IS NOT NULL
     AND NEW."permissions" @> '["admission.manage"]'::jsonb
     AND NOT (NEW."permissions" @> '["admission.review"]'::jsonb) THEN
    INSERT INTO "audit_logs" (
      "id", "school_id", "user_id", "action", "entity_type", "entity_id",
      "metadata", "ip_address", "created_at"
    ) VALUES (
      gen_random_uuid()::text,
      NEW."school_id",
      NULL,
      'role.permission.auto-grant',
      'role',
      NEW."id",
      jsonb_build_object(
        'granted', 'admission.review',
        'impliedBy', 'admission.manage',
        'roleKey', NEW."key",
        'permissionsBefore', NEW."permissions",
        'permissionsAfter', NEW."permissions" || '["admission.review"]'::jsonb,
        'source', 'trigger:roles_admission_review_guard'
      ),
      NULL,
      CURRENT_TIMESTAMP
    );
    NEW."permissions" := NEW."permissions" || '["admission.review"]'::jsonb;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "roles_admission_review_guard" ON "roles";
CREATE TRIGGER "roles_admission_review_guard"
BEFORE INSERT OR UPDATE OF "permissions", "is_system", "school_id" ON "roles"
FOR EACH ROW
EXECUTE FUNCTION "roles_admission_review_guard"();
