-- Pioneer status on the school (Phase A). Sorts after
-- 20270412120000_parent_join_links, the latest migration on main when this
-- was written; renumber if main advances past it before merge.
--
-- 1. schools.pioneer_granted_at / pioneer_ends_at — the school's pioneer
--    period, set only by the platform operator
--    (PATCH /platform-admin/schools/:schoolId/pioneer, audited). Read only
--    through the entitlement resolver (isPioneerActive / resolveEntitlement
--    in @school-kit/types): a pioneer-active school is entitled to HR core
--    (with payroll) and Branches on the Free plan. Both null = not pioneer
--    (never marked, or revoked); a grant stamp with a null end =
--    open-ended until the operator ends or revokes it; the end instant is
--    exclusive. The CHECK keeps an end from existing without a grant, or
--    at/before it, so the window can never be stored half-formed.
--
--    This is NOT early_access_granted_at: that stays an inert marker
--    ("who was here early"), neither field sets the other, and this
--    migration backfills NOTHING — not from early_access_granted_at, and
--    not from the manual `hr` / `branches` feature switches, whose grant
--    date and intent are not stored and must not be invented. Every
--    existing school starts with both columns null, so the entitlement
--    resolver returns exactly what it returned before this migration
--    (paid plan, else manual switch, else none) until an operator marks a
--    school pioneer. The manual switches keep working independently:
--    ending pioneer does not switch them off.
--
--    Pioneer deliberately does not lift student caps, PLAN_FEATURES or
--    announcement limits; those stay governed by the plan and
--    PLAN_ENFORCEMENT (docs/modules/plans.md D3/D4).
--
-- 2. platform_admin_list_schools() — 13th revision (DROP + CREATE, grants
--    restated), appends pioneer_granted_at and pioneer_ends_at at the END
--    of the return shape so PATCH .../pioneer is read back rather than a
--    blind write, and the roster can badge pioneer schools. Diffed against
--    the 12th revision (20270302120000_school_internal_test_school): the
--    only changes are the two appended output columns; grants restated
--    (REVOKE ALL FROM PUBLIC, GRANT EXECUTE TO app_user), search_path
--    pinned. Operator-set status about the tenancy, like plan and
--    is_internal_test_school.
--
-- SECURITY DEFINER count unchanged at 23.
--
-- Rollback:
--   1. Revert/deploy code that does not read the columns first (the API
--      reads them through Prisma and the roster function; dropping them
--      under live code breaks school reads and the roster).
--   2. DROP FUNCTION platform_admin_list_schools(); then recreate the
--      12th revision — the CREATE FUNCTION + REVOKE/GRANT block in
--      20270302120000_school_internal_test_school/migration.sql, verbatim —
--      if the roster read must keep working without the columns.
--   3. ALTER TABLE "schools" DROP CONSTRAINT "schools_pioneer_window";
--      ALTER TABLE "schools" DROP COLUMN "pioneer_ends_at";
--      ALTER TABLE "schools" DROP COLUMN "pioneer_granted_at";
-- No school data is mutated by rollback beyond losing pioneer periods
-- operators set since deploy; those are recoverable from the audit rows
-- (platform_admin.schools.set-pioneer, with from/to and reasons) — there
-- is no backfill rule to re-derive them from, by design.
--
-- Deployment: standard migration deploy (migrations run before the new
-- code in the VPS deploy). No env changes. The new code reads the columns
-- through Prisma, so the API must not be deployed ahead of this migration.
-- After deploy, marking a school pioneer is a separate, per-school
-- operator decision — never a bulk update.

-- -------------------------------------------------------------------------
-- 1. schools.pioneer_granted_at / pioneer_ends_at
-- -------------------------------------------------------------------------
ALTER TABLE "schools" ADD COLUMN "pioneer_granted_at" TIMESTAMP(3);
ALTER TABLE "schools" ADD COLUMN "pioneer_ends_at" TIMESTAMP(3);
ALTER TABLE "schools" ADD CONSTRAINT "schools_pioneer_window"
  CHECK ("pioneer_ends_at" IS NULL
         OR ("pioneer_granted_at" IS NOT NULL AND "pioneer_ends_at" > "pioneer_granted_at"));

