import type {
  ApproveBankTransferClaimInput,
  ApproveBankTransferClaimResultDto,
  BankTransferClaimStatus,
  BankTransferProofUrlDto,
  BankTransferSettingsDto,
  PaginatedStaffBankTransferClaimsDto,
  RejectBankTransferClaimInput,
  StaffBankTransferClaimDto,
  UpdateBankTransferSettingsInput,
} from "@school-kit/types";
import { apiFetch } from "../api-client";

const root = "/finance/bank-transfers";
const settings = "/finance/bank-transfer/settings";
const claimPath = (id: string) => `${root}/${encodeURIComponent(id)}`;

export const getTransferSettings = (signal?: AbortSignal) => apiFetch<BankTransferSettingsDto>(settings, { signal });
export const updateTransferSettings = (body: UpdateBankTransferSettingsInput) =>
  apiFetch<BankTransferSettingsDto>(settings, { method: "PUT", body, notifyOnUnauthorized: false });
export const listTransferClaims = ({ status, page, limit, invoiceId, signal }: {
  status?: BankTransferClaimStatus; page: number; limit: number; invoiceId?: string; signal?: AbortSignal;
}) => {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (status) params.set("status", status);
  if (invoiceId) params.set("invoiceId", invoiceId);
  return apiFetch<PaginatedStaffBankTransferClaimsDto>(`${root}?${params}`, { signal });
};
export const getTransferClaim = (id: string, signal?: AbortSignal) => apiFetch<StaffBankTransferClaimDto>(claimPath(id), { signal });
export const getTransferProof = (id: string) => apiFetch<BankTransferProofUrlDto>(`${claimPath(id)}/proof`);
export const approveTransferClaim = (id: string, body: ApproveBankTransferClaimInput) =>
  apiFetch<ApproveBankTransferClaimResultDto>(`${claimPath(id)}/approve`, { method: "POST", body });
export const rejectTransferClaim = (id: string, body: RejectBankTransferClaimInput) =>
  apiFetch<StaffBankTransferClaimDto>(`${claimPath(id)}/reject`, { method: "POST", body });
export const retryTransferReceipt = (id: string) =>
  apiFetch<{ receiptIssued: boolean; receiptNumber: string | null }>(`${claimPath(id)}/receipt/retry`, { method: "POST" });
