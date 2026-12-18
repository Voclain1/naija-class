-- Finance visibility (2026-12-19, Voclain): figures are owner/admin/bursar
-- only by default; Principal / Head Teacher / deputies see no finance
-- (including the oversight dashboard fees summary) unless an owner/admin
-- enables it per leadership role or per person: OFF, SUMMARY (paid/debtor
-- counts, no amounts), READ_ONLY figures, CUSTOM options (dashboard summary,
-- debtors, invoices, payments, receipts, reports/export, record payment,
-- refunds) or FULL.
--
-- System roles are global rows shared by every school, so a per-school
-- choice cannot be a role-permission edit. This tenant table holds the
-- grants; PermissionsGuard resolves them per request. No row = OFF. A USER
-- row overrides ROLE rows for that person completely.
-- Keep level/option vocabularies IN SYNC with
-- packages/types/src/finance/finance-visibility.dto.ts. No SECURITY DEFINER
-- function: every read/write is tenant-scoped under FORCE RLS.

CREATE TABLE "finance_visibility_grants" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "subject_type" TEXT NOT NULL,
  "role_key" TEXT,
  "user_id" TEXT,
  "level" TEXT NOT NULL DEFAULT 'OFF',
  "options" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "updated_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "finance_visibility_grants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "finance_visibility_grants_subject_check" CHECK (
    ("subject_type" = 'ROLE' AND "role_key" IN ('principal', 'head_teacher', 'vice_principal', 'assistant_head_teacher') AND "user_id" IS NULL)
    OR ("subject_type" = 'USER' AND "user_id" IS NOT NULL AND "role_key" IS NULL)
  ),
  CONSTRAINT "finance_visibility_grants_level_check" CHECK (
    "level" IN ('OFF', 'SUMMARY', 'READ_ONLY', 'CUSTOM', 'FULL')
  ),
  CONSTRAINT "finance_visibility_grants_school_fkey" FOREIGN KEY ("school_id")
    REFERENCES "schools"("id") ON DELETE CASCADE,
  CONSTRAINT "finance_visibility_grants_user_fkey" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE CASCADE
);

-- One grant per role and per person within a school.
CREATE UNIQUE INDEX "finance_visibility_grants_school_role_key"
  ON "finance_visibility_grants" ("school_id", "role_key")
  WHERE "subject_type" = 'ROLE';
CREATE UNIQUE INDEX "finance_visibility_grants_school_user_key"
  ON "finance_visibility_grants" ("school_id", "user_id")
  WHERE "subject_type" = 'USER';
CREATE INDEX "finance_visibility_grants_school_idx"
  ON "finance_visibility_grants" ("school_id");

ALTER TABLE "finance_visibility_grants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "finance_visibility_grants" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "finance_visibility_grants"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "finance_visibility_grants" TO app_user;

-- finance-visibility.manage: admin gains it (owner holds the "*" wildcard).
-- Kept IN SYNC with packages/types/src/permissions.ts and
-- packages/db/src/seeds/system-roles.ts (ADMIN_PERMISSIONS).
UPDATE "roles"
SET "permissions" = "permissions" || '["finance-visibility.manage"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'admin'
  AND NOT ("permissions" @> '["finance-visibility.manage"]'::jsonb);
