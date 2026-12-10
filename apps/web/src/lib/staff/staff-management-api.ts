import type {
  ConfirmReactivateInput, ConfirmRoleChangeInput, ConfirmSuspendInput, ListStaffQuery,
  RevokeSessionsInput, RoleChangeBody, StaffActivityResponse, StaffDetailDto,
  StaffListItemDto, StaffListResponse, StaffOperation, StaffOperationOutcomeDto,
  StaffOperationPreviewDto, StaffRoleCatalogueResponse, UpdateStaffInput,
} from "@school-kit/types";

import { apiFetch } from "../api-client";

const staffPath = (id: string) => `/staff/${encodeURIComponent(id)}`;

export function listManagedStaff(query: ListStaffQuery, signal?: AbortSignal) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) params.set(name, String(value));
  }
  return apiFetch<StaffListResponse>(`/staff?${params}`, { signal });
}

// Class filtering, combined invitation ordering and export need all matches.
// A partial response must never feed totals or export.
export async function loadManagedStaff(signal?: AbortSignal) {
  const rows = new Map<string, StaffListItemDto>();
  for (let page = 1; page <= 10_000; page++) {
    const result = await listManagedStaff({ lifecycle: "ALL", page, pageSize: 100 }, signal);
    for (const row of result.data) rows.set(row.id, row);
    if (page * result.meta.pageSize >= result.meta.total) {
      if (rows.size !== result.meta.total) throw new Error("The staff directory changed while loading. Try again.");
      return [...rows.values()];
    }
    if (!result.data.length) break;
  }
  throw new Error("Could not load the complete staff directory. Try again.");
}

export const getManagedStaff = (id: string) => apiFetch<StaffDetailDto>(staffPath(id));

type EditableStaffFields = Omit<UpdateStaffInput, "email" | "reason" | "currentPassword">;

export const updateManagedStaff = (id: string, body: EditableStaffFields) =>
  apiFetch<StaffOperationOutcomeDto>(staffPath(id), { method: "PATCH", body });

export const getStaffRoles = () => apiFetch<StaffRoleCatalogueResponse>("/staff/roles");
export const getStaffActivity = (id: string, page: number, signal?: AbortSignal) =>
  apiFetch<StaffActivityResponse>(`${staffPath(id)}/activity?page=${page}`, { signal });

const operationPaths: Record<StaffOperation, string> = {
  CHANGE_ROLES: "roles",
  SUSPEND: "suspend",
  REACTIVATE: "reactivate",
};

export function previewStaffOperation(id: string, operation: StaffOperation, body: RoleChangeBody = {}) {
  return apiFetch<StaffOperationPreviewDto>(`${staffPath(id)}/${operationPaths[operation]}/preview`, { method: "POST", body });
}

export function confirmStaffOperation(
  id: string,
  operation: StaffOperation,
  body: ConfirmRoleChangeInput | ConfirmSuspendInput | ConfirmReactivateInput,
  key: string,
) {
  return apiFetch<StaffOperationOutcomeDto>(`${staffPath(id)}/${operationPaths[operation]}`, {
    method: "POST",
    body,
    headers: { "Idempotency-Key": key },
  });
}

export const revokeStaffSessions = (id: string, body: RevokeSessionsInput) =>
  apiFetch<StaffOperationOutcomeDto>(`${staffPath(id)}/sessions/revoke`, { method: "POST", body });
