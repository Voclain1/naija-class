import type {
  CreateHrDepartmentInput,
  CreateHrDocumentInput,
  CreateHrEmployeeInput,
  CreateHrOnboardingTaskInput,
  HrDepartmentDto,
  HrEmployeeDetailDto,
  HrEmployeeDto,
  HrEmployeeDocumentDto,
  HrEntitlementDto,
  HrImportResultDto,
  HrOnboardingTaskDto,
  UpdateHrDocumentInput,
  UpdateHrEmployeeInput,
  UpdateHrOnboardingTaskInput,
  AssignHrCoverInput,
  CreateHrLeaveRequestInput,
  CreateHrLeaveTypeInput,
  HrAttendanceExceptionDto,
  HrAwayTodayDto,
  HrCoverLessonDto,
  HrLeaveRequestDto,
  HrLeaveTypeDto,
  HrMyLeaveDto,
  AdjustHrPayrollLineInput,
  ApproveHrPayrollRunInput,
  CreateHrLoanInput,
  CreateHrPayrollRunInput,
  CreateHrSalaryStructureInput,
  DecideHrPayrollRunInput,
  HrEmployeePayProfileDto,
  HrLoanDto,
  HrMyPayslipDto,
  HrPayrollConfigDto,
  HrPayrollExportDto,
  HrPayrollRunDto,
  HrSalaryStructureDto,
  MarkHrPayrollPaidInput,
  UpdateHrPayrollConfigInput,
  UpsertHrPayProfileInput,
} from "@school-kit/types";
import { apiFetch } from "./api-client";

export function getHrEntitlement(): Promise<HrEntitlementDto> {
  return apiFetch<HrEntitlementDto>("/hr/entitlement", { method: "GET" });
}

export function listHrDepartments(): Promise<HrDepartmentDto[]> {
  return apiFetch<HrDepartmentDto[]>("/hr/departments", { method: "GET" });
}

export function createHrDepartment(input: CreateHrDepartmentInput): Promise<HrDepartmentDto> {
  return apiFetch<HrDepartmentDto>("/hr/departments", { method: "POST", body: input });
}

export function listHrEmployees(query: { q?: string; departmentId?: string; status?: string } = {}): Promise<HrEmployeeDto[]> {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.departmentId) params.set("departmentId", query.departmentId);
  if (query.status) params.set("status", query.status);
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return apiFetch<HrEmployeeDto[]>(`/hr/employees${suffix}`, { method: "GET" });
}

export function getHrEmployee(id: string): Promise<HrEmployeeDetailDto> {
  return apiFetch<HrEmployeeDetailDto>(`/hr/employees/${id}`, { method: "GET" });
}

export function createHrEmployee(input: CreateHrEmployeeInput): Promise<HrEmployeeDetailDto> {
  return apiFetch<HrEmployeeDetailDto>("/hr/employees", { method: "POST", body: input });
}

export function updateHrEmployee(id: string, input: UpdateHrEmployeeInput): Promise<HrEmployeeDetailDto> {
  return apiFetch<HrEmployeeDetailDto>(`/hr/employees/${id}`, { method: "PATCH", body: input });
}

export function importHrEmployees(rows: CreateHrEmployeeInput[]): Promise<HrImportResultDto> {
  return apiFetch<HrImportResultDto>("/hr/employees/import", { method: "POST", body: { rows } });
}

export function confirmHrProbation(id: string): Promise<HrEmployeeDetailDto> {
  return apiFetch<HrEmployeeDetailDto>(`/hr/employees/${id}/probation/confirm`, { method: "POST", body: {} });
}

export function extendHrProbation(id: string, probationEndDate: string): Promise<HrEmployeeDetailDto> {
  return apiFetch<HrEmployeeDetailDto>(`/hr/employees/${id}/probation/extend`, { method: "POST", body: { probationEndDate } });
}

export function addHrDocument(employeeId: string, input: CreateHrDocumentInput): Promise<HrEmployeeDocumentDto> {
  return apiFetch<HrEmployeeDocumentDto>(`/hr/employees/${employeeId}/documents`, { method: "POST", body: input });
}

export function updateHrDocument(employeeId: string, documentId: string, input: UpdateHrDocumentInput): Promise<HrEmployeeDocumentDto> {
  return apiFetch<HrEmployeeDocumentDto>(`/hr/employees/${employeeId}/documents/${documentId}`, { method: "PATCH", body: input });
}

export function deleteHrDocument(employeeId: string, documentId: string): Promise<{ deleted: boolean }> {
  return apiFetch<{ deleted: boolean }>(`/hr/employees/${employeeId}/documents/${documentId}`, { method: "DELETE" });
}

export function addHrOnboardingTask(employeeId: string, input: CreateHrOnboardingTaskInput): Promise<HrOnboardingTaskDto> {
  return apiFetch<HrOnboardingTaskDto>(`/hr/employees/${employeeId}/onboarding-tasks`, { method: "POST", body: input });
}

export function updateHrOnboardingTask(employeeId: string, taskId: string, input: UpdateHrOnboardingTaskInput): Promise<HrOnboardingTaskDto> {
  return apiFetch<HrOnboardingTaskDto>(`/hr/employees/${employeeId}/onboarding-tasks/${taskId}`, { method: "PATCH", body: input });
}

