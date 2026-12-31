import { z } from "zod";

import { RELATIONSHIP_VALUES } from "../guardians/create-guardian.dto.js";
import type { RelationshipDto } from "../guardians/guardian.dto.js";

// Parent join link (2026-12-31, docs/modules/parent-join-link.md). One
// shareable link per school, the parent shape of the staff join link:
// parents submit their own details and TYPE their child's name + class —
// they never pick from a roster, so no other child's name is ever shown
// and there is no wrong pick to make. The system matches the typed claim
// against the current-term roster into STRONG / CHECK / NO_MATCH tiers;
// only STRONG claims can be bulk-approved, everything else is decided
// one by one by an owner/admin. A submission creates no account and no
// access: approval creates/links the Guardian, links the child, and
// issues the ordinary guardian invitation.

export const createParentJoinLinkSchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    /** Days until the link stops accepting submissions. Default 30. */
    ttlDays: z.number().int().min(1).max(90).optional(),
  })
  .strict();
export type CreateParentJoinLinkInput = z.infer<typeof createParentJoinLinkSchema>;

export interface ParentJoinLinkDto {
  id: string;
  label: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  /** PENDING requests submitted through this link. */
  pendingCount: number;
}

/** Returned once at creation — the raw URL is never recoverable afterwards. */
export interface CreateParentJoinLinkResponse {
  link: ParentJoinLinkDto;
  joinUrl: string;
}

export interface PublicParentJoinClassDto {
  id: string;
  /** Class arm name, e.g. "JSS 1A". Class names only — never child data. */
  name: string;
  classLevelName: string;
}

/** Public read of a join link: school + class names for the dropdown. */
export interface PublicParentJoinDto {
  context: "PARENT";
  schoolName: string;
  expiresAt: Date;
  classes: PublicParentJoinClassDto[];
}

const calendarDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "date of birth must be YYYY-MM-DD")
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number) as [number, number, number];
    const date = new Date(Date.UTC(y, m - 1, d));
    return (
      date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
    );
  }, "date of birth is not a real calendar date")
  .refine(
    (value) => value <= new Date().toISOString().slice(0, 10),
    "date of birth cannot be in the future",
  );

export const parentJoinChildSchema = z
  .object({
    /** Typed by the parent. Never chosen from a list of children. */
    childName: z.string().trim().min(2).max(120),
    /** From the class dropdown (class names only are exposed). */
    classArmId: z.string().uuid(),
    dateOfBirth: calendarDate.optional(),
  })
  .strict();
export type ParentJoinChildInput = z.infer<typeof parentJoinChildSchema>;

export const submitParentJoinSchema = z
  .object({
    firstName: z.string().trim().min(1).max(60),
    lastName: z.string().trim().min(1).max(60),
    relationship: z.enum(RELATIONSHIP_VALUES),
    /** Portal identity; required. Phone-only parents are added manually. */
    email: z.string().trim().toLowerCase().email().max(254),
    phone: z.string().trim().min(7).max(30),
    /** Siblings in one submission; each child is approved separately. */
    children: z.array(parentJoinChildSchema).min(1).max(6),
    ndprConsent: z.literal(true, {
      errorMap: () => ({ message: "Consent is required to submit your details" }),
    }),
  })
  .strict();
export type SubmitParentJoinInput = z.infer<typeof submitParentJoinSchema>;

/**
 * Generic submit response. It never confirms a child exists, never carries
 * the match tier, and is identical for strong/check/no-match claims, so
 * the link cannot be used to probe the roster.
 */
export interface SubmitParentJoinResponse {
  submitted: number;
  message: string;
}

export const PARENT_JOIN_REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED"] as const;
export type ParentJoinRequestStatus = (typeof PARENT_JOIN_REQUEST_STATUSES)[number];

export const PARENT_JOIN_MATCH_TIERS = ["STRONG", "CHECK", "NO_MATCH"] as const;
export type ParentJoinMatchTier = (typeof PARENT_JOIN_MATCH_TIERS)[number];

export interface ParentJoinCandidateDto {
  studentId: string;
  studentName: string;
  classArmId: string | null;
  classArmName: string | null;
}

/** Admin queue row: typed claim beside the candidate child(ren). */
export interface ParentJoinRequestDto {
  id: string;
  firstName: string;
  lastName: string;
  relationship: RelationshipDto;
  email: string;
  phone: string;
  childName: string;
  classArmId: string | null;
  classArmName: string | null;
  childDateOfBirth: string | null;
  matchTier: ParentJoinMatchTier;
  /** Plain reasons a claim is not STRONG, e.g. "already has a parent linked". */
  matchReasons: string[];
  matchedStudentId: string | null;
  candidates: ParentJoinCandidateDto[];
  status: ParentJoinRequestStatus;
  guardianId: string | null;
  studentGuardianId: string | null;
  reviewedAt: Date | null;
  unlinkedAt: Date | null;
  createdAt: Date;
}

export const listParentJoinRequestsQuerySchema = z
  .object({
    status: z.enum(PARENT_JOIN_REQUEST_STATUSES).default("PENDING"),
    limit: z.coerce.number().int().min(1).max(1000).default(500),
  })
  .strict();
export type ListParentJoinRequestsQuery = z.infer<typeof listParentJoinRequestsQuerySchema>;

export const approveParentJoinRequestSchema = z
  .object({
    /**
     * Admin override of the matched child (CHECK queue: typed claim vs
     * candidate). Omit to approve the system-matched child. Required
     * when the claim matched nobody.
     */
    studentId: z.string().uuid().optional(),
  })
  .strict();
export type ApproveParentJoinRequestInput = z.infer<typeof approveParentJoinRequestSchema>;

export type ParentJoinInvitationStatus =
  | "SENT"
  | "ALREADY_INVITED"
  | "ALREADY_ACTIVE"
  | "PORTAL_DISABLED"
  | "FAILED";

export interface ApproveParentJoinRequestResponse {
  request: ParentJoinRequestDto;
  guardianId: string;
  invitationStatus: ParentJoinInvitationStatus;
  /** Copy link when a fresh invitation was issued; otherwise null. */
  acceptUrl: string | null;
}

export interface BulkApproveParentJoinResponse {
  approved: number;
  /** STRONG claims skipped because something changed since submission. */
  skipped: Array<{ requestId: string; reason: string }>;
}
