import { z } from "zod";

// HR core Phase 1 DTOs. Entitlement: paid plans (plan != FREE) and
// pioneer-active schools are entitled automatically; a free-plan school
// that is neither is entitled only via the operator-set `hr` feature
// switch, reported as source "manual" (see resolveEntitlement).

export type HrEntitlementSource = "paid" | "pioneer" | "manual" | "none";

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

// HR Phase 3: connected payroll. All money is integer kobo. Statutory
// figures are school-configurable starting defaults, never a claim of law:
// the school confirms rates/bands with its accountant/state IRS.
export type HrPayrollRunStatus = "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | "PAID";
export type HrSalaryComponentKind = "EARNING" | "DEDUCTION";
export type HrSalaryComponentCalc = "FIXED_KOBO" | "PERCENT_BASIC" | "PERCENT_GROSS";
export interface HrSalaryComponentDto { id: string; name: string; kind: HrSalaryComponentKind; calc: HrSalaryComponentCalc; amountKobo: number | null; rateBps: number | null; taxable: boolean; pensionable: boolean; sortOrder: number; }
export interface HrSalaryStructureDto { id: string; name: string; isActive: boolean; components: HrSalaryComponentDto[]; }
const componentSchema = z.object({
  name: z.string().trim().min(2).max(80),
  kind: z.enum(["EARNING", "DEDUCTION"]),
  calc: z.enum(["FIXED_KOBO", "PERCENT_BASIC", "PERCENT_GROSS"]),
  amountKobo: z.number().int().min(0).max(100_000_000_00).optional(),
  rateBps: z.number().int().min(0).max(10000).optional(),
  taxable: z.boolean().optional(), pensionable: z.boolean().optional(),
});
export const CreateHrSalaryStructureSchema = z.object({
  name: z.string().trim().min(2).max(100),
  components: z.array(componentSchema).max(30).default([]),
});
export type CreateHrSalaryStructureInput = z.infer<typeof CreateHrSalaryStructureSchema>;

export interface HrEmployeePayProfileDto {
  employeeId: string; employeeName: string; departmentName: string | null;
  structureId: string | null; structureName: string | null;
  basicKobo: number; bankName: string | null; bankCode: string | null;
  accountNumberMasked: string | null; accountName: string | null;
  taxIdMasked: string | null; pensionRsaMasked: string | null; pfaName: string | null;
  effectiveFrom: string | null;
}
export const UpsertHrPayProfileSchema = z.object({
  structureId: z.string().uuid().nullable().optional(),
  basicKobo: z.number().int().min(0).max(100_000_000_00),
  bankName: z.string().trim().max(80).optional(),
  bankCode: z.string().trim().max(10).optional(),
  accountNumber: z.string().trim().regex(/^\d{10}$/, "Account number must be 10 digits").optional(),
  accountName: z.string().trim().max(120).optional(),
  taxId: z.string().trim().max(40).optional(),
  pensionRsa: z.string().trim().max(40).optional(),
  pfaName: z.string().trim().max(80).optional(),
  effectiveFrom: isoDate.optional(),
});
export type UpsertHrPayProfileInput = z.infer<typeof UpsertHrPayProfileSchema>;

export interface HrPayeBand { upToAnnualKobo: number | null; rateBps: number; }
export interface HrPayrollConfigDto {
  payeEnabled: boolean; payeBands: HrPayeBand[];
  pensionEmployeeBps: number; pensionEmployerBps: number; nhfBps: number;
  absenceDeductionEnabled: boolean; lateDeductionKoboPerDay: number;
  workingDaysPerMonth: number; defaultsNote: string;
}
export const UpdateHrPayrollConfigSchema = z.object({
  payeEnabled: z.boolean().optional(),
  payeBands: z.array(z.object({
    upToAnnualKobo: z.number().int().positive().nullable(),
    rateBps: z.number().int().min(0).max(10000),
  })).min(1).max(12).optional(),
  pensionEmployeeBps: z.number().int().min(0).max(10000).optional(),
  pensionEmployerBps: z.number().int().min(0).max(10000).optional(),
  nhfBps: z.number().int().min(0).max(10000).optional(),
  absenceDeductionEnabled: z.boolean().optional(),
  lateDeductionKoboPerDay: z.number().int().min(0).max(10_000_000).optional(),
  workingDaysPerMonth: z.number().int().min(1).max(31).optional(),
});
export type UpdateHrPayrollConfigInput = z.infer<typeof UpdateHrPayrollConfigSchema>;

