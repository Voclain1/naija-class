# SchoolKit Assistant fictional pilot runbook

Purpose: test deterministic, model and voice fully on fictional data while LIVE
blockers (counsel/NDPR, provider retention, terms/notices, live evals, AO-1)
are handled separately. This runbook never authorises a real school.

## Tenant choice — Demo test, not Virgo Fidelis

Use the fictional **Demo test** tenant after a records inventory. Do **not**
classify, seed or enable model/voice on `virgo-fidelis-school`: repo records
identify it as the real populated Virgo Fidelis Montessori School, distinct
from the near-empty `virgo` duplicate. Identify every tenant by slug + school
ID, never name alone. Preserve `virgo-fidelis-school` untouched.

Fictional-only criteria, verified outside the Assistant: students, guardians,
staff/test accounts, contacts, files, attendance, invoices/payments, results,
histories and backups are invented; guardian contacts are controlled sinks
(`@example.test`, non-routable numbers); reminders/payments/SMS/WhatsApp/email
cannot reach real families. Any real or uncertain record stops classification.

## Voice governance rule

While `ASSISTANT_VOICE_APPROVAL="pending"`, enforced production voice is
refused for LIVE schools. A FICTIONAL school may use voice only when FICTIONAL
release, owner terms, workspace/model-routing/voice switches, provider and
budgets all pass. Classification change switches model/voice off; reclassifying
to LIVE revokes a running voice session on the next guarded request.

## Operator steps (Voclain/platform admin, in order)

1. Read live state: tenant slug/ID, classification, switches Working/Not
   working, budgets, terms, `GET /platform-admin/ai-release` FICTIONAL status.
   Confirm no other school is FICTIONAL unintentionally.
2. Records inventory + outbound-sink check; save dated evidence reference.
3. Brief every tester in writing: fictional data only, never type/say real
   personal data, incident reporting route. Keep artefact + recipients.
4. Verify Anthropic/OpenAI orgs behind production keys: no training,
   retention, ZDR state, spend limits/alerts. Never paste keys.
5. Classify Demo test FICTIONAL with exact name + evidence reference. Do not
   seed a tenant that already holds records.
6. Set pilot caps (proposed): 500,000 tokens/month, 1,800 voice seconds/month.
   Built caps also apply: session ≤600s, idle 120s, concurrency 3/school,
   1/person, ≤6 reconnect credentials, 12,000 speech chars/session.
7. Switch deterministic workspace + only workflows under test; verify Working.
8. Record 3 FICTIONAL attestations (records-only, staff-briefed,
   provider-retention) with truthful evidence references; authorise FICTIONAL.
9. Owner accepts AI terms; switch model-routing on for Demo test only; verify
   every other school off.
10. Run acceptance matrix. Voice only after credentialed test + Nigerian
    English/Pidgin bake-off evidence; switch voice on for Demo test only.
11. Daily: budget/ledger, blockers/errors, incident log. Real data entered =
    revoke FICTIONAL release immediately and stop.

Kill switches: school switch off → school AI off → revoke FICTIONAL release →
`FEATURES_DISABLED` → `AI_ENABLED=false`. Rehearse on Demo test.

## Credentialed voice test (no secrets in chat/PR)

Non-production API, FICTIONAL school, synthetic audio only, server-side
`VOICE_PROVIDER=openai` + key. Verify: session mint (ephemeral ≤60s),
transcription-only (browser cannot widen), final transcript → one orchestrator
turn, spoken reply is server-written text, barge-in aborts turn+speech and
queues new utterance, mic-denied recovery, disconnect drop-to-text, hangup by
stop/idle/expiry/end-all, terms-withdraw/revoke kill, no transcript/reply/
credential in logs/Sentry/DB. Record per-step pass/fail, date, tester, commit.
Bake-off: regional Nigerian English, Pidgin code-switch, Nigerian names,
naira figures spoken, class arms, noisy office; score WER before en-NG change.

## Acceptance matrix

Owner/Admin/Bursar/Principal/Teacher on desktop + 360/390; guardian/student
no assistant access. Cover: panel continuity, lookup exact/misspelt, four
workflows prepare→preview→card approval, spoken/Pidgin consent approves
nothing, health/contacts/unreleased denied, cross-school denied, injection as
data, budget/rate-limit honesty, sign-out/school-switch clears conversation.
Voice devices: iOS Safari, low-end Android, 360×640, 390×844, keyboard open,
notice, mic denied, captions, barge-in, mute/end ≥44px, reconnect/drop,
speaker echo, noisy office. Record persona, tenant slug/ID, SHA, pass/fail,
sanitised evidence, rollback state. Hard stops: cross-tenant data, real data
in provider payload, external send to real recipient, unapproved write, raw
prompt logging, missing kill switch.

## Blocker tracker (real, not primary for fictional test)

| Blocker | Owner | Due | Evidence |
|---|---|---|---|
| Virgo doc conflict + stale runbook claims | Voclain + engineering | 2 Jan 2027 | This PR + decision |
| Demo records inventory/classification state | Voclain | Week 1 | Dated inventory |
| Tester briefing | Voclain | Week 1 | Artefact + recipients |
| Provider orgs/spend limits/real voice rates | Voclain | Week 1 | Console-check note |
| FICTIONAL attestations/authorisation | Voclain | Week 1 | Release console |
| Credentialed voice test | Engineering + Voclain | Week 1 non-prod | Per-step record |
| Nigerian English/Pidgin bake-off | Engineering | Week 1–2 | WER results |
| Counsel/NDPR, terms/privacy/parent notice (LIVE) | Counsel via Voclain | Week 2 conclusion | Written conclusion |
| Live evals ≥3 runs + AO-1 (LIVE) | Engineering + Voclain | Week 3 | Eval links on SHA |
| Device pass + insight UI | Engineering + Voclain phone | Week 3 | Matrix evidence |
| Budget/who-pays, ops alerts, incident route | Voclain | Before enable | Caps + alert check |

Slip rule: if counsel/parent notice is not written by end Week 2, January is
deterministic + fictional pilot only; no claim AI is live for real schools.
