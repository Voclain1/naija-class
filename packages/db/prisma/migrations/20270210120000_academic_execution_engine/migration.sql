-- Durable execution of academic changes (docs/modules/academic-execution.md).
-- An operation can run in the background: it is queued, optionally STAGES its
-- work into a side table in many short transactions (nothing live changes), and
-- then COMMITS in one short transaction under the school's exclusive lock. State,
-- progress, attempts, the lease, the resume cursor and any failure are rows, so a
-- restart resumes and a failure is a durable record.

ALTER TABLE "academic_change_operations"
  ADD COLUMN "execution_mode" TEXT NOT NULL DEFAULT 'SYNC',
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "max_attempts" INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN "next_attempt_at" TIMESTAMP(3),
  ADD COLUMN "lease_owner" TEXT,
  ADD COLUMN "lease_expires_at" TIMESTAMP(3),
  ADD COLUMN "heartbeat_at" TIMESTAMP(3),
  ADD COLUMN "cancel_requested_at" TIMESTAMP(3),
  ADD COLUMN "cancelled_at" TIMESTAMP(3),
  ADD COLUMN "stage_cursor" JSONB,
  ADD COLUMN "failure" JSONB;

ALTER TABLE "academic_change_operations"
  ADD CONSTRAINT "academic_change_operations_execution_mode_check" CHECK ("execution_mode" IN ('SYNC', 'ASYNC')),
  ADD CONSTRAINT "academic_change_operations_attempts_check" CHECK ("attempts" >= 0 AND "max_attempts" BETWEEN 1 AND 10);

CREATE INDEX "academic_change_operations_open_idx"
  ON "academic_change_operations" ("school_id", "status", "next_attempt_at")
  WHERE "status" IN ('QUEUED', 'STAGING', 'READY', 'COMMITTING');

-- Staged work: computed ahead of the commit, invisible to every reader of live data.
CREATE TABLE "academic_change_staged_rows" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "operation_id" TEXT NOT NULL,
  "bucket" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "academic_change_staged_rows_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "academic_change_staged_rows_op_bucket_key_key"
  ON "academic_change_staged_rows" ("operation_id", "bucket", "key");
CREATE INDEX "academic_change_staged_rows_school_id_operation_id_idx"
  ON "academic_change_staged_rows" ("school_id", "operation_id");
ALTER TABLE "academic_change_staged_rows" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "academic_change_staged_rows" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "academic_change_staged_rows"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

-- Which schools have background academic work, so the recovery sweep reads a
-- handful of rows rather than every school. Operator status about the tenancy
-- (schools has no RLS); holds no academic data.
ALTER TABLE "schools" ADD COLUMN "academic_work_pending" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "schools_academic_work_pending_idx" ON "schools" ("id") WHERE "academic_work_pending";
