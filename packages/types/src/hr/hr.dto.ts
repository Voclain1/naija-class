import { z } from "zod";

// HR core Phase 1 DTOs. Entitlement: paid plans (plan != FREE) are entitled
// automatically; free-plan pioneer schools are entitled via the operator-set
// `hr` feature switch.

export type HrEntitlementSource = "paid" | "pioneer" | "none";

export interface HrEntitlementDto {
  entitled: boolean;
  plan: string;
  source: HrEntitlementSource;
}

export type HrEmploymentType = "FULL_TIME" | "PART_TIME" | "CONTRACT" | "NYSC" | "INTERN";
export type HrEmployeeStatus = "ONBOARDING" | "PROBATION" | "ACTIVE" | "ON_LEAVE" | "SUSPENDED" | "EXITED";
export type HrDocumentType = "CONTRACT" | "ID" | "CERTIFICATE" | "TAX" | "PENSION" | "BANK" | "OTHER";
export type HrDocumentStatus = "PENDING" | "RECEIVED" | "VERIFIED" | "REJECTED" | "EXPIRED";
export type HrOnboardingTaskStatus = "PENDING" | "IN_PROGRESS" | "DONE" | "SKIPPED";

export interface HrDepartmentDto {
  id: string;
  name: string;
  code: string | null;
  description: string | null;
  isActive: boolean;
  employeeCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export const CreateHrDepartmentSchema = z.object({
  name: z.string().trim().min(2).max(120),
  code: z.string().trim().max(30).optional(),
  description: z.string().trim().max(500).optional(),
});
export type CreateHrDepartmentInput = z.infer<typeof CreateHrDepartmentSchema>;

export const UpdateHrDepartmentSchema = CreateHrDepartmentSchema.partial().extend({
  isActive: z.boolean().optional(),
});
export type UpdateHrDepartmentInput = z.infer<typeof UpdateHrDepartmentSchema>;

export interface HrEmployeeDto {
  id: string;
  userId: string | null;
  employeeNumber: string | null;
  firstName: string;
  lastName: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  jobTitle: string;
  departmentId: string | null;
  departmentName: string | null;
  managerId: string | null;
  employmentType: HrEmploymentType;
  status: HrEmployeeStatus;
  startDate: Date;
  probationEndDate: Date | null;
  probationConfirmedAt: Date | null;
  exitDate: Date | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  address: string | null;
  onboardingDone: number;
  onboardingTotal: number;
  documentsVerified: number;
  documentsTotal: number;
  createdAt: Date;
  updatedAt: Date;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export const CreateHrEmployeeSchema = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  jobTitle: z.string().trim().min(1).max(120),
  startDate: isoDate,
  email: z.string().trim().email().max(200).optional(),
  phone: z.string().trim().max(30).optional(),
  employeeNumber: z.string().trim().max(40).optional(),
  departmentId: z.string().uuid().optional(),
  departmentName: z.string().trim().max(120).optional(),
  managerId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
  employmentType: z.enum(["FULL_TIME", "PART_TIME", "CONTRACT", "NYSC", "INTERN"]).optional(),
  status: z.enum(["ONBOARDING", "PROBATION", "ACTIVE", "ON_LEAVE", "SUSPENDED", "EXITED"]).optional(),
  probationEndDate: isoDate.optional(),
  emergencyContactName: z.string().trim().max(120).optional(),
  emergencyContactPhone: z.string().trim().max(30).optional(),
  address: z.string().trim().max(500).optional(),
});
export type CreateHrEmployeeInput = z.infer<typeof CreateHrEmployeeSchema>;

export const UpdateHrEmployeeSchema = CreateHrEmployeeSchema.partial().extend({
  departmentId: z.string().uuid().nullable().optional(),
  managerId: z.string().uuid().nullable().optional(),
  exitDate: isoDate.nullable().optional(),
});
export type UpdateHrEmployeeInput = z.infer<typeof UpdateHrEmployeeSchema>;

export interface HrEmployeeDocumentDto {
  id: string;
  employeeId: string;
  type: HrDocumentType;
  title: string;
  reference: string | null;
  status: HrDocumentStatus;
  expiresAt: Date | null;
  verifiedAt: Date | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export const CreateHrDocumentSchema = z.object({
  type: z.enum(["CONTRACT", "ID", "CERTIFICATE", "TAX", "PENSION", "BANK", "OTHER"]).optional(),
  title: z.string().trim().min(1).max(160),
  reference: z.string().trim().max(500).optional(),
  status: z.enum(["PENDING", "RECEIVED", "VERIFIED", "REJECTED", "EXPIRED"]).optional(),
  expiresAt: isoDate.optional(),
  notes: z.string().trim().max(500).optional(),
});
export type CreateHrDocumentInput = z.infer<typeof CreateHrDocumentSchema>;

export const UpdateHrDocumentSchema = CreateHrDocumentSchema.partial();
export type UpdateHrDocumentInput = z.infer<typeof UpdateHrDocumentSchema>;

export interface HrOnboardingTaskDto {
  id: string;
  employeeId: string;
  title: string;
  description: string | null;
  status: HrOnboardingTaskStatus;
  dueDate: Date | null;
  completedAt: Date | null;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

export const CreateHrOnboardingTaskSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(500).optional(),
  dueDate: isoDate.optional(),
});
export type CreateHrOnboardingTaskInput = z.infer<typeof CreateHrOnboardingTaskSchema>;

