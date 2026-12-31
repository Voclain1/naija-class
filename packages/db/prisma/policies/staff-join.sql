-- Staff join link (2026-12-31, docs/modules/staff-join-link.md).
-- Canonical policy text; the migration
-- 20270410120000_staff_join_links applies exactly this.
ALTER TABLE "staff_join_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "staff_join_links" FORCE ROW LEVEL SECURITY;
CREATE POLICY "staff_join_links_tenant_isolation" ON "staff_join_links"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "staff_join_links" TO app_user;

ALTER TABLE "staff_join_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "staff_join_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "staff_join_requests_tenant_isolation" ON "staff_join_requests"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "staff_join_requests" TO app_user;
