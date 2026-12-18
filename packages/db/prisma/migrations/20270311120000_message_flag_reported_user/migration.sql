-- Sprint 3 (#637): reported-person exclusion for flagged messages.
-- reported_user_id records whom a flag is about when identifiable at flag
-- time (sole staff author, named/sole-holder recipient, or the author of
-- a safeguarding-matched staff message; see inferReportedUserId). While a
-- thread is flagged, a reported owner/admin/Principal/Head Teacher/deputy
-- cannot see the thread, its flagged count or its safeguarding matches,
-- and cannot clear the flag. NULL when the reporter did not (and the flow
-- does not ask them to) name a person and inference is ambiguous — no
-- exclusion then, exactly today's behaviour. Plain id, no FK, like
-- flagged_by_id. Additive only; existing rows get NULL. No RLS change:
-- message_threads policies already scope by school_id.
ALTER TABLE "message_threads"
  ADD COLUMN "reported_user_id" TEXT;

CREATE INDEX "message_threads_reported_user_id_idx"
  ON "message_threads"("reported_user_id");
