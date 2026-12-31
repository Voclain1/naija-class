import { z } from "zod";

import { INVITE_APPOINTMENT_ROLE_KEYS } from "../invitations/invite-admin.dto.js";
import type { InvitationEmailDelivery } from "../invitations/invite-admin.dto.js";

// Staff join link (docs/modules/staff-join-link.md). One shareable link per
// school; staff submit their own details; an owner/admin approves and the
// approval issues the ordinary staff invitation. The applicant never picks
// a role — `position` is free text ("Maths teacher") for the admin's eyes.

/** Roles an admin may approve a join request into. Mirrors inviteAdminSchema. */
export const STAFF_JOIN_ROLE_KEYS = [
  "admin",
  "bursar",
  "teacher",
  "health_officer",
  "librarian",
  "house_master",
  "storekeeper",
  "secretary",
] as const;
export type StaffJoinRoleKey = (typeof STAFF_JOIN_ROLE_KEYS)[number];

export const createStaffJoinLinkSchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    /** Days until the link stops accepting submissions. Default 30. */
    ttlDays: z.number().int().min(1).max(90).optional(),
  })
  .strict();
export type CreateStaffJoinLinkInput = z.infer<typeof createStaffJoinLinkSchema>;

export interface StaffJoinLinkDto {
  id: string;
  label: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  /** PENDING requests submitted through this link. */
  pendingCount: number;
}

/** Returned once at creation — the raw URL is never recoverable afterwards. */
export interface CreateStaffJoinLinkResponse {
  link: StaffJoinLinkDto;
  joinUrl: string;
}

/** Public read of a join link: just enough to recognise the school. */
export interface PublicStaffJoinDto {
  schoolName: string;
  expiresAt: Date;
}

export const submitStaffJoinSchema = z
  .object({
    firstName: z.string().trim().min(1).max(60),
    lastName: z.string().trim().min(1).max(60),
    email: z.string().trim().toLowerCase().email().max(254),
    phone: z.string().trim().min(7).max(30),
    /** What they do at the school, in their words. Never a permission. */
    position: z.string().trim().min(1).max(120),
    ndprConsent: z.literal(true, {
      errorMap: () => ({ message: "Consent is required to submit your details" }),
    }),
  })
  .strict();
export type SubmitStaffJoinInput = z.infer<typeof submitStaffJoinSchema>;

export const STAFF_JOIN_REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED"] as const;
export type StaffJoinRequestStatus = (typeof STAFF_JOIN_REQUEST_STATUSES)[number];

export interface StaffJoinRequestDto {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  position: string;
  status: StaffJoinRequestStatus;
  reviewedAt: Date | null;
  invitationId: string | null;
  createdAt: Date;
}

export const listStaffJoinRequestsQuerySchema = z
  .object({
    status: z.enum(STAFF_JOIN_REQUEST_STATUSES).default("PENDING"),
  })
  .strict();
export type ListStaffJoinRequestsQuery = z.infer<typeof listStaffJoinRequestsQuerySchema>;

export const approveStaffJoinRequestSchema = z
  .object({
    roleKey: z.enum(STAFF_JOIN_ROLE_KEYS).default("teacher"),
    appointmentRoleKeys: z.array(z.enum(INVITE_APPOINTMENT_ROLE_KEYS)).max(3).optional(),
  })
  .strict();
export type ApproveStaffJoinRequestInput = z.input<typeof approveStaffJoinRequestSchema>;

/** Approval = the ordinary invitation was issued; carry its copy link. */
export interface ApproveStaffJoinRequestResponse {
  request: StaffJoinRequestDto;
  invitationId: string;
  acceptUrl: string;
  emailDelivery: InvitationEmailDelivery;
}
