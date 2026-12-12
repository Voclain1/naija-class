-- SchoolKit Assistant voice: marks the moment the server starts creating a session's one provider call (server-mediated
-- connection), so a second concurrent connect is refused before it reaches the provider. A timestamp only.
ALTER TABLE "assistant_voice_sessions" ADD COLUMN "connecting_at" TIMESTAMP(3);