export const UpdateHrOnboardingTaskSchema = z.object({
  status: z.enum(["PENDING", "IN_PROGRESS", "DONE", "SKIPPED"]).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  dueDate: isoDate.nullable().optional(),
});
export type UpdateHrOnboardingTaskInput = z.infer<typeof UpdateHrOnboardingTaskSchema>;

export interface HrEmployeeDetailDto extends HrEmployeeDto {
  documents: HrEmployeeDocumentDto[];
  onboardingTasks: HrOnboardingTaskDto[];
}

export const ExtendProbationSchema = z.object({ probationEndDate: isoDate });
export type ExtendProbationInput = z.infer<typeof ExtendProbationSchema>;

export const ImportHrEmployeesSchema = z.object({
  rows: z.array(CreateHrEmployeeSchema).min(1).max(200),
});
export type ImportHrEmployeesInput = z.infer<typeof ImportHrEmployeesSchema>;

export interface HrImportResultDto {
  created: number;
  skipped: number;
  errors: { row: number; message: string }[];
  employeeIds: string[];
}

// HR Phase 2: leave, cover, attendance exceptions, self-service.
export type HrLeaveRequestStatus = "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";
export interface HrLeaveTypeDto { id: string; name: string; code: string; daysPerYear: number; paid: boolean; carryOverCapDays: number; isActive: boolean; }
export const CreateHrLeaveTypeSchema = z.object({
  name: z.string().trim().min(2).max(80), code: z.string().trim().min(2).max(20),
  daysPerYear: z.number().int().min(0).max(365), paid: z.boolean().optional(),
  carryOverCapDays: z.number().int().min(0).max(365).optional(),
});
export type CreateHrLeaveTypeInput = z.infer<typeof CreateHrLeaveTypeSchema>;
export interface HrLeaveBalanceDto { leaveTypeId: string; name: string; code: string; paid: boolean; entitledDays: number; usedDays: number; pendingDays: number; remainingDays: number; }
export interface HrLeaveRequestDto {
  id: string; employeeId: string; employeeName: string; departmentName: string | null;
  leaveTypeId: string; leaveTypeName: string; paid: boolean;
  startDate: Date; endDate: Date; days: number; status: HrLeaveRequestStatus;
  reason: string | null; decisionNote: string | null; decidedBy: string | null; decidedAt: Date | null;
  overlapCount: number; createdAt: Date; updatedAt: Date;
}
export const CreateHrLeaveRequestSchema = z.object({
  leaveTypeId: z.string().uuid(), startDate: isoDate, endDate: isoDate,
  reason: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(),
});
export type CreateHrLeaveRequestInput = z.infer<typeof CreateHrLeaveRequestSchema>;
export const DecideHrLeaveSchema = z.object({ note: z.string().trim().max(500).optional() });
export type DecideHrLeaveInput = z.infer<typeof DecideHrLeaveSchema>;
export interface HrMyLeaveDto { employeeId: string; employeeName: string; balances: HrLeaveBalanceDto[]; requests: HrLeaveRequestDto[]; types: HrLeaveTypeDto[]; }
export interface HrCoverLessonDto { entryId: string; date: string; classArmName: string; subjectName: string; slotLabel: string; startMinute: number; endMinute: number; coverEmployeeId: string | null; coverEmployeeName: string | null; }
export const AssignHrCoverSchema = z.object({
  date: isoDate, timetableEntryId: z.string().uuid(), absentEmployeeId: z.string().uuid(),
  coverEmployeeId: z.string().uuid(), leaveRequestId: z.string().uuid().optional(),
  note: z.string().trim().max(300).optional(),
});
export type AssignHrCoverInput = z.infer<typeof AssignHrCoverSchema>;
export interface HrAttendanceExceptionDto { kind: "ABSENT" | "LATE" | "NOT_CLOCKED_OUT" | "ON_LEAVE"; userId: string; employeeName: string; date: string; detail: string; }
export interface HrAwayTodayDto { employeeId: string; employeeName: string; leaveTypeName: string; startDate: Date; endDate: Date; }
