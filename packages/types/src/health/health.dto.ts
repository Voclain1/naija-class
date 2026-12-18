import { z } from "zod";

// Phase 9 / CP3.1 + #630 — health profiles (docs/modules/phase-9.md §10,
// docs/modules/student-health-records.md).
//
// Who reads what (#630, Voclain): owner, admin and the Health officer ONLY.
// Not class teachers, deputies, counsellor or principal (unless they also
// hold one of those roles), not guardians/parent portal, not students.
// Health data is NDPR-sensitive: it never goes to AI, exports, report
// cards, search or analytics, and audit logs carry field names/counts only.

export const HEALTH_LIMITS = {
  allergies: 1000,
  conditions: 2000,
  medication: 1000,
  gpClinic: 200,
  emergencyNotes: 1000,
  bloodGroup: 10,
  emergencyContactName: 120,
  emergencyContactPhone: 30,
  emergencyContactRelationship: 60,
  doctorNotes: 2000,
  teacherNote: 500,
} as const;

export const HEALTH_CONSENT_STATUSES = ["NOT_ASKED", "GIVEN", "DECLINED"] as const;
export type HealthConsentStatus = (typeof HEALTH_CONSENT_STATUSES)[number];

export const HEALTH_PROFILE_FIELDS = [
  "allergies",
  "conditions",
  "medication",
  "gpClinic",
  "emergencyNotes",
  "bloodGroup",
  "emergencyContactName",
  "emergencyContactPhone",
  "emergencyContactRelationship",
  "doctorNotes",
  "teacherNote",
] as const;
export type HealthProfileField = (typeof HEALTH_PROFILE_FIELDS)[number];

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    // An emptied box clears the field rather than storing "".
    .transform((v) => (v === "" ? null : v));

const healthFieldsShape = {
  allergies: text(HEALTH_LIMITS.allergies),
  conditions: text(HEALTH_LIMITS.conditions),
  medication: text(HEALTH_LIMITS.medication),
  gpClinic: text(HEALTH_LIMITS.gpClinic),
  emergencyNotes: text(HEALTH_LIMITS.emergencyNotes),
  bloodGroup: text(HEALTH_LIMITS.bloodGroup),
  emergencyContactName: text(HEALTH_LIMITS.emergencyContactName),
  emergencyContactPhone: text(HEALTH_LIMITS.emergencyContactPhone),
  emergencyContactRelationship: text(HEALTH_LIMITS.emergencyContactRelationship),
  doctorNotes: text(HEALTH_LIMITS.doctorNotes),
  teacherNote: text(HEALTH_LIMITS.teacherNote),
  consentStatus: z.enum(HEALTH_CONSENT_STATUSES).optional(),
};

/** Saving a profile: any field may be set or cleared. */
export const updateHealthProfileSchema = z.object(healthFieldsShape).strict();
export type UpdateHealthProfileInput = z.input<typeof updateHealthProfileSchema>;

/**
 * #630: the optional health section on the admission form (single + bulk).
 * Same fields and limits as the profile; everything optional so admission
 * is never blocked by health capture. `consentStatus` records whether the
 * guardian agreed to the school keeping this information.
 */
export const admissionHealthSchema = z.object(healthFieldsShape).strict();
export type AdmissionHealthInput = z.input<typeof admissionHealthSchema>;

/** True when an admission health section carries anything worth storing. */
export function hasAdmissionHealth(input: AdmissionHealthInput | undefined): boolean {
  if (!input) return false;
  return Object.values(input).some((v) => v !== undefined && v !== null && v !== "");
}

export interface HealthProfileFieldsDto {
  allergies: string | null;
  conditions: string | null;
  medication: string | null;
  gpClinic: string | null;
  emergencyNotes: string | null;
  bloodGroup: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  emergencyContactRelationship: string | null;
  doctorNotes: string | null;
  /** Internal safety note; owner/admin/health-officer only (#630). */
  teacherNote: string | null;
  consentStatus: HealthConsentStatus;
  consentRecordedAt: string | Date | null;
}

// Phase 9 / CP3.2 — vaccinations, with an optional document (F1).
export const VACCINATION_NAME_MAX = 120;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-09-30.")
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)), "That date does not exist.");

export const createVaccinationSchema = z
  .object({
    name: z.string().trim().min(1, "Name the vaccine.").max(VACCINATION_NAME_MAX),
    givenOn: isoDate,
  })
  .strict();
export type CreateVaccinationInput = z.infer<typeof createVaccinationSchema>;

export interface HealthVaccinationDto {
  id: string;
  name: string;
  givenOn: string;
  documentType: "image" | "pdf" | null;
  recordedByName: string | null;
  withdrawnAt: string | Date | null;
}

export interface HealthDocumentUrlDto {
  url: string;
}

/** Staff (owner, admin, Health officer only). */
export interface HealthProfileDto extends HealthProfileFieldsDto {
  studentId: string;
  studentName: string;
  admissionNumber: string;
  className: string | null;
  updatedByName: string | null;
  updatedAt: string | Date | null;
  vaccinations: HealthVaccinationDto[];
}

export const healthStudentListQuerySchema = z
  .object({
    q: z.string().trim().max(100).optional(),
    armId: z.string().uuid().optional(),
  })
  .strict();
export type HealthStudentListQuery = z.infer<typeof healthStudentListQuerySchema>;

/** A row in the Health page's student list. Names and flags, no health text. */
export interface HealthStudentRowDto {
  studentId: string;
  name: string;
  admissionNumber: string;
  className: string | null;
  hasProfile: boolean;
  hasTeacherNote: boolean;
}

export interface HealthStudentListResponse {
  data: HealthStudentRowDto[];
  arms: { id: string; name: string }[];
}
