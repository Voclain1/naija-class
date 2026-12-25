-- HR core Phase 1 follow-up: grant hr.read / hr.manage to the existing
-- global `admin` system role.
--
-- hr.read and hr.manage were added to PHASE_3_PERMISSIONS
-- (packages/types/src/permissions.ts), so a fresh `db:seed` grants them to
-- admin through the PHASE_3 spread in packages/db/src/seeds/system-roles.ts.
-- But 20270330120000_hr_core created the HR tables without granting the
-- permissions, so every database seeded before HR shipped still has an
-- admin role row without them: invited admins 403 on HR while owners
-- (wildcard "*") work. This closes that gap for existing databases.
--
-- Owner/admin only, mirroring the seed: bursar and teacher are NOT granted
-- (employee records are sensitive; see the PHASE_3 comment in
-- permissions.ts). No other role row is touched.
--
-- DATA migration (no schema diff). Idempotent APPEND in the same shape as
-- 20260821000000_admin_dashboard_read_permission: the NOT ... @> guard
-- prevents duplicate JSON entries on re-run, and school_id IS NULL limits
-- the update to the global system role. Kept IN SYNC with ADMIN_PERMISSIONS
-- in packages/db/src/seeds/system-roles.ts, which covers a fresh seed;
-- this covers existing/CI databases via `migrate deploy`. If you edit one,
-- edit both.

-- One guarded append per permission, so a row that somehow holds only one
-- of the pair gains the other without duplicating the first.
UPDATE "roles"
SET "permissions" = "permissions" || '["hr.read"]'::jsonb
WHERE "school_id" IS NULL
  AND "key" = 'admin'
  AND "is_system" = true
  AND NOT ("permissions" @> '["hr.read"]'::jsonb);

UPDATE "roles"
SET "permissions" = "permissions" || '["hr.manage"]'::jsonb
WHERE "school_id" IS NULL
  AND "key" = 'admin'
  AND "is_system" = true
  AND NOT ("permissions" @> '["hr.manage"]'::jsonb);
