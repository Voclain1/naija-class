-- Legacy reminders queued through the campaign journal (2026-12-18,
-- docs/modules/reminder-campaigns.md).
--
-- POST /finance/debtors/remind no longer sends inside the request. It
-- journals planned sends as a reminder campaign (origin LEGACY_REMIND) and
-- the existing claim-before-send worker delivers them, so an UNKNOWN send
-- is never retried automatically on either path. The endpoint is not behind
-- the reminder-campaigns switch, which gates only the reviewed flow, so:
--
--   * origin distinguishes the two; existing rows are REVIEWED.
--   * proposal_id becomes nullable: a legacy campaign has no reviewed
--     proposal. The unique index stays (Postgres allows many NULLs).
--   * schools.reminder_work_pending lets the scheduled runner discover
--     schools with RUNNING campaigns. reminder_campaigns is FORCE RLS, so a
--     cross-tenant listing cannot read it without a SECURITY DEFINER
--     function (none is added); the flag on schools (no RLS) is set in the
--     queueing transaction and cleared by the runner when no campaign is
--     running, the same pattern as academic_work_pending.
--
-- Additive only. Rollback is turning the code back: origin/proposal_id/
-- reminder_work_pending are ignored by the previous build, and any campaign
-- still RUNNING at rollback would need the worker (or a manual halt) to
-- finish or stop it -- its journal rows stay readable either way.
ALTER TABLE "reminder_campaigns" ADD COLUMN "origin" TEXT NOT NULL DEFAULT 'REVIEWED';
ALTER TABLE "reminder_campaigns" ADD CONSTRAINT "reminder_campaigns_origin_check"
    CHECK ("origin" IN ('REVIEWED', 'LEGACY_REMIND'));
ALTER TABLE "reminder_campaigns" ALTER COLUMN "proposal_id" DROP NOT NULL;

ALTER TABLE "schools" ADD COLUMN "reminder_work_pending" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "schools_reminder_work_pending_idx" ON "schools" ("id") WHERE "reminder_work_pending";

-- The legacy dedupe check reads recent sends for a set of students.
CREATE INDEX "reminder_campaign_sends_school_student_created_idx"
    ON "reminder_campaign_sends" ("school_id", "student_id", "created_at");
