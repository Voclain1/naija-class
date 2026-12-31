// Typed wrappers for the staff join link (docs/modules/staff-join-link.md).
import type {
  ApproveStaffJoinRequestInput,
  ApproveStaffJoinRequestResponse,
  CreateStaffJoinLinkResponse,
  PublicStaffJoinDto,
  StaffJoinLinkDto,
  StaffJoinRequestDto,
  SubmitStaffJoinInput,
} from "@school-kit/types";

import { apiFetch } from "../api-client";

// Admin surface (owner/admin).
export function createStaffJoinLink(): Promise<CreateStaffJoinLinkResponse> {
  return apiFetch<CreateStaffJoinLinkResponse>("/staff-join/links", {
    method: "POST",
    body: {},
  });
}

export function listStaffJoinLinks(): Promise<{ data: StaffJoinLinkDto[] }> {
  return apiFetch<{ data: StaffJoinLinkDto[] }>("/staff-join/links", { method: "GET" });
}

export function revokeStaffJoinLink(id: string): Promise<StaffJoinLinkDto> {
  return apiFetch<StaffJoinLinkDto>(`/staff-join/links/${encodeURIComponent(id)}/revoke`, {
    method: "POST",
  });
}

export function listStaffJoinRequests(): Promise<{ data: StaffJoinRequestDto[] }> {
  return apiFetch<{ data: StaffJoinRequestDto[] }>("/staff-join/requests?status=PENDING", {
    method: "GET",
  });
}

export function approveStaffJoinRequest(
  id: string,
  input: ApproveStaffJoinRequestInput,
): Promise<ApproveStaffJoinRequestResponse> {
  return apiFetch<ApproveStaffJoinRequestResponse>(
    `/staff-join/requests/${encodeURIComponent(id)}/approve`,
    { method: "POST", body: input },
  );
}

export function rejectStaffJoinRequest(id: string): Promise<StaffJoinRequestDto> {
  return apiFetch<StaffJoinRequestDto>(
    `/staff-join/requests/${encodeURIComponent(id)}/reject`,
    { method: "POST" },
  );
}

// Public surface (the link token is the authorization).
export function getPublicStaffJoin(token: string): Promise<PublicStaffJoinDto> {
  return apiFetch<PublicStaffJoinDto>(`/staff-join/${encodeURIComponent(token)}`, {
    method: "GET",
    notifyOnUnauthorized: false,
  });
}

export function submitStaffJoin(
  token: string,
  input: SubmitStaffJoinInput,
): Promise<StaffJoinRequestDto> {
  return apiFetch<StaffJoinRequestDto>(`/staff-join/${encodeURIComponent(token)}/submit`, {
    method: "POST",
    body: input,
    notifyOnUnauthorized: false,
  });
}
