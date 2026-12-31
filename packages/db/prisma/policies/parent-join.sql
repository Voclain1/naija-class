-- Parent join link (2026-12-31, docs/modules/parent-join-link.md).
-- Canonical policy text; the migration
-- 20270412120000_parent_join_links applies exactly this.
ALTER TABLE "parent_join_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "parent_join_links" FORCE ROW LEVEL SECURITY;
CREATE POLICY "parent_join_links_tenant_isolation" ON "parent_join_links"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "parent_join_links" TO app_user;

ALTER TABLE "parent_join_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "parent_join_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "parent_join_requests_tenant_isolation" ON "parent_join_requests"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "parent_join_requests" TO app_user;
