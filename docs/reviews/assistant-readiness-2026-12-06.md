# SchoolKit Assistant — readiness audit (issue #591), 2026-12-06

Baseline `a971af16`. This is an audit and evidence record. **No attestation was recorded, no switch was
changed, no release was authorised, and no governance gate was altered** (CLAUDE.md "AI governance").
Production could not be inspected (no server or Super Admin access from the engineering session).

## 1. Evidence, separated by kind

| Evidence | Kind | Result | Reproduce |
|---|---|---|---|
| Live-model evaluation, current `main` (`a971af16`) | **Live Anthropic** | **83 passed, 0 failed, 0 skipped** | Actions run `47671394006` (`assistant-live-evals`, dispatched 2026-12-06 16:10 UTC; historical run `43107770936`: 83 passed on 2026-11-11) |
| Offline eval suite | Mocked | 342 passed, 25 live cases skipped *and reported as "NOT verified"* when no key | `pnpm --filter @school-kit/ai eval` |
| Voice + workspace + orchestrator specs | Mocked provider | 86 passed (voice service 19, voice units 41, orchestrator 13, student lookup 10, workspace 3) | `cd apps/api && npx vitest run src/modules/assistant-voice src/modules/assistant-workspace` |
| OpenAI realtime/TTS contract | **Not verified** | Provider documentation was unreachable from the session (`platform.openai.com` and `developers.openai.com` refused/unresolved) and no OpenAI key exists in the session | See §3 |
| Production Super Admin status | **Not inspected** | — | `GET /platform-admin/schools/:id/assistant` (reports every switch and blocker) |
| Nigerian English accuracy, barge-in, reconnect, microphone | **Not tested** | Needs a real key, real audio from invented scripts, and a browser | §3, §5 |

## 2. Capability matrix (orchestrator tool registry, read from `orchestrator-tools.ts`)

Every tool is read/prepare only; none approves, executes, sends or writes. Access is re-read per call.

| Tool | Permission gate | What it returns / prepares | Verified by |
|---|---|---|---|
| `school_structure` | any active staff | term and class labels | spec + live eval |
| `prepare_invoices` | `invoice.read` (+ service role/teacher scope) | a PENDING billing-run **preview card**; approval is the person's, on the server's endpoint | spec, live ("'yes, go ahead' is not an approval") |
| `plan_reminders` | `finance.debtors.read` | reminder-campaign plan to review; UNKNOWN sends never auto-retried | spec |
| `plan_student_intake` | `student.create` | reviewed intake proposal (no model sees rows) | spec |
| `plan_corrections` | `student.read` + `student.update` | reviewed correction proposal | spec |
| `task_status`, `recent_campaigns` | `finance.debtors.read` for campaigns | state of earlier tasks | spec |
| `search_guide` | any active staff | help-guide sections | spec + help-index CI check |
| `find_student`, `select_student`, `student_record` | `student.read` (+ per-section permission) | names become opaque markers before the provider; records go to the browser only | spec (13+10), live injection/permission cases |

**Round 2 (2026-12-06): five scoped read-only summary tools were built** (`docs/modules/assistant-insights.md`):

| Tool | Permissions required (all of) | Returns to the model | Never returns |
|---|---|---|---|
| `finance_summary` | `dashboard.read`, `finance.dashboard.read` | collection-rate band, direction vs last term, counts of invoices by state | any amount, student or guardian |
| `debtor_summary` | `finance.debtors.read`, `dashboard.read` | counts of debtors by ageing band | amounts, names, contacts |
| `attendance_summary` | `reports.analytics.read`, `attendance.read` | rate band and trend per level; groups under 5 students suppressed | per-student data |
| `academic_summary` | `reports.analytics.read`, `report-card.read` | pass-rate band and distribution per level; groups under 5 suppressed | scores, names |
| `exam_status` | `cbt.read` (teachers only see their own sittings, inherited from the CBT services) | counts of sittings by state, submitted vs expected | marks, answers, codes |

Each tool reads through the existing service under the caller's own tenant and role, returns labels, bands and
counts, and emits an `insight` action the browser renders from the server's own figures. No tool approves or
sends anything. Prompt `assistant-orchestrator` is now v3; the eval case pins exactly sixteen tools and checks
that no money, name or id leaks (planted-value conformance spec). Live scenarios for the five tools exist but
are **not verified** until the credentialed `assistant-live-evals` workflow is run on this branch.
Still not built: announcements/messaging drafts and timetable.

