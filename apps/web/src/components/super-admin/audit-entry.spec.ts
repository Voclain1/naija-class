import { describe, expect, it } from "vitest";

import { describeAuditEntry } from "./audit-entry";

const d = (action: string, metadata: Record<string, unknown> | null = null) => describeAuditEntry({ action, metadata });

describe("describeAuditEntry", () => {
  it("says what changed, in words", () => {
    expect(d("platform_admin.schools.set-ai-enabled", { from: false, to: true })).toBe("Turned AI on");
    expect(d("platform_admin.schools.set-ai-enabled", { from: true, to: true })).toBe("Confirmed AI is on");
    expect(d("platform_admin.schools.set-smart-import", { from: false, to: true })).toBe("Turned Smart Import on");
    expect(d("platform_admin.schools.set-feature", { key: "assistant-help", from: false, to: true })).toBe(
      "Turned Help assistant on",
    );
    expect(d("platform_admin.schools.set-feature", { key: "assistant-help", from: false, to: false })).toBe(
      "Confirmed Help assistant is off",
    );
    expect(d("platform_admin.schools.set-feature", { key: "retired-key", from: true, to: false })).toBe(
      "Turned retired-key off",
    );
    expect(d("platform_admin.schools.decide-sms-sender", { senderId: "DIVYSIXTH", from: "REQUESTED", to: "APPROVED" })).toBe(
      "Approved the SMS sender name DIVYSIXTH",
    );
    expect(d("platform_admin.schools.decide-sms-sender", { senderId: "DIVYSIXTH", from: "REQUESTED", to: "REJECTED" })).toBe(
      "Recorded that the SMS sender name DIVYSIXTH was not approved",
    );
    expect(d("platform_admin.schools.set-plan", { to: { plan: "GROWTH", studentCapOverride: null } })).toBe("Moved to the Growth plan");
    expect(d("platform_admin.schools.set-plan", { to: { plan: "ENTERPRISE", studentCapOverride: 3000 } })).toBe(
      "Moved to the Enterprise plan, with its own limit of 3,000 students",
    );
    expect(d("platform_admin.schools.set-ai-budget", { from: null, to: 750000 })).toBe("Set the AI budget to 750,000 tokens a month");
    expect(d("platform_admin.schools.set-ai-budget", { from: 750000, to: null })).toBe("Put the AI budget back to the platform default");
    expect(d("platform_admin.schools.suspend", { reason: "Unpaid" })).toBe("Suspended the school — “Unpaid”");
    expect(d("platform_admin.schools.delete", { studentCount: 1 })).toBe("Deleted the school and its 1 student");
    expect(d("platform_admin.owner-invitation.resend", { emailChanged: true })).toBe(
      "Sent a new owner invitation to a corrected address",
    );
    expect(d("platform_admin.schools.set-early-access", { from: null, to: "2026-10-07T00:00:00.000Z" })).toBe("Marked as early access");
    expect(
      d("platform_admin.schools.set-pioneer", {
        action: "mark",
        to: { pioneerGrantedAt: "2027-01-01T00:00:00.000Z", pioneerEndsAt: null },
        reason: null,
      }),
    ).toBe("Marked as pioneer");
    expect(
      d("platform_admin.schools.set-pioneer", {
        action: "mark",
        to: { pioneerGrantedAt: "2027-01-01T00:00:00.000Z", pioneerEndsAt: "2027-04-01T22:59:59.999Z" },
        reason: null,
      }),
    ).toContain("Marked as pioneer (until ");
    expect(d("platform_admin.schools.set-pioneer", { action: "end", reason: "Term finished" })).toBe(
      "Ended pioneer — “Term finished”",
    );
    expect(d("platform_admin.schools.set-pioneer", { action: "revoke", reason: "Marked in error" })).toBe(
      "Revoked pioneer — “Marked in error”",
    );
    // Manual grants read with the renamed label, including on old rows.
    expect(d("platform_admin.schools.set-feature", { key: "hr", from: false, to: true })).toBe(
      "Turned HR core (manual grant) on",
    );
  });

  it("copes with missing metadata", () => {
    expect(d("platform_admin.schools.suspend")).toBe("Suspended the school");
    expect(d("platform_admin.schools.delete")).toBe("Deleted the school");
  });

  it("shows an unknown action by its name rather than hiding it", () => {
    expect(d("platform_admin.something-new")).toBe("platform_admin.something-new");
  });
});
