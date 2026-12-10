import { describe, expect, it } from "vitest";
import { voiceReadinessCopy } from "./voice-readiness";

describe("voice readiness guidance", () => {
  it("gives owners actions without exposing configuration details", () => {
    expect(voiceReadinessCopy(["APPROVAL_PENDING", "PROVIDER_NOT_CONFIGURED", "VOICE_BUDGET_EXHAUSTED"], true, false))
      .toContain("Contact SchoolKit about voice approval.");
  });

  it("does not disclose platform blockers to staff", () => {
    expect(voiceReadinessCopy(["PROVIDER_NOT_CONFIGURED"], false, false))
      .toBe("Voice is unavailable for this school. Ask your school owner about access, or continue in text chat.");
  });

  it("explains device support to any user", () => {
    expect(voiceReadinessCopy([], false, true)).toContain("microphone and voice-call support");
  });
});
