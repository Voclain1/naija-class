# SchoolKit Assistant — frontend contract summary (for Codex), 2026-12-06

One page of what the web/mobile UI must honour. Types are in `@school-kit/types` (`packages/types/src/assistant/`);
details are in `assistant-insights.md` and `assistant-voice.md` §4 and §8.1. Nothing here switches anything on:
the orchestrator, voice and every provider hang-up feature stay off or approval-pending.

## Turn actions

`AssistantTurnAction` gains `{ kind: "insight"; insight: "finance" | "debtors" | "attendance" | "academic" | "exams"; termId: string | null }`.

- Render a read-only card that reads the **same endpoint the staff screen uses** (table in `assistant-insights.md`); a
  403 means "your account can't see this". Never show model-written figures: the card is where numbers live.
- **Unknown action kinds must be ignored** (the web store already skips `insight` until the card exists:
  `apps/web/src/lib/assistant/store.ts`).
- The reply text only quotes counts the tool returned. A count of 1–4 is shown by the server as "fewer than 5";
  a card must not try to recover it.

## Exam status (insight tool `exams`)

Counts are three separate things: **not started**, **currently sitting**, **submitted** (and the paper's candidate total).
Any one may be the string "fewer than 5". A paper with fewer than 5 candidates has no breakdown. Never label the sum
"attended" or "completed".

## Voice

- `GET /assistant/voice/capabilities` now carries `connection`: `"ephemeral-key"` (today's default) or
  `"server-mediated"`. Choose the connect path from it.
- `POST /assistant/voice/sessions` returns `credential: null` when `connection` is `"server-mediated"`.
  Then: build the offer and `POST /assistant/voice/sessions/:id/connect { sdp }` (strict: only `sdp`); the response is the
  provider's SDP answer; set it as the remote description. Do **not** send or store any call id: the server owns it.
- **`POST …/sessions/:id/call` no longer exists** (removed; it trusted a browser-supplied id). Error code `CALL_EXISTS`
  means this session already has its single call; start a new session instead of retrying.
- With `connection: "ephemeral-key"` the previous flow is unchanged (`credential.connectUrl`, `clientSecret` in memory only).
- Do not state that voice ends when a credential expires, or that a call was hung up: end the peer connection and the
  mic track locally, call `POST …/end`, and treat provider-side termination as best-effort and invisible to the user.
- A voice session still has no tools and no approval: a spoken "yes" is answered with "tap Approve on the card".

## Not for the UI

Hang-up queue state, `provider_call_id`, `hangup_*` columns and the school flag `voice_hangup_pending` are operator
facts. They are not in any response.
