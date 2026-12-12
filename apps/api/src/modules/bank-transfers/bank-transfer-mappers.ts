import type {
  BankTransferRejectReason,
  ParentBankTransferClaimDto,
} from "@school-kit/types";
import { BANK_TRANSFER_LIMITS } from "@school-kit/types";

export interface ClaimRow {
  id: string;
  checkoutId: string;
  invoiceId: string;
  installmentId: string | null;
  studentId: string;
  guardianId: string | null;
  publicLinkId: string | null;
  status: string;
  claimedKobo: number;
  payerName: string;
  transferredAt: Date;
  bankReference: string | null;
  proofExt: string | null;
  proofMime: string | null;
  proofStatus: string | null;
  paidToPreviousAccount: boolean;
  resubmissionOf: string | null;
  decidedAt: Date | null;
  decidedBy: string | null;
  verifiedKobo: number | null;
  appliedKobo: number | null;
  bankTxnId: string | null;
  bankTxnNorm: string | null;
  bankCreditedAt: Date | null;
  paymentId: string | null;
  rejectReason: string | null;
  rejectNote: string | null;
  allowResubmission: boolean;
  identifierKind: string | null;
  identifierSource: string | null;
  statementVerified: boolean;
  duplicateReview: unknown;
  createdAt: Date;
}

export function canResubmitClaim(
  claim: Pick<ClaimRow, "status" | "allowResubmission" | "decidedAt">,
  chainLength: number,
  alreadyResubmitted: boolean,
  now: Date = new Date(),
): boolean {
  if (claim.status !== "REJECTED" || !claim.allowResubmission || !claim.decidedAt || alreadyResubmitted) return false;
  if (chainLength > BANK_TRANSFER_LIMITS.maxResubmissions) return false;
  const windowMs = BANK_TRANSFER_LIMITS.resubmissionWindowDays * 86_400_000;
  return now.getTime() - claim.decidedAt.getTime() <= windowMs;
}

export function toParentClaimDto(
  claim: ClaimRow,
  receiptIssued: boolean,
  canResubmit: boolean,
  // Current invoice status, read by the caller (PR #605 phase 2, C6): a
  // resubmission accepted against a dead invoice must SAY so on the DTO.
  invoiceStatus: string,
): ParentBankTransferClaimDto {
  return {
    id: claim.id,
    checkoutId: claim.checkoutId,
    invoiceId: claim.invoiceId,
    installmentId: claim.installmentId,
    status: claim.status as ParentBankTransferClaimDto["status"],
    claimedKobo: claim.claimedKobo,
    payerName: claim.payerName,
    transferredAt: claim.transferredAt.toISOString(),
    bankReference: claim.bankReference,
    hasProof: claim.proofExt !== null,
    proofStatus: claim.proofStatus as ParentBankTransferClaimDto["proofStatus"],
    paidToPreviousAccount: claim.paidToPreviousAccount,
    submittedAt: claim.createdAt.toISOString(),
    confirmedKobo: claim.status === "APPROVED" ? claim.verifiedKobo : null,
    appliedKobo: claim.status === "APPROVED" ? claim.appliedKobo : null,
    receiptAvailable: claim.status === "APPROVED" && receiptIssued,
    // Only an APPROVED claim has a payment to hand out; the guardian receipt
    // endpoint re-checks guardian, student and payment on every download.
    paymentId: claim.status === "APPROVED" ? claim.paymentId : null,
    rejectReasonCode: claim.status === "REJECTED" ? (claim.rejectReason as BankTransferRejectReason | null) : null,
    rejectNote: claim.status === "REJECTED" ? claim.rejectNote : null,
    canResubmit,
    resubmissionOf: claim.resubmissionOf,
    decidedAt: claim.decidedAt ? claim.decidedAt.toISOString() : null,
    invoiceStatus,
    invoiceWithdrawn: invoiceStatus === "CANCELLED" || invoiceStatus === "DRAFT",
  };
}
