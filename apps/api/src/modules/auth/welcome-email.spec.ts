import { describe, expect, it, vi } from "vitest";

import {
  deliverWelcomeEmail,
  welcomeEmailHtml,
  welcomeEmailSubject,
  type WelcomeEmailSender,
} from "./welcome-email";

// The welcome email sent the moment a school registers. Best-effort like
// the staff-invitation email (#625): every outcome resolves to a delivery
// status the caller can report honestly, never a thrown sign-up failure.
// Mocked sender only; no real email leaves this spec.

const PARAMS = {
  to: "ada@example.test",
  ownerFirstName: "Ada",
  schoolName: "Bright Star Academy",
  schoolId: "school-1",
  continueSetupUrl: "https://bright-star-academy.schoolkit.ng/staff/onboarding",
  guideUrl: "https://bright-star-academy.schoolkit.ng/staff/help/guide",
  signInUrl: "https://bright-star-academy.schoolkit.ng/staff/login",
};

function sender(
  outcome: Awaited<ReturnType<WelcomeEmailSender["sendWithOutcome"]>>,
  isConfigured = true,
): WelcomeEmailSender {
  return {
    isConfigured,
    sendWithOutcome: vi.fn(async () => outcome),
  };
}

describe("deliverWelcomeEmail", () => {
  it("reports ACCEPTED and sends the brief setup guide to the owner", async () => {
    const email = sender({ status: "ACCEPTED", providerRef: "msg-1" });
    await expect(deliverWelcomeEmail(email, PARAMS)).resolves.toBe("ACCEPTED");
    const call = vi.mocked(email.sendWithOutcome).mock.calls[0]![0];
    expect(call.to).toBe(PARAMS.to);
    expect(call.purpose).toBe("school-welcome");
    // SchoolKit's own mail to the school: no "<school> via SchoolKit" From.
    expect(call.schoolName).toBeUndefined();
    expect(call.subject).toBe("Welcome to SchoolKit — Bright Star Academy is registered");
    expect(call.html).toContain("Hello Ada,");
    expect(call.html).toContain("Answer the welcome questions");
    expect(call.html).toContain("Add your students");
    expect(call.html).toContain("Set your school fees");
    expect(call.html).toContain("Invite your teachers and office staff");
    expect(call.html).toContain(PARAMS.continueSetupUrl);
    expect(call.html).toContain(PARAMS.guideUrl);
    expect(call.html).toContain(PARAMS.signInUrl);
    // The sign-in email is named, so the owner knows which address to use.
    expect(call.html).toContain("ada@example.test");
    expect(call.html).toContain("hello@schoolkit.ng");
  });

  it("is idempotent per school: the same school always sends under one key", async () => {
    const email = sender({ status: "ACCEPTED", providerRef: "msg-1" });
    await deliverWelcomeEmail(email, PARAMS);
    await deliverWelcomeEmail(email, PARAMS);
    const keys = vi
      .mocked(email.sendWithOutcome)
      .mock.calls.map((c) => c[0].idempotencyKey);
    expect(keys).toEqual(["school-welcome-school-1", "school-welcome-school-1"]);
  });

  it("reports REJECTED when the provider refuses", async () => {
    const email = sender({ status: "REJECTED", reason: "PROVIDER_VALIDATION_ERROR" });
    await expect(deliverWelcomeEmail(email, PARAMS)).resolves.toBe("REJECTED");
  });

  it("reports UNKNOWN when delivery is uncertain", async () => {
    const email = sender({ status: "UNKNOWN", reason: "PROVIDER_NO_ANSWER" });
    await expect(deliverWelcomeEmail(email, PARAMS)).resolves.toBe("UNKNOWN");
  });

  it("reports NOT_CONFIGURED without calling the provider when email is unconfigured", async () => {
    const email = sender({ status: "ACCEPTED", providerRef: null }, false);
    await expect(deliverWelcomeEmail(email, PARAMS)).resolves.toBe("NOT_CONFIGURED");
    expect(email.sendWithOutcome).not.toHaveBeenCalled();
    await expect(deliverWelcomeEmail(null, PARAMS)).resolves.toBe("NOT_CONFIGURED");
    await expect(deliverWelcomeEmail(undefined, PARAMS)).resolves.toBe("NOT_CONFIGURED");
  });

  it("never throws: a sender failure resolves UNKNOWN so the sign-up stands", async () => {
    const email: WelcomeEmailSender = {
      isConfigured: true,
      sendWithOutcome: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    await expect(deliverWelcomeEmail(email, PARAMS)).resolves.toBe("UNKNOWN");
  });

  it("escapes owner and school names in the email body", () => {
    const html = welcomeEmailHtml({
      ownerFirstName: "<script>",
      schoolName: "A & B <Academy>",
      signInEmail: PARAMS.to,
      continueSetupUrl: PARAMS.continueSetupUrl,
      guideUrl: PARAMS.guideUrl,
      signInUrl: PARAMS.signInUrl,
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("A &amp; B &lt;Academy&gt;");
    expect(welcomeEmailSubject("Bright Star Academy")).toBe(
      "Welcome to SchoolKit — Bright Star Academy is registered",
    );
  });
});
