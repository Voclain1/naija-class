import type {
  ApproveBankTransferClaimV12Input,
  BankTransferDuplicateReviewInput,
  BankTransferDuplicateReviewResultDto,
  BankTransferPendingCountsDto,
  ApproveBankTransferClaimResultDto,
  BankTransferClaimStatus,
  BankTransferProofStatus,
  BankTransferSettingsDto,
  PaginatedStaffBankTransferClaimsDto,
  RejectBankTransferClaimInput,
  StaffBankTransferClaimDto,
  SectionSettlementSettingsDto,
  SettlementSection,
  UpdateBankTransferSettingsInput,
  UpdateSectionSettlementInput,
} from "@school-kit/types";
import { downloadApiFile } from "../file-download";
import { apiFetch } from "../api-client";

const root = "/finance/bank-transfers";
const settings = "/finance/bank-transfer/settings";
const claimPath = (id: string) => `${root}/${encodeURIComponent(id)}`;

export const getTransferSettings = (signal?: AbortSignal) => apiFetch<BankTransferSettingsDto>(settings, { signal });
export const updateTransferSettings = (body: UpdateBankTransferSettingsInput) =>
  apiFetch<BankTransferSettingsDto>(settings, { method: "PUT", body });
export const listTransferClaims = ({ status, page, limit, invoiceId, signal }: {
  status?: BankTransferClaimStatus; page: number; limit: number; invoiceId?: string; signal?: AbortSignal;
}) => {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (status) params.set("status", status);
  if (invoiceId) params.set("invoiceId", invoiceId);
  return apiFetch<PaginatedStaffBankTransferClaimsDto>(`${root}?${params}`, { signal });
};
export const getTransferClaim = (id: string, signal?: AbortSignal) => apiFetch<StaffBankTransferClaimDto>(claimPath(id), { signal });
export const downloadTransferProof = (id: string, extension: string) =>
  downloadApiFile(`${claimPath(id)}/proof/download`, `transfer-proof.${extension}`);
export const rescanTransferProof = (id: string) =>
  apiFetch<{ proofStatus: BankTransferProofStatus | null; removed: boolean }>(`${claimPath(id)}/proof/rescan`, { method: "POST" });
export const approveTransferClaim = (id: string, body: ApproveBankTransferClaimV12Input) =>
  apiFetch<ApproveBankTransferClaimResultDto>(`${claimPath(id)}/approve`, { method: "POST", body });
export const rejectTransferClaim = (id: string, body: RejectBankTransferClaimInput) =>
  apiFetch<StaffBankTransferClaimDto>(`${claimPath(id)}/reject`, { method: "POST", body });
export const retryTransferReceipt = (id: string) =>
  apiFetch<{ receiptIssued: boolean; receiptNumber: string | null }>(`${claimPath(id)}/receipt/retry`, { method: "POST" });


export const reviewTransferDuplicates = (id: string, body: BankTransferDuplicateReviewInput) =>
  apiFetch<BankTransferDuplicateReviewResultDto>(`${claimPath(id)}/duplicate-review`, { method: "POST", body });

export const getPendingTransferCounts = (ids: string[], signal?: AbortSignal) =>
  apiFetch<BankTransferPendingCountsDto>(`${root}/pending-counts?${new URLSearchParams({ invoiceIds: ids.join(",") })}`, { signal });

export const getSectionSettlements = (signal?: AbortSignal) =>
  apiFetch<SectionSettlementSettingsDto>(`${settings}/sections`, { signal });
export const updateSectionSettlement = (section: SettlementSection, body: UpdateSectionSettlementInput) =>
  apiFetch<SectionSettlementSettingsDto>(`${settings}/sections/${section}`, { method: "PUT", body });
export const deleteSectionSettlement = (section: SettlementSection, currentPassword: string) =>
  apiFetch<SectionSettlementSettingsDto>(`${settings}/sections/${section}`, {
    method: "DELETE",
    body: { currentPassword },
  });
