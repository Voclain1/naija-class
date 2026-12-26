import { z } from "zod";

import { RELATIONSHIP_VALUES } from "../guardians/create-guardian.dto.js";
import type { RelationshipDto } from "../guardians/guardian.dto.js";

// Parent completion (2026-12-27, docs/modules/parent-completion.md).
//
// A school may import a class list that carries only name + class + gender.
// The child is enrolled with dateOfBirth = null and dateOfBirthUnknown = true
// and with no guardian linked. A parent then either
//   (a) opens a per-student claim link an admin issued, or
//   (b) signs in to the portal as an already-linked guardian,
// and PROPOSES the missing/corrected details. Nothing a parent submits is
// written to the student/guardian record directly: every submission lands in
// the admin approval queue, and only an owner/admin approval applies it.
//
// Editable by a parent (proposed, then approved): the child's date of birth,
// and the guardian's first/last name, relationship, phone and email.
// NOT editable by a parent: the child's name, gender, admission number and
// class arm. Class placement is admin-only; the schemas below are .strict()
// so a classArmId/class field in a parent payload is a 400, never ignored.
//
// `phone`/`email` here are the GUARDIAN's contact details (the ones the
// school messages and the portal signs in with), not the student's.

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

export const parentCompletionFieldsSchema = z
  .object({
    /** Child's date of birth, YYYY-MM-DD. Omit to leave it as it is. */
    dateOfBirth: calendarDate.optional(),
    guardianFirstName: z.string().trim().min(1).max(60).optional(),
    guardianLastName: z.string().trim().min(1).max(60).optional(),
    relationship: z.enum(RELATIONSHIP_VALUES).optional(),
    guardianPhone: z.string().trim().min(7).max(30).optional(),
    guardianEmail: z.string().trim().email().max(254).optional(),
  })
  .strict();

export type ParentCompletionFields = z.infer<typeof parentCompletionFieldsSchema>;

/**
 * Claim-link submission (public, token is the authorization). The guardian
 * identity fields are required here because the usual claim case is a child
 * with NO guardian on record: approving must be able to create/link one.
 * Date of birth stays optional — a parent who does not know it can still
 * claim, and the child simply stays counted as missing a date of birth.
 */
export const submitClaimSchema = parentCompletionFieldsSchema
  .extend({
    guardianFirstName: z.string().trim().min(1).max(60),
    guardianLastName: z.string().trim().min(1).max(60),
    relationship: z.enum(RELATIONSHIP_VALUES),
    guardianPhone: z.string().trim().min(7).max(30),
  })
  .strict();
export type SubmitClaimInput = z.infer<typeof submitClaimSchema>;

/** Portal submission (signed-in guardian): at least one proposed field. */
export const submitPortalCompletionSchema = parentCompletionFieldsSchema.refine(
  (value) => Object.keys(value).length > 0,
  { message: "Propose at least one change." },
);
export type SubmitPortalCompletionInput = z.infer<typeof submitPortalCompletionSchema>;

/** Admin issuing a claim link. TTL is bounded; default is 30 days. */
export const createClaimLinkSchema = z
  .object({
    expiresInDays: z.number().int().min(1).max(90).optional(),
  })
  .strict();
export type CreateClaimLinkInput = z.infer<typeof createClaimLinkSchema>;

export const reviewCompletionRequestSchema = z
  .object({
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type ReviewCompletionRequestInput = z.infer<typeof reviewCompletionRequestSchema>;

export const listCompletionRequestsQuerySchema = z
  .object({
    status: z.enum(["PENDING", "APPROVED", "REJECTED"]).default("PENDING"),
    classArmId: z.string().uuid().optional(),
    cursor: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();
export type ListCompletionRequestsQuery = z.infer<typeof listCompletionRequestsQuerySchema>;

export const parentCompletenessQuerySchema = z
  .object({
    /** Defaults to the school's current term when omitted. */
    termId: z.string().uuid().optional(),
  })
  .strict();
export type ParentCompletenessQuery = z.infer<typeof parentCompletenessQuerySchema>;

export type ParentCompletionSourceDto = "CLAIM_LINK" | "PORTAL";
export type ParentCompletionStatusDto = "PENDING" | "APPROVED" | "REJECTED";

/** Returned once, at issue time. The raw token is never stored or re-shown. */
export interface StudentClaimLinkDto {
  id: string;
  studentId: string;
  /** Full parent-facing URL: `${portalBaseUrl}/claim/${token}`. */
  claimUrl: string;
  expiresAt: string | Date;
  createdAt: string | Date;
}

export interface StudentClaimLinkStatusDto {
  id: string;
  studentId: string;
  expiresAt: string | Date;
  revokedAt: string | Date | null;
  consumedAt: string | Date | null;
  createdAt: string | Date;
  /** Derived: not revoked, not consumed, not expired. */
  isLive: boolean;
}

/**
 * What a parent opening a claim link may see before submitting. Deliberately
 * minimal: enough to confirm "this is my child", nothing a leaked link could
 * harvest (no admission number, no class roster, no other guardian details).
 */
export interface PublicClaimDto {
  /** Banner contract: this surface is the parent context, never staff. */
  context: "PARENT";
  schoolName: string;
  studentFirstName: string;
  studentLastName: string;
  classArmName: string | null;
  /** True when the school still needs the child's date of birth. */
  needsDateOfBirth: boolean;
  expiresAt: string | Date;
}

export interface ParentCompletionRequestDto {
  /** Submitted from the parent context; approval is a separate staff act. */
  context: "PARENT";
  id: string;
  studentId: string;
  studentFirstName: string;
  studentLastName: string;
  admissionNumber: string;
  classArmId: string | null;
  classArmName: string | null;
  /** The guardian who submitted (portal) or will be created/linked (claim). */
  guardianId: string | null;
  source: ParentCompletionSourceDto;
  status: ParentCompletionStatusDto;
  proposed: {
    dateOfBirth: string | null;
    guardianFirstName: string | null;
    guardianLastName: string | null;
    relationship: RelationshipDto | null;
    guardianPhone: string | null;
    guardianEmail: string | null;
  };
  /** Current values, so the reviewer sees a before/after without a second call. */
  current: {
    dateOfBirth: string | null;
    dateOfBirthUnknown: boolean;
    guardianFirstName: string | null;
    guardianLastName: string | null;
    relationship: RelationshipDto | null;
    guardianPhone: string | null;
    guardianEmail: string | null;
  };
  reviewedBy: string | null;
  reviewedAt: string | Date | null;
  reviewNote: string | null;
  createdAt: string | Date;
}

export interface ParentCompletionRequestListResponse {
  data: ParentCompletionRequestDto[];
  meta: { cursor?: string; pendingCount: number };
}

export interface ClassCompletenessDto {
  /** Null for the "not placed in a class this term" bucket. */
  classArmId: string | null;
  classArmName: string;
  classLevelName: string | null;
  totalStudents: number;
  missingDateOfBirth: number;
  missingGuardian: number;
  /** Linked guardian exists but none has an email (portal sign-in needs one). */
  missingGuardianEmail: number;
  pendingRequests: number;
  /** DOB known AND at least one guardian linked. */
  completeStudents: number;
  /** 0-100, one decimal. 100 when the class is empty. */
  percentComplete: number;
}

export interface ParentCompletionCompletenessResponse {
  termId: string | null;
  termName: string | null;
  classes: ClassCompletenessDto[];
  totals: Omit<ClassCompletenessDto, "classArmId" | "classArmName" | "classLevelName">;
}
