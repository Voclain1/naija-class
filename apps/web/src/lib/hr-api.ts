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
