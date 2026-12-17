import { z } from "zod";

// Staff Management 2.0 — shared request/response contracts.
// Module doc: docs/modules/staff-management-v2.md
// Contract:   docs/modules/staff-management-v2-api-contract.md
//
// BACKEND OWNS THIS FILE. The contract revision below changes only with a
// recorded, agreed revision; additive optional fields are the only change
// allowed within a revision.

export const STAFF_CONTRACT_REVISION = 2;

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** Every system role key a staff account can hold (CLAUDE.md role seeds). */
export const STAFF_ROLE_KEYS = [
  "owner",
  "admin",
  "teacher",
  "bursar",
  "health_officer",
  "librarian",
  "house_master",
  "storekeeper",
  "admission_officer",
  "principal",
  "head_teacher",
  "vice_principal",
  "assistant_head_teacher",
  "hod_coordinator",
  "exam_officer",
  "guidance_counsellor",
  "secretary",
  "inbox_officer",
] as const;
export type StaffRoleKey = (typeof STAFF_ROLE_KEYS)[number];

/**
 * Appointment roles: granted *alongside* a person's own role (messaging and
 * admissions settings already grant them this way). They never stand alone.
 */
export const APPOINTMENT_ROLE_KEYS = [
  "admission_officer",
  "principal",
  "head_teacher",
  "vice_principal",
  "assistant_head_teacher",
  "hod_coordinator",
  "exam_officer",
  "guidance_counsellor",
  "secretary",
  "inbox_officer",
] as const;

export const EMPLOYMENT_TYPES = ["FULL_TIME", "PART_TIME", "CONTRACT", "VOLUNTEER"] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

/** Derived state returned to clients. INVITED lives on invitations, not users. */
export const STAFF_LIFECYCLE_STATES = ["ACTIVE", "SUSPENDED", "ENDED", "ARCHIVED"] as const;
export type StaffLifecycleState = (typeof STAFF_LIFECYCLE_STATES)[number];

/** Operations that go through preview → confirm. */
export const STAFF_OPERATIONS = ["CHANGE_ROLES", "SUSPEND", "REACTIVATE"] as const;
export type StaffOperation = (typeof STAFF_OPERATIONS)[number];

/** How a role relates to a person's access (server-classified). */
export type StaffRoleKind = "PROTECTED" | "BASE" | "APPOINTMENT";

// ---------------------------------------------------------------------------
// Field schemas
// ---------------------------------------------------------------------------

const PHONE_RE = /^\+?[0-9]{10,15}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const nameField = z.string().trim().min(1).max(60);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v))
    .nullable();

const isoDate = z
  .string()
  .regex(DATE_RE, "Use YYYY-MM-DD")
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), "Not a real date");

export const reasonSchema = z.string().trim().min(3, "Give a short reason").max(500);
export const roleKeySchema = z.enum(STAFF_ROLE_KEYS);
// One token, one opaque string. Bound so a hostile body cannot be large.
export const previewTokenSchema = z.string().min(20).max(400);

// ---------------------------------------------------------------------------
// GET /staff
// ---------------------------------------------------------------------------

export const listStaffQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(100).optional(),
    role: roleKeySchema.optional(),
    /** CURRENT (default) hides archived. ALL includes them. */
    lifecycle: z.enum(["CURRENT", "ALL", ...STAFF_LIFECYCLE_STATES]).default("CURRENT"),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export type ListStaffQuery = z.input<typeof listStaffQuerySchema>;
export type ListStaffQueryParsed = z.output<typeof listStaffQuerySchema>;

// ---------------------------------------------------------------------------
// PATCH /staff/:id
// ---------------------------------------------------------------------------

export const staffProfilePatchSchema = z
  .object({
    staffNumber: z.string().trim().min(1).max(40).optional(),
    qualifications: optionalText(1000).optional(),
    specialty: optionalText(120).optional(),
    nutNumber: optionalText(40).optional(),
  })
  .strict();

