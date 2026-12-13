-- Internal test school flag + search indexing eligibility (2026-11-28,
-- SEO Sprint 1 corrections; docs/technical-seo.md). Renumbered
-- 20270126120000 -> 20270302120000 during the 2026-12-12 PR #572
-- reconciliation: the original timestamp was taken on main by
-- admission_assessment_result while this PR sat unmerged, and this
-- migration must sort after every migration already on main (latest:
-- 20270301130000_session_tombstone_legacy_resolver).
--
-- MAINTAINER AMENDMENT (2026-12-13): the durable operator-controlled flag
-- is approved in principle, but NO school is classified automatically.
-- The backfill this migration originally carried — flagging every school
-- with ai_data_classification = 'FICTIONAL' or a slug matching
-- 'test'/'demo'/'test-%'/'demo-%'/'schoolkit-test-%'/'db-check-%' — is
-- REMOVED. This migration now backfills NOTHING: every existing school
-- keeps is_internal_test_school = false and its exact current search
-- state. A school is flagged only by an explicit operator action after
-- owner verification (PATCH /platform-admin/schools/:schoolId/
-- internal-test, reason required, audited), and clearing the flag
-- restores a legitimate school's search eligibility under its existing
-- slug, with no rename. Slug shapes and FICTIONAL classification are
-- inventory hints for that verification, never classification inputs.
-- This migration has not been applied anywhere; amending it in the PR
-- rewrites no applied history.
--
-- 1. schools.is_internal_test_school — a standing operator toggle, in the
--    shape of ai_enabled / staff_mobile_enabled: flat column, default
--    false, set only by the platform operator. Default false is the safe
--    default: the migration itself changes NO existing school's search
--    state, full stop.
--
--    Why a new column and not ai_data_classification = 'FICTIONAL': that
--    field is an AI-release governance scope. Its setter force-clears the
--    assistant feature switches, changes the school's AI release, and
--    refuses schools holding records without a fictional-only review —
--    and it defaults to 'LIVE' for the QA/provisioning schools that
--    actually polluted the sitemap index. Search eligibility needs its
--    own flag, and the two must never drive each other.
--
-- 2. platform_admin_list_schools() — 12th revision (DROP + CREATE, grants
--    restated), adds is_internal_test_school so PATCH .../internal-test
--    is read back rather than a blind write. Operator-set status about
--    the tenancy, like ai_enabled and smart_import_enabled. Diffed
--    against the 11th revision (20261203120000_school_feature_switches):
--    the only change is the added output column; grants restated
--    (REVOKE ALL FROM PUBLIC, GRANT EXECUTE TO app_user), search_path
--    pinned.
--
-- SECURITY DEFINER count unchanged at 23.
--
-- Rollback (documented, rehearsed in
-- apps/api/src/__tests__/internal-test-migration-rehearsal.spec.ts):
--   1. Revert/deploy code that does not read the column first (the API
--      reads it through Prisma; dropping it under live code breaks every
--      school read).
--   2. DROP FUNCTION platform_admin_list_schools(); then recreate the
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
