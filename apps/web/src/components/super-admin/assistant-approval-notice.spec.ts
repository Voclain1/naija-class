import { describe, expect, it } from "vitest";

import { assistantApprovalNotice } from "./assistant-approval-notice";

// PR #559: the Super Admin explanation must match the AI governance release
// model — `approval` is the release for the school's data scope, and the
// owner's allowlist approval of the prompt is a LIVE-only gate within it.

describe("assistantApprovalNotice", () => {
  it("says nothing once the release for the school's data is authorised", () => {
    expect(assistantApprovalNotice({ approval: "approved", dataClassification: "LIVE" })).toBeNull();
    expect(assistantApprovalNotice({ approval: "approved", dataClassification: "FICTIONAL" })).toBeNull();
  });

  it("names the live-data release, not a permission error, and cannot be overridden by the switch", () => {
    const notice = assistantApprovalNotice({ approval: "pending", dataClassification: "LIVE" });
    expect(notice).toContain("AI release for live school data is not authorised");
    expect(notice).toContain("not a Super Admin permission error");
    expect(notice).toContain("turning on the school switch cannot override it");
    // The LIVE release includes the owner's allowlist approval of the prompt.
    expect(notice).toContain("owner's approval of the AI prompt");
    expect(notice).toContain("owner's AI terms");
  });

  it("names the fictional pilot release without implying the live-only prompt approval applies", () => {
    const notice = assistantApprovalNotice({ approval: "pending", dataClassification: "FICTIONAL" });
    expect(notice).toContain("AI release for fictional (pilot) school data is not authorised");
    expect(notice).not.toContain("approval of the AI prompt");
    expect(notice).toContain("owner's AI terms");
  });

  it("does not promise the panel or non-model workflows are working", () => {
    const notice = assistantApprovalNotice({ approval: "pending", dataClassification: "LIVE" });
    expect(notice).toContain("have their own switches and blockers above");
    expect(notice).not.toContain("can still be tested");
  });
});