export const updateStaffSchema = z
  .object({
    firstName: nameField.optional(),
    middleName: optionalText(60).optional(),
    lastName: nameField.optional(),
    email: z.string().trim().toLowerCase().email().max(254).optional(),
    phone: z
      .string()
      .trim()
      .regex(PHONE_RE, "phone must be 10–15 digits, optionally prefixed with +")
      .nullable()
      .optional(),
    department: optionalText(80).optional(),
    jobTitle: optionalText(80).optional(),
    employmentType: z.enum(EMPLOYMENT_TYPES).nullable().optional(),
    employmentStartDate: isoDate.nullable().optional(),
    professionalProfile: staffProfilePatchSchema.optional(),
    /** Required when email changes (and recorded for every sensitive change). */
    reason: reasonSchema.optional(),
    /** The acting administrator's own password. Required when email changes. */
    currentPassword: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    (v) =>
      Object.keys(v).some((k) => k !== "reason" && k !== "currentPassword" && v[k as keyof typeof v] !== undefined),
    { message: "Nothing to change." },
  );
export type UpdateStaffInput = z.input<typeof updateStaffSchema>;

// ---------------------------------------------------------------------------
// Roles — preview / confirm
// ---------------------------------------------------------------------------

const roleChangeShape = {
  addRoleKeys: z.array(roleKeySchema).max(12).default([]),
  removeRoleKeys: z.array(roleKeySchema).max(12).default([]),
  /** Required only when removing `teacher` from someone with active duties. */
  responsibilityDecision: z.literal("RELEASE").optional(),
};
type RoleChangeShape = { addRoleKeys: string[]; removeRoleKeys: string[] };
const nonEmptyChange = (v: RoleChangeShape) => v.addRoleKeys.length + v.removeRoleKeys.length > 0;
const noOverlap = (v: RoleChangeShape) => !v.addRoleKeys.some((k) => v.removeRoleKeys.includes(k));

export const roleChangeBodySchema = z
  .object(roleChangeShape)
  .strict()
  .refine(nonEmptyChange, { message: "Nothing to change." })
  .refine(noOverlap, { message: "A role cannot be both added and removed." });
export type RoleChangeBody = z.input<typeof roleChangeBodySchema>;

/** Confirm = the same body plus the preview proof, reason and (when asked) password. */
export const confirmRoleChangeSchema = z
  .object({
    ...roleChangeShape,
    previewToken: previewTokenSchema,
    reason: reasonSchema.optional(),
    currentPassword: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine(nonEmptyChange, { message: "Nothing to change." })
  .refine(noOverlap, { message: "A role cannot be both added and removed." });
export type ConfirmRoleChangeInput = z.input<typeof confirmRoleChangeSchema>;

// ---------------------------------------------------------------------------
// Suspend / reactivate / revoke sessions
// ---------------------------------------------------------------------------

export const suspendBodySchema = z.object({}).strict();
export const confirmSuspendSchema = z
  .object({
    previewToken: previewTokenSchema,
    reason: reasonSchema,
    currentPassword: z.string().min(1).max(200),
  })
  .strict();
export type ConfirmSuspendInput = z.input<typeof confirmSuspendSchema>;

/**
 * Body of the legacy DELETE /teacher-profiles/:id (rev 2). Optional here so a
 * missing field is answered with the specific REASON_REQUIRED /
 * REAUTHENTICATION_REQUIRED code instead of a generic validation error.
 */
export const legacyDeactivateSchema = z
  .object({ reason: reasonSchema.optional(), currentPassword: z.string().min(1).max(200).optional() })
  .strict();
export type LegacyDeactivateInput = z.input<typeof legacyDeactivateSchema>;

export const reactivateBodySchema = z.object({}).strict();
export const confirmReactivateSchema = z
  .object({
    previewToken: previewTokenSchema,
    reason: reasonSchema.optional(),
  })
  .strict();
export type ConfirmReactivateInput = z.input<typeof confirmReactivateSchema>;

export const revokeSessionsSchema = z.object({ reason: reasonSchema }).strict();
export type RevokeSessionsInput = z.input<typeof revokeSessionsSchema>;

// ---------------------------------------------------------------------------
// GET /staff/:id/activity
// ---------------------------------------------------------------------------

export const staffActivityQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export type StaffActivityQuery = z.input<typeof staffActivityQuerySchema>;

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export interface StaffRoleDto {
  key: string;
  name: string;
  kind: StaffRoleKind;
}

export interface StaffListItemDto {
  id: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  displayName: string;
  email: string | null;
  phone: string | null;
  roles: StaffRoleDto[];
  lifecycleState: StaffLifecycleState;
  department: string | null;
  jobTitle: string | null;
  employmentType: EmploymentType | null;
  staffNumber: string | null;
  hasPhoto: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  isCurrentUser: boolean;
}

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
}

export interface StaffListResponse {
  data: StaffListItemDto[];
  meta: PageMeta;
}

/** One action's availability, derived by the server. Never recompute client-side. */
export interface StaffCapabilityDto {
  allowed: boolean;
  /** Present when not allowed: SELF, PROTECTED_OWNER, ADMIN_OWNER_ONLY, WRONG_STATE, NO_PERMISSION, … */
  reasonCode?: string;
  requiresReason?: boolean;
  requiresReauthentication?: boolean;
}

export interface StaffCapabilitiesDto {
  updateProfile: StaffCapabilityDto;
  updateEmail: StaffCapabilityDto;
  changeRoles: StaffCapabilityDto;
  suspend: StaffCapabilityDto;
  reactivate: StaffCapabilityDto;
  revokeSessions: StaffCapabilityDto;
  viewActivity: StaffCapabilityDto;
  /** Roles the caller may add to or remove from this person. */
  assignableRoleKeys: string[];
}

export interface StaffProfessionalProfileDto {
  profileId: string;
  staffNumber: string;
  qualifications: string | null;
  specialty: string | null;
  nutNumber: string | null;
  joinedAt: string;
}

export interface StaffAcademicResponsibilitiesDto {
  classTeacherArms: Array<{ armId: string; armName: string; levelName: string }>;
  activeTeachingAssignmentCount: number;
}

export interface StaffDetailDto extends StaffListItemDto {
  emailVerified: boolean;
  phoneVerified: boolean;
  employment: {
    status: "ACTIVE" | "ENDED";
    type: EmploymentType | null;
    startDate: string | null;
    endDate: string | null;
    endReason: string | null;
  };
  access: {
    isActive: boolean;
    suspendedAt: string | null;
    suspensionReason: string | null;
    activeSessionCount: number;
    /** Opaque to clients except for display; changes on every access change. */
    accessVersion: number;
  };
  /** Union of the permission strings of every role held ("*" for owner). */
  effectivePermissions: string[];
  professionalProfile: StaffProfessionalProfileDto | null;
  academic: StaffAcademicResponsibilitiesDto;
  capabilities: StaffCapabilitiesDto;
}

export interface StaffBlockerDto {
  code: string;
  message: string;
  details?: unknown;
}

export interface StaffRequiredDecisionDto {
  key: string;
  options: string[];
  message: string;
}

export interface StaffOperationPreviewDto {
  operation: StaffOperation;
  /** Proof the caller saw this impact. Not an authorisation. Expires. */
  previewToken: string;
  expiresAt: string;
  target: { id: string; displayName: string };
  /** False while any blocker or undecided required decision remains. */
  canConfirm: boolean;
  blockers: StaffBlockerDto[];
  requiredDecisions: StaffRequiredDecisionDto[];
  requiresReason: boolean;
  requiresReauthentication: boolean;
  impact: {
    rolesBefore: string[];
    rolesAfter: string[];
    permissionsGained: string[];
    permissionsLost: string[];
    sessionsToEnd: number;
    classTeacherArms: Array<{ armId: string; armName: string; levelName: string }>;
    activeTeachingAssignmentCount: number;
    lifecycleBefore: StaffLifecycleState;
    lifecycleAfter: StaffLifecycleState;
  };
}

export const STAFF_OUTCOME_WARNINGS = ["SESSION_CACHE_NOT_CLEARED", "NOTIFICATION_NOT_SENT"] as const;
export type StaffOutcomeWarning = (typeof STAFF_OUTCOME_WARNINGS)[number];

export interface StaffOperationOutcomeDto {
  operation: StaffOperation | "UPDATE_PROFILE" | "REVOKE_SESSIONS";
  staff: StaffDetailDto;
  /** True when an Idempotency-Key retry returned the original result. */
  replayed: boolean;
  /**
   * Things that did NOT fully happen although the operation committed (rev 2).
   * Empty on a clean success. The UI must show them; a committed change with a
   * warning is not a silent success.
   */
  warnings: StaffOutcomeWarning[];
  effects: {
    sessionsEnded: number;
    rolesAdded: string[];
    rolesRemoved: string[];
    classTeacherArmsReleased: number;
    teachingAssignmentsReleased: number;
    fieldsChanged: string[];
  };
}

export interface StaffActivityItemDto {
  id: string;
  at: string;
  action: string;
  label: string;
  actor: { id: string; displayName: string } | null;
  reason: string | null;
  /** Redacted, allow-listed facts about the change (never passwords or tokens). */
  summary: Record<string, unknown>;
}

export interface StaffActivityResponse {
  data: StaffActivityItemDto[];
  meta: PageMeta;
}

export interface StaffRoleCatalogueItemDto {
  key: string;
  name: string;
  description: string | null;
  kind: StaffRoleKind;
  permissionCount: number;
  /** Whether the caller may grant it to others. */
  assignable: boolean;
  reasonCode?: string;
}

export interface StaffRoleCatalogueResponse {
  data: StaffRoleCatalogueItemDto[];
  /** Bumped whenever the authority rules change. */
  policyVersion: number;
}
