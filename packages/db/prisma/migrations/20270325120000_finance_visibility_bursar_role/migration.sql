-- Student credit: bursar finance-visibility role grant (CI fix, PR #668).
--
-- 20270324120000 made the bursar's student-credit.adjust switchable off via
-- a bursar ROLE (or person) row in finance_visibility_grants, and
-- FINANCE_SETTABLE_ROLE_KEYS now includes 'bursar'. But the subject CHECK
-- from 20270316120000 still only allows leadership role keys, so creating
-- the bursar role grant the settings screen offers violated
-- finance_visibility_grants_subject_check (api shard 3/6,
-- permissions.guard.spec.ts). Widen the CHECK to match the DTO vocabulary.
-- Additive only: existing rows remain valid; no grant is created here.
ALTER TABLE "finance_visibility_grants"
  DROP CONSTRAINT "finance_visibility_grants_subject_check";
ALTER TABLE "finance_visibility_grants"
  ADD CONSTRAINT "finance_visibility_grants_subject_check" CHECK (
    ("subject_type" = 'ROLE' AND "role_key" IN ('principal', 'head_teacher', 'vice_principal', 'assistant_head_teacher', 'bursar') AND "user_id" IS NULL)
    OR ("subject_type" = 'USER' AND "user_id" IS NOT NULL AND "role_key" IS NULL)
  );