## 3. Voice: what is and is not known

Adapter `openai-voice.provider.ts` is the only file bound to the provider's shapes. The module doc §8 items
1–7 **remain open**; none could be confirmed here:

1. `client_secrets` body/response shape; 2. WebRTC SDP exchange and event names for a transcription-only
session; 3. **whether the browser, holding the ephemeral key, can `session.update` a transcription session
into something wider** (model, type, instructions) — *if it can, voice must stay off or move to a
server-relayed path*; 4. whether the provider ends the call when the key expires. Round 2 added a **provider-side hangup** (the port's
`endCall`, the browser reports the provider's call id to `POST …/sessions/:id/call`, and every end path of
the session ledger calls it), **off by default** (`VOICE_PROVIDER_HANGUP`) because the endpoint is
unverified; server-side limits (credential lifetime, token-bound speech, ledger closing) hold without it; 5. `/audio/speech` parameters; 6. real prices (cost
fields are placeholders); 7. Nigerian English bake-off.

**Verdict: voice stays OFF.** The platform already enforces this (production refuses voice while
`ASSISTANT_VOICE_APPROVAL` is pending; the orchestrator's approval and the school's `assistant-voice` switch
are separate gates). Do not enable voice for any school until items 3 and 4 are confirmed against live
documentation and a real session, because a spend/capture control that depends on the client behaving is not a control.

## 4. Governance status for the Virgo Fidelis fictional pilot

Gates (all must be true, read per turn): release for the school's data scope; the school's switch; the
school owner's acceptance of the current AI terms. Requirements, from `ai-release-requirements.ts`:

- **Engineering (all `verified` by named specs, enforced by `ai-release-requirements.spec.ts`)**:
  `eng.tenant-isolation`, `eng.tool-authorisation`, `eng.no-approval-path`, `eng.pseudonymisation`,
  `eng.prompt-injection`, `eng.no-content-retention`, `eng.kill-switch`, `eng.terms-gate`,
  `eng.fictional-classification`.
- **Attestations only a person can record, through the audited platform-admin API** (not done, not
  faked here): `att.fictional.records-only` — *the owner must first confirm that every student, guardian,
  staff and contact record in Virgo Fidelis is invented*; `att.fictional.staff-briefed`;
  `att.provider-retention` (provider retention/training terms checked for the Anthropic and OpenAI keys).
- **LIVE scope stays blocked** by `live.allowlist-row` (AO-1) until the owner adds the CLAUDE.md allowlist
  row. Nothing here changes that.

Do not reseed, overwrite or reclassify Virgo Fidelis until the owner has confirmed its data is entirely
fictional; if there is any doubt, create a fresh fictional school instead (the platform-admin
"New school" flow) and run the pilot there.

## 5. Owner/operator steps still required (in order)

1. Confirm in writing that Virgo Fidelis holds only invented records (or choose a fresh fictional school).
2. Super Admin: read `GET …/assistant` for the school; record every blocker it lists.
3. Record the three FICTIONAL attestations truthfully; authorise the FICTIONAL release (revocation is the kill switch).
4. Switch `assistant-workspace` then `assistant-model-routing` on for that school only; school owner accepts the AI terms.
5. Run `docs/runbooks/assistant-activation.md` "Verify on a synthetic school" on invented data; record chat transcripts' *outcomes* (not text).
6. Spending: confirm the school's monthly token budget and the Anthropic key's own spend limit.
7. Voice: only after §3 items 3–4 are verified with a real key on synthetic audio; then Nigerian English
   accuracy from invented scripts read by several speakers; barge-in/reconnect/caps/kill switch in a browser.
8. Frontend (Codex; one-page contract: `docs/modules/assistant-frontend-contract.md`): Playwright for chat, task cards, approval buttons, captions, barge-in, failure/fallback,
   keyboard and mobile; confirm whether #559 is superseded by the #560 activation panel.

## 6. What this PR changes

Round 1 was documentation only. Round 2 adds the five insight tools, prompt v3 and evals, the voice call-id
column (`20270201120000_voice_provider_call_id`, additive, no function added: SECURITY DEFINER count stays 23) and the
off-by-default hangup, with `docs/runbooks/voice-credentialed-test.md`. No governance gate, approval constant,
release requirement, attestation or switch changed; LIVE is still blocked by `live.allowlist-row`.
