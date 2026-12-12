import type { VoiceBlocker } from "@school-kit/types";

export function voiceReadinessCopy(blockers: readonly VoiceBlocker[], canManage: boolean, unsupported: boolean): string {
  if (unsupported) return "Voice is unavailable in this browser. Use a browser with microphone and voice-call support, or continue in text chat.";
  if (!canManage) {
    return blockers.length
      ? "Voice is unavailable for this school. Ask your school owner about access, or continue in text chat."
      : "Voice is unavailable. You can continue in text chat.";
  }
  const reasons: string[] = [];
  if (blockers.includes("APPROVAL_PENDING")) reasons.push("Contact SchoolKit about voice approval.");
  if (blockers.includes("SWITCH_OFF") || blockers.includes("WORKSPACE_OFF")) reasons.push("Review the school’s Assistant and voice availability.");
  if (blockers.includes("MODEL_ROUTING_UNAVAILABLE") || blockers.includes("PROVIDER_NOT_CONFIGURED")) reasons.push("Ask SchoolKit to review voice service readiness.");
  if (blockers.includes("VOICE_BUDGET_EXHAUSTED") || blockers.includes("AI_BUDGET_EXHAUSTED")) reasons.push("Review the school’s AI and voice allowances.");
  return ["Voice is unavailable.", ...reasons, "You can continue in text chat."].join(" ");
}
