-- Smart Attendance Phase 2 (2026-12-16): classroom QR + quick-roster
-- confirmation provenance.
--
-- 1. attendance_records.source records how the current mark was made.
--    Existing rows backfill to MANUAL_REGISTER (the column default does the
--    backfill in the same statement; every pre-existing mark was manual).
-- 2. classroom_confirmation_events is the append-only audit ledger for QR
--    and quick-roster confirmation attempts, mirroring presence_events:
--    runtime role may SELECT and INSERT only, never UPDATE; DELETE exists
--    solely for the privileged tenant purge once deletion has started.
--
-- Rollback: disable Smart Attendance capture and retain both the column and
-- the ledger. Never reverse this migration once confirmation events exist;
-- dropping the ledger would destroy the audit history it exists to keep.

-- CreateEnum
CREATE TYPE "AttendanceSource" AS ENUM ('MANUAL_REGISTER', 'STUDENT_QR', 'QUICK_ROSTER');

-- AlterTable (default backfills every existing row as MANUAL_REGISTER)
ALTER TABLE "attendance_records"
  ADD COLUMN "source" "AttendanceSource" NOT NULL DEFAULT 'MANUAL_REGISTER';

-- CreateTable
CREATE TABLE "classroom_confirmation_events" (
    "id" TEXT NOT NULL,
    "school_id" TEXT NOT NULL,
    "ordinal" BIGSERIAL NOT NULL,
    "student_id" TEXT,
    "class_arm_id" TEXT NOT NULL,
    "term_id" TEXT NOT NULL,
    "school_day" DATE NOT NULL,
    "source" "AttendanceSource" NOT NULL,
    "actor_id" TEXT NOT NULL,
    "card_id" TEXT,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "register_status" "AttendanceStatus",
    "idempotency_key" TEXT NOT NULL,
    "batch_id" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "classroom_confirmation_events_pkey" PRIMARY KEY ("school_id", "id")
);

-- CreateIndex
CREATE UNIQUE INDEX "classroom_confirmation_events_ordinal_key"
  ON "classroom_confirmation_events"("ordinal");
CREATE UNIQUE INDEX "classroom_confirmation_events_school_id_idempotency_key_key"
  ON "classroom_confirmation_events"("school_id", "idempotency_key");
CREATE INDEX "classroom_confirmation_events_arm_day_idx"
  ON "classroom_confirmation_events"("school_id", "class_arm_id", "school_day", "ordinal");
CREATE INDEX "classroom_confirmation_events_student_day_idx"
  ON "classroom_confirmation_events"("school_id", "student_id", "school_day", "ordinal");

-- Shape checks: the ledger only ever records QR / quick-roster attempts
-- (manual marks live in the register + audit log), a card id belongs to QR
-- scans alone, and a confirmed outcome always names its student.
ALTER TABLE "classroom_confirmation_events"
  ADD CONSTRAINT "classroom_confirmation_event_shape" CHECK (
    source IN ('STUDENT_QR', 'QUICK_ROSTER')
    AND outcome IN ('CONFIRMED', 'ALREADY_CONFIRMED', 'CONFLICT', 'REJECTED')
    AND (source <> 'STUDENT_QR' OR card_id IS NOT NULL)
    AND (source <> 'QUICK_ROSTER' OR card_id IS NULL)
    AND (outcome = 'REJECTED' OR student_id IS NOT NULL)
    AND (outcome <> 'REJECTED' OR reason IS NOT NULL)
  );

ALTER TABLE "classroom_confirmation_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "classroom_confirmation_events" FORCE ROW LEVEL SECURITY;
CREATE POLICY classroom_confirmation_events_read ON "classroom_confirmation_events" FOR SELECT
  USING (school_id = current_setting('app.current_school_id', true));
CREATE POLICY classroom_confirmation_events_append ON "classroom_confirmation_events" FOR INSERT
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
REVOKE UPDATE, DELETE, TRUNCATE ON "classroom_confirmation_events" FROM PUBLIC, app_user;
GRANT SELECT, INSERT ON "classroom_confirmation_events" TO app_user;
GRANT USAGE ON SEQUENCE "classroom_confirmation_events_ordinal_seq" TO app_user;

-- Tenant purge only, same pattern as presence_events: the privileged purge
-- marks deletion_started_at before deleting school rows; normal operation
-- stays append-only.
CREATE POLICY classroom_confirmation_events_tenant_purge ON "classroom_confirmation_events" FOR DELETE
  USING (school_id = current_setting('app.current_school_id', true)
    AND EXISTS (SELECT 1 FROM schools WHERE id = school_id AND deletion_started_at IS NOT NULL));
GRANT DELETE ON "classroom_confirmation_events" TO app_user;
