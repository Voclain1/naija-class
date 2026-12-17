import { z } from "zod";

import { monthlyGrossSchema } from "../finance/staff-salary.dto.js";

// POST /users/invite — owner or admin invites a new admin, bursar, OR teacher
// to their school. Originally admin-only (Phase 0); Phase 3 slice 15 added
// the roleKey field for admin/bursar. Teacher was added later (2026-07-31,
// closing the deferred.md "single teacher invite" gap) once it was confirmed
// the generic accept flow (InvitationsService.accept) already resolves ANY
// seeded system role by key and never touches TeacherProfile — the same
// invite-only pattern the bulk CSV import (commit-teachers.row.ts) already
// used. TeacherProfile fields (staffNumber, specialty, etc.) are deliberately
// NOT captured here; the admin creates/edits that profile afterward via the
// existing /staff/[userId]/edit flow, identical to a CSV-imported teacher.
//
// roleKey is a closed enum, not a free-text string — UsersService.invite
// still re-validates it server-side rather than trusting the client/Zod
// alone (never trust a client-supplied role without allow-listing).
// Deliberately excludes "owner" (there is exactly one per school, minted at
// signup).
//
// firstName / lastName are optional pre-fill values shown on the accept page.
// The invitee can edit them before submitting, so we don't enforce them at
// invite time — but we do cap length so a paste of a paragraph can't blow
// up the form rendering.
export const inviteAdminSchema = z
  .object({
    email: z.string().trim().toLowerCase().email(),
    firstName: z.string().trim().min(1).max(60).optional(),
    lastName: z.string().trim().min(1).max(60).optional(),
    // health_officer added Phase 9 / CP3.1 (docs/modules/phase-9.md §10 CP3-D1);
    // librarian Phase 9 / CP6.1 (§14 CP6-D8); house_master CP6b.1 (§15.8);
    // storekeeper 2026-10-19 (docs/modules/id-cards-and-store.md §4).
    roleKey: z.enum(["admin", "bursar", "teacher", "health_officer", "librarian", "house_master", "storekeeper", "secretary"]).default("admin"),
    // Sprint 3 (#626): Head Teacher / Principal are appointment roles held
    // ALONGSIDE the main role above, never instead of it (Stage A frozen:
    // no standalone appointment role). Stored on the invitation and granted
    // in the same accept transaction as the main role.
    appointmentRoleKeys: z
      .array(z.enum(["principal", "head_teacher", "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer", "guidance_counsellor"]))
      .max(3)
      .refine((v) => new Set(v).size === v.length, "Choose each appointment once.")
      .optional(),
    // 2026-10-19 — the monthly salary, kobo, optional. Held on the invitation
    // and moved to the staff member's saved salary when they accept, which
    // payroll then prefills from (finance/staff-salary.dto.ts). Only someone
    // holding payroll.process may send it; UsersService.invite refuses it
    // otherwise.
    monthlyGross: monthlyGrossSchema.optional(),
  })
  .strict();

// z.input (not z.infer/z.output): keeps roleKey optional in the TS type seen
// by callers that construct this object directly (tests, direct service
// calls, the web form) rather than through the Zod parse/pipe — the same
// shape the pre-slice-15 callers already used. UsersService.invite defaults
// a missing roleKey to "admin" itself, so behaviour is identical whether or
// not the value passed through inviteAdminSchema.parse() first.
export type InviteAdminInput = z.input<typeof inviteAdminSchema>;

// Response shape. Carries the raw token so the admin UI can build a "Copy
// invite link" affordance immediately after creation. The invitation email
// is also sent best-effort (#625); the copy link stays as the fallback for
// every delivery outcome except a confirmed ACCEPTED.
//
// The token is a one-time secret. Once this response is consumed and the
// page navigates away, the raw token is lost — the DB only has the hash.
// That's by design: re-issuing requires creating a fresh invitation.
export interface InvitationCreatedDto {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  roleKey: string;
  appointmentRoleKeys?: string[];
  expiresAt: string | Date;
  createdAt: string | Date;
}

// Outcome of the best-effort invitation email (#625). ACCEPTED: the mail
// provider took it. REJECTED: it refused (or the invitation has no email).
// UNKNOWN: delivery is uncertain — never auto-retried, copy-link fallback.
// NOT_CONFIGURED: no mail provider configured on this server.
export type InvitationEmailDelivery =
  | "ACCEPTED"
  | "REJECTED"
  | "UNKNOWN"
  | "NOT_CONFIGURED";

export interface InviteAdminResponse {
  invitation: InvitationCreatedDto;
  emailDelivery: InvitationEmailDelivery;
  token: string;
  acceptUrl: string;
}

// POST /users/invitations/:id/resend returns the same shape as a fresh invite:
// the old link is ended and a new one issued, so the admin can copy it.
export type ResendStaffInvitationResponse = InviteAdminResponse;

// POST /users/invitations/:id/revoke. The link already sent stops working.
export interface RevokeStaffInvitationResponse {
  invitationId: string;
  revokedAt: string | Date;
}
