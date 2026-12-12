-- Internal test school flag + search indexing eligibility (2026-11-28,
-- SEO Sprint 1 corrections; docs/technical-seo.md). Renumbered
-- 20270126120000 -> 20270302120000 during the 2026-12-12 PR #572
-- reconciliation: the original timestamp was taken on main by
-- admission_assessment_result while this PR sat unmerged, and this
-- migration must sort after every migration already on main (latest:
-- 20270301130000_session_tombstone_legacy_resolver). Content unchanged
-- by the renumbering; platform_admin_list_schools() below is still the
-- 12th revision, diffed against the 11th
-- (20261203120000_school_feature_switches) — the only change is the
-- added is_internal_test_school output column.
--
-- 1. schools.is_internal_test_school — a standing operator toggle, in the
--    shape of ai_enabled / staff_mobile_enabled: flat column, default false,
--    set only by the platform operator (PATCH
--    /platform-admin/schools/:schoolId/internal-test). Default false is the
--    safe default: the migration itself changes NO existing school's search
--    state except through the explicit backfill in step 3.
--
--    Why a new column and not ai_data_classification = 'FICTIONAL': that
--    field is an AI-release governance scope. Its setter force-clears the
--    assistant feature switches, changes the school's AI release, and
--    refuses schools holding records without a fictional-only review — and
--    it defaults to 'LIVE' for the QA/provisioning schools that actually
--    polluted the sitemap index. Search eligibility needs its own flag.
--
-- 2. platform_admin_list_schools() — 12th revision (DROP + CREATE, grants
--    restated), adds is_internal_test_school so PATCH .../internal-test is
--    read back rather than a blind write. Operator-set status about the
--    tenancy, like ai_enabled and smart_import_enabled.
--
-- SECURITY DEFINER count unchanged at 23.
--
-- 3. Backfill — the ONLY rows this migration flags:
--      a. every school whose ai_data_classification is 'FICTIONAL'
--         (a fictional-data pilot is a test school by definition), and
--      b. every school whose slug matches the exact internal patterns
--         isInternalTestSchoolSlug (school-code.ts) already used to keep
--         throwaway schools out of the sitemap index in PR #572:
--         'test', 'demo', 'test-%', 'demo-%', 'schoolkit-test-%',
--         'db-check-%' (slugs are stored lower-case; '-' is literal in
--         LIKE, '%' is the only wildcard).
--    The backfill flags schools; it suspends, deletes and renames NOTHING,
--    and a flagged school keeps working in full — only its search state
--    changes. An operator can clear the flag for any school through the
--    same audited endpoint (every set is in audit_logs as
--    platform_admin.schools.set-internal-test).
--
-- Rollback: revert the code that reads the column (schoolSearchEligibility
-- falls back to the PR #572 slug filter), then
--   DROP FUNCTION platform_admin_list_schools();  -- recreate the 11th
--   revision from 20261203120000_school_feature_switches if the roster
--   read must keep working without the column
--   ALTER TABLE "schools" DROP COLUMN "is_internal_test_school";
-- No school data is mutated by rollback beyond losing flags set since
-- deploy — re-derivable from the backfill rules above plus the audit rows.
--
-- Deployment: standard migration deploy (migrations run before the new
-- code in the VPS deploy). No env changes. The new code reads the column
-- through Prisma, so the API must not be deployed ahead of this migration.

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
  is_internal_test_school  boolean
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
    s.is_internal_test_school    AS is_internal_test_school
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

-- -------------------------------------------------------------------------
-- 3. Backfill (see header: FICTIONAL schools + the exact PR #572 slug rules)
-- -------------------------------------------------------------------------
UPDATE "schools"
SET "is_internal_test_school" = true
WHERE "ai_data_classification" = 'FICTIONAL'
   OR "slug" = 'test'
   OR "slug" = 'demo'
   OR "slug" LIKE 'test-%'
   OR "slug" LIKE 'demo-%'
   OR "slug" LIKE 'schoolkit-test-%'
   OR "slug" LIKE 'db-check-%';
