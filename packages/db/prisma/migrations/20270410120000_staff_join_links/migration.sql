-- Staff join link (2026-12-31, docs/modules/staff-join-link.md).
--
-- One shareable link per school: staff submit their own details, an
-- owner/admin approves, and approval issues the ordinary invitation.
-- Both tables FORCE RLS by school_id like every tenant table. No SECURITY
-- DEFINER function: the token carries the school id as a non-secret prefix
-- (skj_<schoolId>_<secret>), so public routes resolve the tenant from the
-- token and run under ordinary withTenant/RLS. Only the token's SHA-256
-- hash is stored. Additive only; the running code is unaffected.

CREATE TABLE "staff_join_links" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "label" TEXT,
  "created_by" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "revoked_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "staff_join_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "staff_join_links_token_hash_key" ON "staff_join_links"("token_hash");
CREATE INDEX "staff_join_links_school_id_revoked_at_expires_at_idx" ON "staff_join_links"("school_id", "revoked_at", "expires_at");
ALTER TABLE "staff_join_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "staff_join_links" FORCE ROW LEVEL SECURITY;
CREATE POLICY "staff_join_links_tenant_isolation" ON "staff_join_links"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "staff_join_links" TO app_user;

CREATE TYPE "StaffJoinRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "staff_join_requests" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "link_id" TEXT,
  "first_name" TEXT NOT NULL,
  "last_name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "position" TEXT NOT NULL,
  "status" "StaffJoinRequestStatus" NOT NULL DEFAULT 'PENDING',
  "reviewed_by" TEXT,
  "reviewed_at" TIMESTAMP(3),
  "invitation_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "staff_join_requests_pkey" PRIMARY KEY ("id"),
  -- Reviewed rows carry who/when; pending rows carry neither.
  CONSTRAINT "staff_join_requests_review_check" CHECK (
    ("status" = 'PENDING' AND "reviewed_by" IS NULL AND "reviewed_at" IS NULL)
    OR ("status" <> 'PENDING' AND "reviewed_by" IS NOT NULL AND "reviewed_at" IS NOT NULL)
  )
);
CREATE INDEX "staff_join_requests_school_id_status_created_at_idx" ON "staff_join_requests"("school_id", "status", "created_at");
-- One live request per email per school: a second submission is refused
-- while the first awaits review (the service checks first for a friendly
-- error; this index is the race-proof backstop).
CREATE UNIQUE INDEX "staff_join_requests_one_pending_per_email"
  ON "staff_join_requests"("school_id", "email")
  WHERE "status" = 'PENDING';
ALTER TABLE "staff_join_requests" ADD CONSTRAINT "staff_join_requests_link_id_fkey"
  FOREIGN KEY ("link_id") REFERENCES "staff_join_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "staff_join_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "staff_join_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "staff_join_requests_tenant_isolation" ON "staff_join_requests"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "staff_join_requests" TO app_user;