-- -------------------------------------------------------------------------
-- 2. platform_admin_list_schools() — 13th revision
-- -------------------------------------------------------------------------
DROP FUNCTION platform_admin_list_schools(); then recreate the
--      11th revision — the CREATE FUNCTION + REVOKE/GRANT block in
--      20261203120000_school_feature_switches/migration.sql, verbatim —
--      if the roster read must keep working without the column.
--   3. ALTER TABLE "schools" DROP COLUMN "is_internal_test_school";
-- No school data is mutated by rollback beyond losing flags operators
-- set since deploy; those are recoverable from the audit rows
-- (platform_admin.schools.set-internal-test, with reasons) — there is no
-- backfill rule to re-derive them from, by design.
--
-- Deployment: standard migration deploy (migrations run before the new
-- code in the VPS deploy). No env changes. The new code reads the column
-- through Prisma, so the API must not be deployed ahead of this
-- migration. After deploy, flagging is a separate, per-school operator
-- decision from the verified inventory — never a bulk update.

-- -------------------------------------------------------------------------
-- 1. schools.is_internal_test_school
-- -------------------------------------------------------------------------
ALTER TABLE "schools" ADD COLUMN "is_internal_test_school" BOOLEAN NOT NULL DEFAULT false;

-- -------------------------------------------------------------------------
-- 2. platform_admin_list_schools() — 12th revision
-- -------------------------------------------------------------------------
DROP FUNCTION platform_admin_list_schools();

CREATE FUNCTION platform_admin_list_schools()
RETURNS TABLE(
  school_id                text,
  name                     text,
  slug                     text,
  created_at               timestamp(3),
  is_active                boolean,
  student_count            bigint,
  staff_count              bigint,
  has_owner                boolean,
  owner_invite_pending     boolean,
  owner_invite_expires_at  timestamp(3),
  early_access_granted_at  timestamp(3),
  ai_enabled               boolean,
  ai_monthly_token_budget  integer,
  staff_mobile_enabled     boolean,
  suspended_at             timestamp(3),
  smart_import_enabled     boolean,
  plan                     text,
  student_cap_override     integer,
  students_on_roll         bigint,
  sms_sender_id            text,
  sms_sender_status        text,
  feature_switches         jsonb,
  is_internal_test_school  boolean,
  pioneer_granted_at       timestamp(3),
  pioneer_ends_at          timestamp(3)
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    s.id                         AS school_id,
    s.name                       AS name,
    s.slug                       AS slug,
    s.created_at                 AS created_at,
    (s.status = 'ACTIVE')        AS is_active,
    (SELECT count(*) FROM students st WHERE st.school_id = s.id) AS student_count,
    (SELECT count(*) FROM users   u  WHERE u.school_id  = s.id) AS staff_count,
    EXISTS (
      SELECT 1
      FROM users u
      JOIN user_roles ur ON ur.user_id = u.id
      JOIN roles r ON r.id = ur.role_id
      WHERE u.school_id = s.id AND r.key = 'owner'
    )                            AS has_owner,
    (oi.id IS NOT NULL)          AS owner_invite_pending,
    oi.expires_at                AS owner_invite_expires_at,
    s.early_access_granted_at    AS early_access_granted_at,
    s.ai_enabled                 AS ai_enabled,
    s.ai_monthly_token_budget    AS ai_monthly_token_budget,
    s.staff_mobile_enabled       AS staff_mobile_enabled,
    s.suspended_at               AS suspended_at,
    s.smart_import_enabled       AS smart_import_enabled,
    s.plan::text                 AS plan,
    s.student_cap_override       AS student_cap_override,
    (SELECT count(*) FROM students st
      WHERE st.school_id = s.id
        AND st.status IN ('ACTIVE', 'INACTIVE', 'SUSPENDED')) AS students_on_roll,
    s.sms_sender_id              AS sms_sender_id,
    s.sms_sender_status::text    AS sms_sender_status,
    s.feature_switches           AS feature_switches,
    s.is_internal_test_school    AS is_internal_test_school,
    s.pioneer_granted_at         AS pioneer_granted_at,
    s.pioneer_ends_at            AS pioneer_ends_at
  FROM schools s
  LEFT JOIN LATERAL (
    SELECT i.id, i.expires_at
    FROM invitations i
    WHERE i.school_id = s.id
      AND i.role_key = 'owner'
      AND i.accepted_at IS NULL
      AND i.expires_at > now()
    ORDER BY i.expires_at DESC
    LIMIT 1
  ) oi ON true
  ORDER BY s.created_at DESC
$$;

REVOKE ALL ON FUNCTION platform_admin_list_schools() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_admin_list_schools() TO app_user;
