-- SchoolKit Assistant voice: the speech provider's own id for a session's call, reported by the browser
-- after it connects, so the server can ask the provider to end that call when the session ends for any
-- reason (docs/modules/assistant-voice.md, "Provider-side hangup"). An opaque id only: no audio, no
-- transcript, no credential. Nullable: older sessions, and sessions whose browser never reported one.
-- No new policy: the table's FORCE RLS tenant_isolation policy already covers every column.
ALTER TABLE "assistant_voice_sessions" ADD COLUMN "provider_call_id" TEXT;
