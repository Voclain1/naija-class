import type { InvitationEmailDelivery } from "@school-kit/types";

// Best-effort staff-invitation email (#625). The invitation row is already
// committed when this runs: a delivery failure must never roll it back or
// fail the request, because the admin still has the copy-link fallback in
// the response. The outcome is reported to the caller so the UI can say
// honestly whether the email was accepted, refused, or is uncertain.
//
// The accept URL is a credential. It goes in the email body only — never
// in a log line (the pre-#625 code logged the full token-bearing URL).

export interface InvitationEmailSender {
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

const ROLE_LABELS: Record<string, string> = {
  admin: "an administrator",
  bursar: "the bursar",
  teacher: "a teacher",
  health_officer: "the health officer",
  librarian: "the librarian",
  house_master: "a house master",
  storekeeper: "the storekeeper",
};

export function invitationRoleLabel(roleKey: string): string {
  return ROLE_LABELS[roleKey] ?? "a staff member";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export async function deliverStaffInvitationEmail(
  email: InvitationEmailSender | null | undefined,
  params: {
    to: string | null;
    firstName: string | null;
    schoolName: string;
    roleKey: string;
    acceptUrl: string;
    invitationId: string;
  },
): Promise<InvitationEmailDelivery> {
  if (!params.to) return "REJECTED";
  if (!email || !email.isConfigured) return "NOT_CONFIGURED";
  const greeting = params.firstName ? `Hi ${escapeHtml(params.firstName)},` : "Hello,";
  const school = escapeHtml(params.schoolName);
  try {
    const outcome = await email.sendWithOutcome({
      to: params.to,
      purpose: "staff-invitation",
      schoolName: params.schoolName,
      // One invitation row, one email: a retried request replays the same
      // provider call instead of sending a second copy.
      idempotencyKey: `staff-invitation-${params.invitationId}`,
      subject: `You're invited to join ${params.schoolName} on SchoolKit`,
      html:
        `<p>${greeting}</p>` +
        `<p>${school} has invited you to join SchoolKit as ${invitationRoleLabel(params.roleKey)}. ` +
        `Use the link below to set your password and sign in — it expires in 7 days and can only be used once.</p>` +
        `<p><a href="${escapeHtml(params.acceptUrl)}">${escapeHtml(params.acceptUrl)}</a></p>` +
        `<p>If you were not expecting this invitation, you can ignore this email.</p>`,
    });
    if (outcome.status === "ACCEPTED") return "ACCEPTED";
    if (outcome.status === "UNKNOWN") return "UNKNOWN";
    return outcome.reason === "EMAIL_NOT_CONFIGURED" ? "NOT_CONFIGURED" : "REJECTED";
  } catch {
    // sendWithOutcome classifies provider failures itself; anything that
    // still throws leaves delivery uncertain, never a failed invitation.
    return "UNKNOWN";
  }
}
