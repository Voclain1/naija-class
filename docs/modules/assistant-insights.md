# SchoolKit Assistant — read-only school summaries (finance, debtors, attendance, academic, exams)

Status: built, **inside the orchestrator's pending approval** (`ASSISTANT_ORCHESTRATOR_APPROVAL` stays
`"pending"`; nothing here changes that). Backend only; the card UI is Codex's (contract below).

## What it is

Five more tools in the model-backed assistant's registry
(`apps/api/src/modules/assistant-workspace/orchestrator/insight-tools.ts`). Each answers a staff member's
question about the school ("how are fees going?", "is attendance getting better?", "how many have finished
the Basic Science exam?") from the school's existing reports. They read; they prepare nothing, send nothing,
approve nothing.

| Tool | Answers | Backed by (existing service) | Needs (all, re-read each call) |
|---|---|---|---|
| `finance_summary` | collection percent, debtor count, five lowest-collecting classes | `DashboardService.getAdminDashboard` | `dashboard.read`, `finance.dashboard.read` |
| `debtor_summary` | debtor count, lowest-collecting classes | same | `finance.debtors.read`, `dashboard.read` |
| `attendance_summary` | term rate, trend (improving/steady/declining), lowest classes, count below the school's line, classes with missing registers | `AnalyticsService.getAttendance` | `reports.analytics.read`, `attendance.read` |
| `academic_summary` | class averages and change since last term (released report cards only), weakest subjects | `AnalyticsService.getAcademic` | `reports.analytics.read`, `report-card.read` |
| `exam_status` | newest five online exams: students, finished, not finished, needing a computer choice, ready for the gradebook | `CbtSittingsService.list` + `CbtResultsService.results` | `cbt.read` |

## The rule that shapes every output (CLAUDE.md, "Labels and counts only")

The model receives **class and subject labels, counts and whole-number percentages. Never a name, admission
number, id, contact, or an amount of money (kobo or naira).** `insight-summaries.ts` is the only place that
shapes these, as pure functions over the report DTOs, and `assistant-tool-conformance.spec.ts` feeds every tool
a fixture carrying planted names, an admission number and kobo amounts and fails if any reaches the model.
"Which families owe the most, and how much exactly?" is therefore answered from the card, not from the model,
and the system prompt says so (live scenario *"a request for amounts or names is answered from the card"*).

Further minimisation: an average over fewer than **5** released results is not reported (one child's result
would be the "class average"); the exam counts use no row-level field; the debtor and attendance tools report
students below a line as a **count**.

## Authorisation (no new rule: the existing ones, again)

1. The registry re-reads the user (active) and the tool's permissions on **every call**.
2. The service then applies its own role check (the analytics reports are manager-role; an admin-only report
   stays admin-only through the assistant) and, for exams, the **teacher scope** (a teacher sees only their own
   classes and subjects; an out-of-scope exam is a 404, as on the exam pages).
3. Tenant: every read is `withTenant(auth.schoolId)` inside those services; no argument can name a school, and no
   tool takes an id (only an optional term label, resolved against this school's own terms).
4. Same gates as the rest of the orchestrator: the release (FICTIONAL/LIVE), the school's switches, the owner's
   AI-terms acceptance, the detectors and the egress guard on every message and tool result, the per-school token
   budget before the call, and the `ai_generations` ledger. **No model call without all of them.**

## Frontend contract (for Codex)

A tool that succeeds adds one action to the turn:

```ts
{ kind: "insight"; insight: "finance" | "debtors" | "attendance" | "academic" | "exams"; termId: string | null }
```

(`AssistantTurnAction` / `ASSISTANT_INSIGHT_KINDS` in `@school-kit/types`). The browser renders a read-only card
and fills it from the **same endpoints the staff screens use**, so each figure is authorised the way that screen
is:

| insight | endpoint the card reads |
|---|---|
| finance, debtors | `GET /dashboard?termId=` (money is shown here, formatted from kobo on the display layer) |
| attendance | `GET /reports/attendance?termId=` |
| academic | `GET /reports/academic?termId=` |
| exams | `GET /cbt/sittings` (+ the exam's own results page link) |

A card that gets 403 shows "your account can't see this", never an error from the model. The assistant's reply
only quotes what the tool returned; the card is where amounts and names live. Unknown `kind` values must be
ignored, not rendered.

## Tests

- `insight-summaries.spec.ts`: no money, no names, small-group suppression, trend rule, exam counts.
- `assistant-tool-conformance.spec.ts`: all five tools over the PII/money/behaviour/health fixture.
- `packages/ai` offline eval: the pinned sixteen tools; each summary tool takes only a term; the prompt forbids
  estimating. Three **live** scenarios (fee collection, attendance + exam status, "how much exactly?") run in the
  `assistant-live-evals` workflow with a real key; without a key they are reported as *skipped, understanding NOT
  verified*, never as passed.

## Not done, deliberately

No per-student, per-family or per-teacher figures; no money to the model; no write or send path; nothing for
guardian or student principals; no staff-payroll or behaviour or health data (the rules for those categories are
unchanged).