export const listHrLeaveTypes = () => apiFetch<HrLeaveTypeDto[]>("/hr/leave/types", { method: "GET" });
export const createHrLeaveType = (input: CreateHrLeaveTypeInput) => apiFetch<HrLeaveTypeDto>("/hr/leave/types", { method: "POST", body: input });
export const getMyHrLeave = () => apiFetch<HrMyLeaveDto>("/hr/me/leave", { method: "GET" });
export const requestHrLeave = (input: CreateHrLeaveRequestInput) => apiFetch<HrLeaveRequestDto>("/hr/me/leave", { method: "POST", body: input });
export const cancelMyHrLeave = (id: string) => apiFetch<HrLeaveRequestDto>(`/hr/me/leave/${id}/cancel`, { method: "POST", body: {} });
export const listHrLeaveRequests = (status?: string) => apiFetch<HrLeaveRequestDto[]>(`/hr/leave/requests${status ? `?status=${status}` : ""}`, { method: "GET" });
export const decideHrLeave = (id: string, approve: boolean, note?: string) => apiFetch<HrLeaveRequestDto>(`/hr/leave/requests/${id}/${approve ? "approve" : "reject"}`, { method: "POST", body: { note } });
export const listHrAwayToday = () => apiFetch<HrAwayTodayDto[]>("/hr/leave/away-today", { method: "GET" });
export const listHrAttendanceExceptions = (date?: string) => apiFetch<HrAttendanceExceptionDto[]>(`/hr/attendance/exceptions${date ? `?date=${date}` : ""}`, { method: "GET" });
export const listHrCoverLessons = (employeeId: string, date: string) => apiFetch<HrCoverLessonDto[]>(`/hr/cover/lessons?employeeId=${employeeId}&date=${date}`, { method: "GET" });
export const assignHrCover = (input: AssignHrCoverInput) => apiFetch<unknown>("/hr/cover", { method: "POST", body: input });

// HR Phase 3 payroll. Money is integer kobo end to end; the UI formats to
// naira for display and converts typed naira back to kobo before sending.
export const getHrPayrollConfig = () =>
  apiFetch<HrPayrollConfigDto>("/hr/payroll/config", { method: "GET" });
export const updateHrPayrollConfig = (input: UpdateHrPayrollConfigInput) =>
  apiFetch<HrPayrollConfigDto>("/hr/payroll/config", { method: "PUT", body: input });

export const listHrSalaryStructures = () =>
  apiFetch<HrSalaryStructureDto[]>("/hr/payroll/structures", { method: "GET" });
export const createHrSalaryStructure = (input: CreateHrSalaryStructureInput) =>
  apiFetch<HrSalaryStructureDto>("/hr/payroll/structures", { method: "POST", body: input });

export const listHrPayProfiles = () =>
  apiFetch<HrEmployeePayProfileDto[]>("/hr/payroll/profiles", { method: "GET" });
export const upsertHrPayProfile = (employeeId: string, input: UpsertHrPayProfileInput) =>
  apiFetch<HrEmployeePayProfileDto>(`/hr/payroll/profiles/${employeeId}`, { method: "PUT", body: input });

export const listHrLoans = () =>
  apiFetch<HrLoanDto[]>("/hr/payroll/loans", { method: "GET" });
export const createHrLoan = (input: CreateHrLoanInput) =>
  apiFetch<HrLoanDto>("/hr/payroll/loans", { method: "POST", body: input });

export const listHrPayrollRuns = () =>
  apiFetch<HrPayrollRunDto[]>("/hr/payroll/runs", { method: "GET" });
export const createHrPayrollRun = (input: CreateHrPayrollRunInput) =>
  apiFetch<HrPayrollRunDto>("/hr/payroll/runs", { method: "POST", body: input });
export const getHrPayrollRun = (id: string) =>
  apiFetch<HrPayrollRunDto>(`/hr/payroll/runs/${id}`, { method: "GET" });
export const regenerateHrPayrollRun = (id: string) =>
  apiFetch<HrPayrollRunDto>(`/hr/payroll/runs/${id}/regenerate`, { method: "POST", body: {} });
export const adjustHrPayrollLine = (runId: string, lineId: string, input: AdjustHrPayrollLineInput) =>
  apiFetch<HrPayrollRunDto>(`/hr/payroll/runs/${runId}/lines/${lineId}`, { method: "PATCH", body: input });
export const submitHrPayrollRun = (id: string) =>
  apiFetch<HrPayrollRunDto>(`/hr/payroll/runs/${id}/submit`, { method: "POST", body: {} });
export const approveHrPayrollRun = (id: string, input: ApproveHrPayrollRunInput) =>
  apiFetch<HrPayrollRunDto>(`/hr/payroll/runs/${id}/approve`, { method: "POST", body: input });
export const rejectHrPayrollRun = (id: string, input: DecideHrPayrollRunInput) =>
  apiFetch<HrPayrollRunDto>(`/hr/payroll/runs/${id}/reject`, { method: "POST", body: input });
export const markHrPayrollRunPaid = (id: string, input: MarkHrPayrollPaidInput) =>
  apiFetch<HrPayrollRunDto>(`/hr/payroll/runs/${id}/mark-paid`, { method: "POST", body: input });

// Exports come back as a DTO carrying the CSV text (not a file download), so
// the caller turns `csv` into a Blob. Bank export needs payroll.transfer.
export const exportHrPayrollBank = (id: string, format: "generic" | "kobo") =>
  apiFetch<HrPayrollExportDto>(`/hr/payroll/runs/${id}/export/bank?format=${format}`, { method: "GET" });
export const exportHrPayrollRemittance = (id: string) =>
  apiFetch<HrPayrollExportDto>(`/hr/payroll/runs/${id}/export/remittance`, { method: "GET" });

export const listMyHrPayslips = () =>
  apiFetch<HrMyPayslipDto[]>("/hr/payroll/my-payslips", { method: "GET" });
