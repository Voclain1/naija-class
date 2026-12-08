# Voice: credentialed integration test (synthetic audio)

Why this exists: provider-side session termination (`VOICE_PROVIDER_HANGUP`) and the
`client_secrets` response shape were written from the documented design but could not be
checked against the provider's current docs or API from the build environment
(`docs/modules/assistant-voice.md` §8.1). Everything below must pass before the switch is
set to `on`. It changes nothing in governance: `ASSISTANT_VOICE_APPROVAL` stays `"pending"`,
no LIVE release is authorised, and the test uses a FICTIONAL school and **synthetic audio only**
(a generated or recorded phrase with no real person's voice or data).

Prerequisites (the ephemeral-key path needs none of the mediated flags and claims no hang-up): a non-production API, a FICTIONAL test school holding no student or guardian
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
4. **Server-mediated call.** Set `VOICE_PROVIDER_HANGUP=on` and `VOICE_SERVER_MEDIATED=on` on the NON-PRODUCTION
   API. Start a session (expect `credential: null`), then have the browser POST its SDP offer to `…/connect`. Confirm:
   (a) the provider accepted a multipart `sdp` + `session` and returned an SDP answer; (b) a `Location` header carried
   the call id, which is now in `assistant_voice_sessions.provider_call_id`; (c) the call really is transcription-only
   (try a `session.update` from the browser and show it cannot widen anything, and that no key reached the browser).
   If the provider's shape differs, correct `createCall` and its spec first.
5. **Test hangup.** End the session by each route (stop, idle, expiry, platform end-all). Confirm the row goes
   `PENDING` then `DONE`, the provider drops the call within seconds, and the provider's usage shows no further billed
   audio. Then block the provider's hang-up path (wrong base URL) and confirm retries, then `FAILED` after 5 attempts
   with a Sentry message; kill the API process between claim and record and confirm the next process finishes it.
6. **Test a kill.** Withdraw the school's AI terms (or revoke the release) mid-session; the next
   turn must stop and the call must hang up.
7. **Check nothing leaked.** No transcript, reply or credential in logs, Sentry, or the database.

Record the outcome (pass/fail per step, date, who) in the PR. Only then set
`VOICE_PROVIDER_HANGUP=on` on the API. Without a pass, sessions still end server-side (the
credential expires, the speech endpoint refuses the token, the ledger closes the row); only the
provider-side drop is unconfirmed.
