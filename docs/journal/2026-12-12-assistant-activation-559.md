# 2026-12-12 — Assistant activation explanation (PR #559 reconciliation)

Scoped handoff for PR #559 (`fix/assistant-activation-clear-approval-message`),
reconciled against main `f23d7b0243c5b8ec26f2a6409458692b877115d6` under the
parallel development protocol. Display text only; no AI activation, no
approval, privacy, tenant-isolation, budget or authorization change.

- The original PR text named a single "model-routing approval". Since
  2026-11-22 `aiUnderstanding.approval` is the AI release for the school's
  data scope (FICTIONAL or LIVE); the owner's allowlist approval of the
  `assistant-orchestrator` prompt (`allowlistApproval`) is a LIVE-only check
  inside that release, and the owner's AI terms are a separate gate.
- The reconciled notice therefore names the unauthorised release for the
  school's data scope, says it is a release safeguard rather than a Super
  Admin permission error, says the school switch cannot override it, and
  points at the server-provided row blockers and facts for the other gates.
  It no longer promises the panel/non-model workflows can be tested; they
  keep their own switches and blockers.
- Pure notice logic lives in `assistant-approval-notice.ts` beside the
  component, with `assistant-approval-notice.spec.ts` covering authorised,
  LIVE-pending and FICTIONAL-pending states (apps/web Vitest is pure-logic
  only; no DOM harness).
- Everything main added since the PR base is preserved: the fictional-data
  classification review, `AssistantReleaseConsole`, `allowlistApproval`,
  `dataClassification` and `termsAccepted` facts.
