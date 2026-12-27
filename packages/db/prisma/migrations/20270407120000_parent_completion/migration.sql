-- Parent completion (2026-12-27, docs/modules/parent-completion.md).
--
-- 1. students.date_of_birth becomes nullable with an explicit
--    date_of_birth_unknown flag (true exactly when the date is null, CHECK
--    below). A name+class+gender import therefore stores "unknown" as a
--    state, never as a sentinel date. Existing rows all have a date, so the
--    flag defaults false and no backfill is needed. Dropping NOT NULL is
--    backward compatible for the running code; the new code writes the flag
--    on every path that writes the date.
-- 2. student_claim_links + parent_completion_requests, both FORCE RLS by
--    school_id like every tenant table. No SECURITY DEFINER function: the
--    claim token carries the school id as a non-secret prefix, so the
--    public claim endpoints resolve the tenant from the token and then run
--    under ordinary withTenant/RLS. Only the token's SHA-256 hash is stored.

ALTER TABLE "students" ADD COLUMN "date_of_birth_unknown" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "students" ALTER COLUMN "date_of_birth" DROP NOT NULL;
ALTER TABLE "students" ADD CONSTRAINT "students_date_of_birth_unknown_check"
  CHECK (("date_of_birth" IS NULL) = ("date_of_birth_unknown" = true));

CREATE TYPE "ParentCompletionSource" AS ENUM ('CLAIM_LINK', 'PORTAL');
CREATE TYPE "ParentCompletionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "student_claim_links" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "student_id" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "revoked_at" TIMESTAMP(3),
  "consumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "student_claim_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "student_claim_links_token_hash_key" ON "student_claim_links"("token_hash");
CREATE INDEX "student_claim_links_school_id_student_id_idx" ON "student_claim_links"("school_id", "student_id");
CREATE INDEX "student_claim_links_school_id_revoked_at_expires_at_idx" ON "student_claim_links"("school_id", "revoked_at", "expires_at");
ALTER TABLE "student_claim_links" ADD CONSTRAINT "student_claim_links_student_id_fkey"
  FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "student_claim_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "student_claim_links" FORCE ROW LEVEL SECURITY;
CREATE POLICY "student_claim_links_tenant_isolation" ON "student_claim_links"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "student_claim_links" TO app_user;

CREATE TABLE "parent_completion_requests" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "student_id" TEXT NOT NULL,
  "guardian_id" TEXT,
  "claim_link_id" TEXT,
  "source" "ParentCompletionSource" NOT NULL,
  "status" "ParentCompletionStatus" NOT NULL DEFAULT 'PENDING',
  "proposed_date_of_birth" DATE,
  "proposed_guardian_first_name" TEXT,
  "proposed_guardian_last_name" TEXT,
  "proposed_relationship" "Relationship",
  "proposed_guardian_phone" TEXT,
  "proposed_guardian_email" TEXT,
  "reviewed_by" TEXT,
  "reviewed_at" TIMESTAMP(3),
  "review_note" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "parent_completion_requests_pkey" PRIMARY KEY ("id"),
  -- A proposal must propose something.
  CONSTRAINT "parent_completion_requests_proposes_something_check" CHECK (
    "proposed_date_of_birth" IS NOT NULL
    OR "proposed_guardian_first_name" IS NOT NULL
    OR "proposed_guardian_last_name" IS NOT NULL
    OR "proposed_relationship" IS NOT NULL
    OR "proposed_guardian_phone" IS NOT NULL
    OR "proposed_guardian_email" IS NOT NULL
  ),
  -- Reviewed rows carry who/when; pending rows carry neither.
  CONSTRAINT "parent_completion_requests_review_check" CHECK (
    ("status" = 'PENDING' AND "reviewed_by" IS NULL AND "reviewed_at" IS NULL)
    OR ("status" <> 'PENDING' AND "reviewed_by" IS NOT NULL AND "reviewed_at" IS NOT NULL)
  )
);
CREATE INDEX "parent_completion_requests_school_id_status_created_at_idx" ON "parent_completion_requests"("school_id", "status", "created_at");
CREATE INDEX "parent_completion_requests_school_id_student_id_status_idx" ON "parent_completion_requests"("school_id", "student_id", "status");
CREATE INDEX "parent_completion_requests_school_id_guardian_id_idx" ON "parent_completion_requests"("school_id", "guardian_id");
-- One live claim proposal per child: a second submission through any claim
-- link is refused while the first awaits review (the service checks first
-- for a friendly error; this index is the race-proof backstop).
CREATE UNIQUE INDEX "parent_completion_requests_one_pending_claim_per_student"
  ON "parent_completion_requests"("school_id", "student_id")
  WHERE "status" = 'PENDING' AND "source" = 'CLAIM_LINK';
ALTER TABLE "parent_completion_requests" ADD CONSTRAINT "parent_completion_requests_student_id_fkey"
  FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "parent_completion_requests" ADD CONSTRAINT "parent_completion_requests_guardian_id_fkey"
  FOREIGN KEY ("guardian_id") REFERENCES "guardians"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "parent_completion_requests" ADD CONSTRAINT "parent_completion_requests_claim_link_id_fkey"
  FOREIGN KEY ("claim_link_id") REFERENCES "student_claim_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "parent_completion_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "parent_completion_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "parent_completion_requests_tenant_isolation" ON "parent_completion_requests"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "parent_completion_requests" TO app_user;
