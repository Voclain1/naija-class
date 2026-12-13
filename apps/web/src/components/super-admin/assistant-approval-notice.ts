import type { PlatformAdminAssistantStatusDto } from "@school-kit/types";

// Why AI understanding cannot be activated, in words a Super Admin can act
// on (PR #559, reconciled against the AI governance release model in
// docs/modules/assistant-ai-governance.md).
//
// `approval` is the AI release for this school's data scope (FICTIONAL or
// LIVE), not a single "model-routing approval": the LIVE release includes
// the owner's allowlist row for the assistant-orchestrator prompt
// (`allowlistApproval`, required by LIVE only) among its other checks and
// attestations. Naming only model routing would misstate the blocker for a
// fictional pilot school and understate it for a live school, so the notice
// names the release and points at the server-provided blockers/facts for the
// remaining gates. This is display text only: it activates nothing and the
// server still refuses the switch in production while the release for the
// school's data scope is not authorised.

type AiUnderstandingApproval = Pick<
  PlatformAdminAssistantStatusDto["aiUnderstanding"],
  "approval" | "dataClassification"
>;

export function assistantApprovalNotice(aiUnderstanding: AiUnderstandingApproval): string | null {
  if (aiUnderstanding.approval === "approved") return null;
  const scope = aiUnderstanding.dataClassification === "FICTIONAL" ? "fictional (pilot)" : "live";
  const otherGates =
    aiUnderstanding.dataClassification === "FICTIONAL"
      ? "the owner's AI terms"
      : "the owner's approval of the AI prompt and the owner's AI terms";
  return (
    `AI understanding cannot be activated in production yet: the AI release for ${scope} school data ` +
    `is not authorised. This is a release safeguard, not a Super Admin permission error, and turning ` +
    `on the school switch cannot override it. The blockers on the AI understanding row and the facts ` +
    `below name the other gates, including ${otherGates}. The Assistant panel and its non-model ` +
    `workflows have their own switches and blockers above.`
  );
}
