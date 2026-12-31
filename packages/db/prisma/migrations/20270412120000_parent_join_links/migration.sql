-- Parent join link (2026-12-31, docs/modules/parent-join-link.md).
--
-- One shareable link per school: parents type their child's name + class
-- (never pick from a roster), the system matches the claim STRONG /
-- CHECK / NO_MATCH, and an owner/admin approval creates/links the
-- Guardian and issues the ordinary guardian invitation. Both tables
-- FORCE RLS by school_id like every tenant table. No SECURITY DEFINER
-- function: the token carries the school id as a non-secret prefix
-- (skp_<schoolId>_<secret>), so public routes resolve the tenant from
-- the token and run under ordinary withTenant/RLS. Only the token's
-- SHA-256 hash is stored. Additive only; the running code is unaffected.

CREATE TABLE "parent_join_links" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "label" TEXT,
  "created_by" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "revoked_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "parent_join_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "parent_join_links_token_hash_key" ON "parent_join_links"("token_hash");
CREATE INDEX "parent_join_links_school_id_revoked_at_expires_at_idx" ON "parent_join_links"("school_id", "revoked_at", "expires_at");
ALTER TABLE "parent_join_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "parent_join_links" FORCE ROW LEVEL SECURITY;
CREATE POLICY "parent_join_links_tenant_isolation" ON "parent_join_links"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "parent_join_links" TO app_user;

CREATE TYPE "ParentJoinRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');
CREATE TYPE "ParentJoinMatchTier" AS ENUM ('STRONG', 'CHECK', 'NO_MATCH');

CREATE TABLE "parent_join_requests" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "link_id" TEXT,
  "first_name" TEXT NOT NULL,
  "last_name" TEXT NOT NULL,
  "relationship" "Relationship" NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "child_name" TEXT NOT NULL,
  "child_name_key" TEXT NOT NULL,
  "class_arm_id" TEXT,
  "child_date_of_birth" DATE,
  "match_tier" "ParentJoinMatchTier" NOT NULL,
  "match_reasons" JSONB NOT NULL DEFAULT '[]',
  "matched_student_id" TEXT,
  "candidates" JSONB NOT NULL DEFAULT '[]',
  "status" "ParentJoinRequestStatus" NOT NULL DEFAULT 'PENDING',
  "reviewed_by" TEXT,
  "reviewed_at" TIMESTAMP(3),
  "guardian_id" TEXT,
  "student_guardian_id" TEXT,
  "unlinked_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "parent_join_requests_pkey" PRIMARY KEY ("id"),
  -- Reviewed rows carry who/when; pending rows carry neither.
  CONSTRAINT "parent_join_requests_review_check" CHECK (
    ("status" = 'PENDING' AND "reviewed_by" IS NULL AND "reviewed_at" IS NULL)
    OR ("status" <> 'PENDING' AND "reviewed_by" IS NOT NULL AND "reviewed_at" IS NOT NULL)
  )
);
CREATE INDEX "parent_join_requests_school_id_status_created_at_idx" ON "parent_join_requests"("school_id", "status", "created_at");
CREATE INDEX "parent_join_requests_school_id_matched_student_id_status_idx" ON "parent_join_requests"("school_id", "matched_student_id", "status");
-- One live claim per parent email + typed child per school: a second
-- submission is refused while the first awaits review (the service
-- checks first for a friendly error; this index is the race backstop).
-- Siblings differ by child_name_key, so one parent can claim several.
CREATE UNIQUE INDEX "parent_join_requests_one_pending_per_email_child"
  ON "parent_join_requests"("school_id", "email", "child_name_key")
  WHERE "status" = 'PENDING';
ALTER TABLE "parent_join_requests" ADD CONSTRAINT "parent_join_requests_link_id_fkey"
  FOREIGN KEY ("link_id") REFERENCES "parent_join_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "parent_join_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "parent_join_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "parent_join_requests_tenant_isolation" ON "parent_join_requests"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "parent_join_requests" TO app_user;
