-- Student credit: bursar grant (Voclain, 2026-12-23).
--
-- The bursar has almost the same finance privileges as the owner by
-- default, except where an owner/admin turns it off in settings. So
-- student-credit.adjust — manual grant / adjust / refund-out / reversal /
-- wrong-account / auto-apply config — is granted to the bursar role here,
-- superseding the "bursar deliberately does not" note in
-- 20270323120000_student_credit_phase_b (which granted admin). The off
-- switch is Settings → Finance visibility: a bursar role/person grant
-- without the `student_credit` option denies the adjust handlers (see
-- studentCreditAdjustDisabledByGrant in packages/types finance-visibility
-- DTO); no grant = on, clearing a grant restores on. There is no
-- role-permission CRUD in the API and system roles are global rows, so
-- the per-school choice cannot be a permission edit — it lives in
-- finance_visibility_grants, like every other finance-visibility choice.
--
-- Kept IN SYNC with packages/types/src/permissions.ts
-- (PHASE_3_BURSAR_PERMISSIONS) and packages/db/src/seeds/system-roles.ts.
-- The `student-credit` platform switch stays off by default; this grant
-- alone enables nothing until a school is switched on.
UPDATE "roles"
SET "permissions" = "permissions" || '["student-credit.adjust"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'bursar'
  AND NOT ("permissions" @> '["student-credit.adjust"]'::jsonb);
