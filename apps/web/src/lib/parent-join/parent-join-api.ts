// Typed wrappers for the parent join link (docs/modules/parent-join-link.md).
import type {
  ApproveParentJoinRequestInput,
  ApproveParentJoinRequestResponse,
  BulkApproveParentJoinResponse,
  CreateParentJoinLinkResponse,
  ParentJoinLinkDto,
  ParentJoinRequestDto,
  ParentJoinRequestStatus,
  PublicParentJoinDto,
  SubmitParentJoinInput,
  SubmitParentJoinResponse,
} from "@school-kit/types";

import { apiFetch } from "../api-client";

// Admin surface (owner/admin).
export function createParentJoinLink(): Promise<CreateParentJoinLinkResponse> {
  return apiFetch<CreateParentJoinLinkResponse>("/parent-join/links", {
    method: "POST",
    body: {},
  });
}

export function listParentJoinLinks(): Promise<{ data: ParentJoinLinkDto[] }> {
  return apiFetch<{ data: ParentJoinLinkDto[] }>("/parent-join/links", { method: "GET" });
}

export function revokeParentJoinLink(id: string): Promise<ParentJoinLinkDto> {
  return apiFetch<ParentJoinLinkDto>(`/parent-join/links/${encodeURIComponent(id)}/revoke`, {
    method: "POST",
  });
}

export function listParentJoinRequests(
  status: ParentJoinRequestStatus = "PENDING",
): Promise<{ data: ParentJoinRequestDto[] }> {
  return apiFetch<{ data: ParentJoinRequestDto[] }>(
    `/parent-join/requests?status=${status}&limit=1000`,
    { method: "GET" },
  );
}

export function approveParentJoinRequest(
  id: string,
  input: ApproveParentJoinRequestInput,
): Promise<ApproveParentJoinRequestResponse> {
  return apiFetch<ApproveParentJoinRequestResponse>(
    `/parent-join/requests/${encodeURIComponent(id)}/approve`,
    { method: "POST", body: input },
  );
}

export function bulkApproveParentJoinStrong(): Promise<BulkApproveParentJoinResponse> {
  return apiFetch<BulkApproveParentJoinResponse>("/parent-join/requests/bulk-approve-strong", {
    method: "POST",
    body: {},
  });
}

export function rejectParentJoinRequest(id: string): Promise<ParentJoinRequestDto> {
  return apiFetch<ParentJoinRequestDto>(
    `/parent-join/requests/${encodeURIComponent(id)}/reject`,
    { method: "POST" },
  );
}

export function unlinkParentJoinRequest(id: string): Promise<ParentJoinRequestDto> {
  return apiFetch<ParentJoinRequestDto>(
    `/parent-join/requests/${encodeURIComponent(id)}/unlink`,
    { method: "POST" },
  );
}

// Public surface (the link token is the authorization).
export function getPublicParentJoin(token: string): Promise<PublicParentJoinDto> {
  return apiFetch<PublicParentJoinDto>(`/parent-join/${encodeURIComponent(token)}`, {
    method: "GET",
    notifyOnUnauthorized: false,
  });
}

export function submitParentJoin(
  token: string,
  input: SubmitParentJoinInput,
): Promise<SubmitParentJoinResponse> {
  return apiFetch<SubmitParentJoinResponse>(`/parent-join/${encodeURIComponent(token)}/submit`, {
    method: "POST",
    body: input,
    notifyOnUnauthorized: false,
  });
}
