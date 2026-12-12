-- SchoolKit Assistant voice: a durable queue for asking the speech provider to end a session's call, so the request
-- survives a process restart and is retried a bounded number of times (docs/modules/assistant-voice.md, "Provider-side
-- hangup"). Per-session columns hold the state; a flag on `schools` (which has no RLS) tells the recovery sweep which
-- schools have work, so the sweep never reads the RLS-protected session table across tenants and needs NO
-- SECURITY DEFINER function (the inventory count stays 23). Nothing here holds audio, text or credentials.
ALTER TABLE "assistant_voice_sessions"
  ADD COLUMN "hangup_state" TEXT NOT NULL DEFAULT 'NONE',
  ADD COLUMN "hangup_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "hangup_next_at" TIMESTAMP(3),
  ADD COLUMN "hangup_last_status" INTEGER,
  ADD COLUMN "hangup_finished_at" TIMESTAMP(3),
  ADD CONSTRAINT "assistant_voice_sessions_hangup_state_check" CHECK ("hangup_state" IN ('NONE', 'PENDING', 'DONE', 'FAILED'));
ALTER TABLE "schools" ADD COLUMN "voice_hangup_pending" BOOLEAN NOT NULL DEFAULT false;
