-- Sprint 3 (#626): appointment roles (Principal / Head Teacher) chosen at
-- invite time, granted alongside the invitation's main role on accept.
-- Additive only: existing invitations get an empty array (no appointment),
-- which is exactly their current behaviour. No RLS or function changes:
-- the column is read tenant-scoped by invitation id after the token
-- resolver has identified the school, like pending_monthly_gross.
ALTER TABLE "invitations"
  ADD COLUMN "appointment_role_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
