import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  deliverStaffInvitationEmail,
  invitationRoleLabel,
  type InvitationEmailSender,
} from "./invitation-email";

// #625 — staff invitation email is best-effort: every outcome resolves to a
// delivery status the UI can report, never a thrown invitation failure.
// Mocked sender only; no real email leaves this spec.

const PARAMS = {
  to: "invitee@example.test",
  firstName: "Iva",
  schoolName: "Demo Test Academy",
  roleKey: "teacher",
  acceptUrl: "https://demo-test.schoolkit.ng/staff/invitations/secret-token",
  invitationId: "inv-1",
};

function sender(
  outcome: Awaited<ReturnType<InvitationEmailSender["sendWithOutcome"]>>,
  isConfigured = true,
): InvitationEmailSender {
  return {
    isConfigured,
    sendWithOutcome: vi.fn(async () => outcome),
  };
}

describe("deliverStaffInvitationEmail (#625)", () => {
  it("reports ACCEPTED and sends the accept link with the real role named", async () => {
    const email = sender({ status: "ACCEPTED", providerRef: "msg-1" });
    await expect(deliverStaffInvitationEmail(email, PARAMS)).resolves.toBe("ACCEPTED");
    const call = vi.mocked(email.sendWithOutcome).mock.calls[0]![0];
    expect(call.to).toBe(PARAMS.to);
    expect(call.purpose).toBe("staff-invitation");
    expect(call.idempotencyKey).toBe("staff-invitation-inv-1");
    expect(call.html).toContain(PARAMS.acceptUrl);
    expect(call.html).toContain("as a teacher");
    expect(call.subject).toContain("Demo Test Academy");
  });

  it("reports REJECTED when the provider refuses", async () => {
    const email = sender({ status: "REJECTED", reason: "PROVIDER_VALIDATION_ERROR" });
    await expect(deliverStaffInvitationEmail(email, PARAMS)).resolves.toBe("REJECTED");
  });

  it("reports UNKNOWN when delivery is uncertain", async () => {
    const email = sender({ status: "UNKNOWN", reason: "PROVIDER_NO_ANSWER" });
    await expect(deliverStaffInvitationEmail(email, PARAMS)).resolves.toBe("UNKNOWN");
  });

  it("reports NOT_CONFIGURED without calling the provider when email is unconfigured", async () => {
    const email = sender({ status: "ACCEPTED", providerRef: null }, false);
    await expect(deliverStaffInvitationEmail(email, PARAMS)).resolves.toBe("NOT_CONFIGURED");
    expect(email.sendWithOutcome).not.toHaveBeenCalled();
    await expect(deliverStaffInvitationEmail(null, PARAMS)).resolves.toBe("NOT_CONFIGURED");
  });

  it("never throws: a sender failure resolves UNKNOWN so the invitation stands", async () => {
    const email: InvitationEmailSender = {
      isConfigured: true,
      sendWithOutcome: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    await expect(deliverStaffInvitationEmail(email, PARAMS)).resolves.toBe("UNKNOWN");
  });

  it("reports REJECTED and sends nothing when the invitation has no email", async () => {
    const email = sender({ status: "ACCEPTED", providerRef: null });
    await expect(
      deliverStaffInvitationEmail(email, { ...PARAMS, to: null }),
    ).resolves.toBe("REJECTED");
    expect(email.sendWithOutcome).not.toHaveBeenCalled();
  });

  it("escapes school and invitee names in the email body", async () => {
    const email = sender({ status: "ACCEPTED", providerRef: null });
    await deliverStaffInvitationEmail(email, {
      ...PARAMS,
      firstName: "<script>",
      schoolName: "A & B <Academy>",
    });
    const call = vi.mocked(email.sendWithOutcome).mock.calls[0]![0];
    expect(call.html).not.toContain("<script>");
    expect(call.html).toContain("A &amp; B &lt;Academy&gt;");
  });

  it("names every invitable role, not always teacher", () => {
    expect(invitationRoleLabel("admin")).toBe("an administrator");
    expect(invitationRoleLabel("bursar")).toBe("the bursar");
    expect(invitationRoleLabel("health_officer")).toBe("the health officer");
    expect(invitationRoleLabel("unknown-role")).toBe("a staff member");
  });

  it("users.service no longer logs the token-bearing accept URL", () => {
    const source = readFileSync(join(__dirname, "users.service.ts"), "utf8");
    expect(source).not.toContain("[INVITATION]");
    expect(source).not.toMatch(/logger\.\w+\([^)]*acceptUrl/);
  });
});
