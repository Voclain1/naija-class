import { SCHOOLKIT_SUPPORT, type WelcomeEmailDelivery } from "@school-kit/types";

// The welcome email a school gets the moment it registers (owner's request,
// 2026-12-21): brief, plain words, the setup steps in order, and where to
// get help. It goes out from AuthService.signupOwner as soon as the school
// and owner rows commit — before the welcome questions, not after them — so
// an owner who stops halfway still has the way back in their inbox.
//
// Best-effort, like the staff-invitation email (#625): the account already
// exists when this runs, so a delivery failure must never roll it back or
// fail the sign-up. The outcome is returned to the caller
// (SignupOwnerResponse.welcomeEmailDelivery) so nothing claims "sent" that
// the provider did not accept.
//
// Idempotent by construction, twice over:
//   1. Sign-up itself is one-shot — the same email or phone registering
//      again is refused (EMAIL_TAKEN / PHONE_TAKEN) before any row is
//      created, so a retry or double-submit never reaches this send again.
//   2. The provider idempotency key is the school id, so even a replayed
//      send for the same school is one email at Resend, not two.
//
// No schoolName on the From line: this is SchoolKit's own mail to the school
// (see EmailService.send), not the school speaking to its parents.

export interface WelcomeEmailSender {
  readonly isConfigured: boolean;
  sendWithOutcome(params: {
    to: string;
    subject: string;
    html: string;
    schoolName?: string;
    idempotencyKey?: string;
    purpose: string;
  }): Promise<
    | { status: "ACCEPTED"; providerRef: string | null }
    | { status: "REJECTED" | "UNKNOWN"; reason: string }
  >;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function welcomeEmailSubject(schoolName: string): string {
  return `Welcome to SchoolKit — ${schoolName} is registered`;
}

/**
 * The exact copy. Kept short on purpose: four steps, one button, one help
 * line. The full guide is linked, not copied into the email.
 */
export function welcomeEmailHtml(p: {
  ownerFirstName: string;
  schoolName: string;
  signInEmail: string;
  continueSetupUrl: string;
  guideUrl: string;
  signInUrl: string;
}): string {
  const first = escapeHtml(p.ownerFirstName);
  const school = escapeHtml(p.schoolName);
  const email = escapeHtml(p.signInEmail);
  const btn = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 20px;background:#0E5C43;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600">${label}</a>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(welcomeEmailSubject(p.schoolName))}</title></head>
<body style="margin:0;background:#F7F5EF;font-family:Helvetica,Arial,sans-serif;color:#13262E">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px">
    <div style="background:#ffffff;border-radius:12px;padding:28px 24px">
      <p style="margin:0 0 16px">Hello ${first},</p>
      <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3">Welcome to SchoolKit</h1>
      <p style="margin:0 0 16px;line-height:1.55"><strong>${school}</strong> is registered. Here is how to set it up, in order:</p>
      <ol style="margin:0 0 20px;padding-left:20px;line-height:1.6">
        <li><strong>Answer the welcome questions</strong> — your school's details, logo and school year. It takes about five minutes.</li>
        <li><strong>Add your students</strong>, then put each student in their class.</li>
        <li><strong>Set your school fees</strong> for the term.</li>
        <li><strong>Invite your teachers and office staff</strong>, then add parents when you are ready.</li>
      </ol>
      <p style="margin:0 0 20px">${btn(p.continueSetupUrl, "Continue setup")}</p>
      <p style="margin:0 0 16px;line-height:1.55">Your dashboard has a checklist that shows what is left and takes you to the right page. The <a href="${escapeHtml(p.guideUrl)}" style="color:#0E5C43;font-weight:600">Getting started guide</a> explains each step in plain words.</p>
      <p style="margin:0;line-height:1.55">To come back later, <a href="${escapeHtml(p.signInUrl)}" style="color:#0E5C43;font-weight:600">sign in</a> with this email address (${email}) and the password you just chose.</p>
    </div>
    <p style="margin:20px 0 0;font-size:13px;color:#5B6B70;line-height:1.5">
      Need help? Email ${SCHOOLKIT_SUPPORT.email} or WhatsApp us on ${SCHOOLKIT_SUPPORT.phoneDisplay}. We will help you finish setting up.
    </p>
  </div>
</body></html>`;
}

export async function deliverWelcomeEmail(
  email: WelcomeEmailSender | null | undefined,
  params: {
    to: string;
    ownerFirstName: string;
    schoolName: string;
    schoolId: string;
    continueSetupUrl: string;
    guideUrl: string;
    signInUrl: string;
  },
): Promise<WelcomeEmailDelivery> {
  if (!email || !email.isConfigured) return "NOT_CONFIGURED";
  try {
    const outcome = await email.sendWithOutcome({
      to: params.to,
      purpose: "school-welcome",
      // One school, one welcome email: a replayed send for the same school
      // is the same provider call, not a second copy in the owner's inbox.
      idempotencyKey: `school-welcome-${params.schoolId}`,
      subject: welcomeEmailSubject(params.schoolName),
      html: welcomeEmailHtml({
        ownerFirstName: params.ownerFirstName,
        schoolName: params.schoolName,
        signInEmail: params.to,
        continueSetupUrl: params.continueSetupUrl,
        guideUrl: params.guideUrl,
        signInUrl: params.signInUrl,
      }),
    });
    if (outcome.status === "ACCEPTED") return "ACCEPTED";
    if (outcome.status === "UNKNOWN") return "UNKNOWN";
    return outcome.reason === "EMAIL_NOT_CONFIGURED" ? "NOT_CONFIGURED" : "REJECTED";
  } catch {
    // sendWithOutcome classifies provider failures itself; anything that
    // still throws leaves delivery uncertain, never a failed sign-up.
    return "UNKNOWN";
  }
}
