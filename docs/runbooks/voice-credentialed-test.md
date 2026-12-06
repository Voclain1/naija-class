# Voice: credentialed integration test (synthetic audio)

Why this exists: provider-side session termination (`VOICE_PROVIDER_HANGUP`) and the
`client_secrets` response shape were written from the documented design but could not be
checked against the provider's current docs or API from the build environment
(`docs/modules/assistant-voice.md` §8.1). Everything below must pass before the switch is
set to `on`. It changes nothing in governance: `ASSISTANT_VOICE_APPROVAL` stays `"pending"`,
no LIVE release is authorised, and the test uses a FICTIONAL school and **synthetic audio only**
(a generated or recorded phrase with no real person's voice or data).

Prerequisites: a non-production API, a FICTIONAL test school holding no student or guardian
records, a provider key set as `VOICE_OPENAI_API_KEY` (never pasted in chat), `VOICE_PROVIDER=openai`,
the platform admin has switched `assistant-voice` on for that school and the school owner has
accepted the current AI terms. Production refuses voice regardless.

1. **Read the three reference pages** the sprint named (the provider's realtime
   transcription, WebRTC and server-controls guides) and note any difference from
   `openai-voice.provider.ts`'s header comment. Record differences in the PR.
2. **Mint a session.** Sign in as staff, `POST /assistant/voice/sessions`. Expect `clientSecret`,
   `expiresAt` (under a minute), `connectUrl`. If the provider's reply shape differs, fix
   `openai-voice.provider.ts` and its spec first.
3. **Connect with synthetic audio.** Use a browser with a fake audio device
   (`chromium --use-fake-device-for-media-stream --use-file-for-fake-audio-capture=phrase.wav`)
   and the web app's voice panel. Confirm a final transcript arrives and runs one orchestrator turn.
4. **Find the call id.** Check where the provider returns it (usually the `Location` header of the
   SDP answer). The browser must report it with `POST …/sessions/:id/call { callId }`. Confirm the
   row's `provider_call_id` is set (`assistant_voice_sessions`, no audio stored).
5. **Test hangup.** With `VOICE_PROVIDER_HANGUP=on`, end the session (stop, idle timeout and
   maximum length, each once). Confirm the provider drops the call within seconds (the data
   channel closes, no more billed audio in the provider's usage view). If the endpoint is
   different, correct `endCall` and its spec; 404/410 count as already ended.
6. **Test a kill.** Withdraw the school's AI terms (or revoke the release) mid-session; the next
   turn must stop and the call must hang up.
7. **Check nothing leaked.** No transcript, reply or credential in logs, Sentry, or the database.

Record the outcome (pass/fail per step, date, who) in the PR. Only then set
`VOICE_PROVIDER_HANGUP=on` on the API. Without a pass, sessions still end server-side (the
credential expires, the speech endpoint refuses the token, the ledger closes the row); only the
provider-side drop is unconfirmed.
