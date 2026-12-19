import type { GuardianPortalStatusDto } from "@school-kit/types";

// The guardian roster (/guardians) — which portal actions a row offers, and
// how its status reads. Pure, so the spec pins it (2026-09-16).
//
// The rule mirrors what the API will accept, so the roster never offers a
// button that can only fail:
//   NO_EMAIL    — nothing; the invite endpoint refuses GUARDIAN_HAS_NO_EMAIL.
//   NOT_INVITED — Invite.
//   EXPIRED     — Invite. An expired invitation does not block a fresh one,
//                 and Resend would do the same thing under a second name.
//   INVITED     — Resend and Cancel only. Cancel already kills the only
//                 way in, so Switch off beside it was a second, confusing
//                 name for stopping a parent who never got in (parent QA
//                 2026-12-19).
//   ACTIVE      — Send password reset + Switch off; invite and resend both
//                 refuse GUARDIAN_ALREADY_ACTIVE. Staff can trigger the
//                 reset email, but the link goes only to the parent's inbox
//                 and is never shown to staff.
//   DEACTIVATED — Turn back on, and nothing else: invite and resend refuse
//                 GUARDIAN_PORTAL_DISABLED until access is restored.
//
// Switch off (2026-10-02) is offered only where a parent HAS access —
// ACTIVE. A pending invitation is stopped with Cancel invite.
export type RosterAction = "invite" | "resend" | "revoke" | "send-reset" | "deactivate" | "reactivate";

export function rosterActions(status: GuardianPortalStatusDto): RosterAction[] {
  switch (status) {
    case "NOT_INVITED":
    case "EXPIRED":
      return ["invite"];
    case "INVITED":
      return ["resend", "revoke"];
    case "ACTIVE":
      return ["send-reset", "deactivate"];
    case "DEACTIVATED":
      return ["reactivate"];
    case "NO_EMAIL":
      return [];
  }
}

export const PORTAL_STATUS_LABEL: Record<GuardianPortalStatusDto, string> = {
  ACTIVE: "Portal active",
  INVITED: "Invitation pending",
  EXPIRED: "Invitation expired",
  NOT_INVITED: "Not invited",
  NO_EMAIL: "No email",
  DEACTIVATED: "Access switched off",
};

// The filter options, in the order an admin works through them: the people
// who can be invited right now come first.
export const PORTAL_STATUS_FILTERS: Array<{ value: GuardianPortalStatusDto | "ALL"; label: string }> = [
  { value: "ALL", label: "All guardians" },
  { value: "NOT_INVITED", label: "Not invited" },
  { value: "EXPIRED", label: "Invitation expired" },
  { value: "INVITED", label: "Invitation pending" },
  { value: "ACTIVE", label: "Portal active" },
  { value: "NO_EMAIL", label: "No email" },
  { value: "DEACTIVATED", label: "Access switched off" },
];
