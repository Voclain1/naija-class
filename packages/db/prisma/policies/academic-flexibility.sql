-- Applied by migration 20270208120000_academic_flexibility_stage1; kept here for the module convention.
ALTER TABLE grading_scheme_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE academic_change_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE academic_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE academic_snapshot_rows FORCE ROW LEVEL SECURITY;

-- Durable execution (20270210120000_academic_execution_engine)
ALTER TABLE academic_change_staged_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_change_staged_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON academic_change_staged_rows
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

-- Report card revisions (Stage 2): saved versions of a card, immutable.
ALTER TABLE report_card_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_card_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON report_card_revisions
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

-- Grading overrides (Stage 2): history rows, tenant isolated.
ALTER TABLE grading_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE grading_overrides FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON grading_overrides
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

-- Grade-boundary overrides (20270215120000_grade_boundary_overrides)
ALTER TABLE grade_boundary_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE grade_boundary_overrides FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON grade_boundary_overrides
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