export interface HrLoanDto { id: string; employeeId: string; employeeName: string; principalKobo: number; monthlyRepaymentKobo: number; balanceKobo: number; status: "ACTIVE" | "SETTLED"; startPeriod: string; note: string | null; }
export const CreateHrLoanSchema = z.object({
  employeeId: z.string().uuid(),
  principalKobo: z.number().int().positive().max(100_000_000_00),
  monthlyRepaymentKobo: z.number().int().positive().max(100_000_000_00),
  startPeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  note: z.string().trim().max(300).optional(),
});
export type CreateHrLoanInput = z.infer<typeof CreateHrLoanSchema>;

export interface HrPayrollLineAmount { name: string; amountKobo: number; }
export interface HrPayrollRunLineDto {
  id: string; employeeId: string; employeeName: string; departmentName: string | null;
  basicKobo: number; earnings: HrPayrollLineAmount[]; deductions: HrPayrollLineAmount[];
  grossKobo: number; totalDeductionsKobo: number; netKobo: number;
  payeKobo: number; pensionEmployeeKobo: number; pensionEmployerKobo: number; nhfKobo: number;
  loanRepaymentKobo: number; unpaidLeaveDays: number; absentDays: number; lateDays: number;
  payableDays: number; workingDays: number; bonusKobo: number; otherDeductionKobo: number;
  adjustmentNote: string | null; accountNumberMasked: string | null; bankName: string | null;
  varianceFlag: string | null;
}
export interface HrPayrollRunDto {
  id: string; period: string; status: HrPayrollRunStatus; supplementary: boolean;
  makerId: string; checkerId: string | null; approvedAt: Date | null; paidAt: Date | null;
  paymentNote: string | null; decisionNote: string | null;
  totalGrossKobo: number; totalDeductionsKobo: number; totalNetKobo: number;
  totalPayeKobo: number; totalPensionEmployeeKobo: number; totalPensionEmployerKobo: number;
  lines: HrPayrollRunLineDto[]; createdAt: Date; updatedAt: Date;
}
export const CreateHrPayrollRunSchema = z.object({
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  supplementary: z.boolean().optional(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(),
});
export type CreateHrPayrollRunInput = z.infer<typeof CreateHrPayrollRunSchema>;
export const AdjustHrPayrollLineSchema = z.object({
  bonusKobo: z.number().int().min(0).max(100_000_000_00).optional(),
  otherDeductionKobo: z.number().int().min(0).max(100_000_000_00).optional(),
  note: z.string().trim().min(3).max(300),
});
export type AdjustHrPayrollLineInput = z.infer<typeof AdjustHrPayrollLineSchema>;
export const ApproveHrPayrollRunSchema = z.object({
  confirmed: z.literal(true),
  currentPassword: z.string().min(1).max(200).optional(),
  note: z.string().trim().max(300).optional(),
});
export type ApproveHrPayrollRunInput = z.infer<typeof ApproveHrPayrollRunSchema>;
export const DecideHrPayrollRunSchema = z.object({ note: z.string().trim().min(3).max(300) });
export type DecideHrPayrollRunInput = z.infer<typeof DecideHrPayrollRunSchema>;
export const MarkHrPayrollPaidSchema = z.object({
  paymentNote: z.string().trim().min(3).max(300),
});
export type MarkHrPayrollPaidInput = z.infer<typeof MarkHrPayrollPaidSchema>;
export interface HrPayrollExportDto { filename: string; contentType: string; csv: string; }
export interface HrMyPayslipDto {
  runId: string; period: string; status: HrPayrollRunStatus; employeeName: string;
  basicKobo: number; earnings: HrPayrollLineAmount[]; deductions: HrPayrollLineAmount[];
  grossKobo: number; totalDeductionsKobo: number; netKobo: number; approvedAt: Date | null;
}
