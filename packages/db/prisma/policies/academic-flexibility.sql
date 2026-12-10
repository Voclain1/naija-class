-- Applied by migration 20270208120000_academic_flexibility_stage1; kept here for the module convention.
ALTER TABLE grading_scheme_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE academic_change_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE academic_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE academic_snapshot_rows FORCE ROW LEVEL SECURITY;
