-- Parent completion (2026-12-27, docs/modules/parent-completion.md).
-- Canonical policy text; the migration
-- 20270407120000_parent_completion applies exactly this.
ALTER TABLE "student_claim_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "student_claim_links" FORCE ROW LEVEL SECURITY;
CREATE POLICY "student_claim_links_tenant_isolation" ON "student_claim_links"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "student_claim_links" TO app_user;

ALTER TABLE "parent_completion_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "parent_completion_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "parent_completion_requests_tenant_isolation" ON "parent_completion_requests"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "parent_completion_requests" TO app_user;
