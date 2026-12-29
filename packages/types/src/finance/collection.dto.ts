import { z } from "zod";

// Collection alternative (docs/modules/collection-alternative.md): a static
// portal wallet identity parents can fund by direct transfer to the school's
// own settlement account, with a reference that evidently carries the
// student's identity. This is the foundation the future per-student virtual
// account rail plugs into — same wallet, same ledger, same reconciliation.

const slugPart = (value: string, max: number): string =>
  value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, max).replace(/-+$/g, "");

/** Two-character checksum so a mistyped narration is detectable, not guessed. */
export function collectionReferenceChecksum(body: string): string {
  let hash = 0;
  for (const ch of body) hash = (hash * 31 + ch.charCodeAt(0)) % 1296;
  return hash.toString(36).toUpperCase().padStart(2, "0");
}

export interface CollectionIdentityInput {
  schoolSlug: string;
  schoolName: string;
  admissionNumber: string;
  firstName: string;
  lastName: string;
}

/**
 * Evidently-clear static reference, e.g.
 * `STPAUL-2026-001-AMARA-OKAFOR-K7`. School, admission number and student
 * name are readable by the parent before paying and by the bursar on the
 * bank statement; the checksum catches transcription errors.
 */
export function buildCollectionReference(input: CollectionIdentityInput): string {
  const body = [
    slugPart(input.schoolSlug || input.schoolName, 12) || "SCHOOL",
    slugPart(input.admissionNumber, 20) || "NO-ADMISSION",
    slugPart(`${input.firstName} ${input.lastName}`, 28) || "STUDENT",
  ].join("-");
  return `${body}-${collectionReferenceChecksum(body)}`;
}

export interface ParsedCollectionReference {
  reference: string;
  schoolPart: string;
  admissionPart: string;
  checksumValid: boolean;
}

/** Extract a collection reference from free-text bank narration, or null. */
export function parseCollectionReference(narration: string): ParsedCollectionReference | null {
  const match = narration.toUpperCase().match(/[A-Z0-9]+(?:-[A-Z0-9]+){3,}/);
  if (!match) return null;
  const reference = match[0];
  const parts = reference.split("-");
  const checksum = parts[parts.length - 1]!;
  const body = parts.slice(0, -1).join("-");
  return {
    reference,
    schoolPart: parts[0]!,
    // Admission may itself contain hyphens; the name slug is the tail.
    admissionPart: parts.slice(1, -1).join("-"),
    checksumValid: checksum === collectionReferenceChecksum(body),
  };
}

export const recordInboundCreditSchema = z.object({
  amountKobo: z.number().int().positive().max(2_147_483_647),
  narration: z.string().trim().min(1).max(500),
  payerName: z.string().trim().min(1).max(200),
  bankReference: z.string().trim().min(1).max(200),
  creditedAt: z.string().datetime(),
  /** Bursar override when narration reference is missing/wrong. */
  studentId: z.string().uuid().optional(),
}).strict();
export type RecordInboundCreditInput = z.infer<typeof recordInboundCreditSchema>;

export const resolveInboundCreditSchema = z.object({
  studentId: z.string().uuid(),
  reason: z.string().trim().min(1).max(500),
}).strict();
export type ResolveInboundCreditInput = z.infer<typeof resolveInboundCreditSchema>;

export interface CollectionSettlementDto {
  bankName: string;
  accountName: string;
  accountNumber: string;
}

export interface CollectionIdentityDto {
  studentId: string;
  studentName: string;
  admissionNumber: string;
  schoolName: string;
  /** Static portal-wallet reference parents put in transfer narration. */
  reference: string;
  displayName: string;
  walletBalanceKobo: number;
  walletEnabled: boolean;
  settlement: CollectionSettlementDto | null;
  virtualAccount: {
    status: "DISABLED" | "PENDING" | "ACTIVE" | "DEACTIVATED";
    accountNumber: string | null;
    displayName: string | null;
    provider: string | null;
  };
}

export type CollectionTransactionType =
  | "PAYMENT" | "WALLET_TOPUP" | "BANK_CLAIM" | "REFUND" | "INBOUND_CREDIT";

export interface CollectionTransactionDto {
  id: string;
  type: CollectionTransactionType;
  status: string;
  studentId: string | null;
  invoiceId: string | null;
  studentName: string | null;
  admissionNumber: string | null;
  amountKobo: number;
  reference: string | null;
  receiptNumber: string | null;
  occurredAt: string;
}

export const collectionTransactionsQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict().refine((q) => !q.from || !q.to || q.from <= q.to, "from must be on or before to");
export type CollectionTransactionsQuery = z.infer<typeof collectionTransactionsQuerySchema>;

export interface CollectionTransactionsDto {
  window: { from: string | null; to: string | null; timezone: "Africa/Lagos" };
  hasMore: boolean;
  rows: CollectionTransactionDto[];
  summary: {
    collectedKobo: number;
    walletTopUpsKobo: number;
    pendingClaims: number;
    unmatchedCredits: number;
    refundsKobo: number;
  };
  reconciliation: {
    matchedKobo: number;
    unmatchedKobo: number;
    duplicateCredits: number;
  };
}

/** One labelled fact in the transaction-detail slideover (server-formatted). */
export interface CollectionTransactionDetailFieldDto {
  label: string;
  value: string;
}

/** A link from one transaction to a related one (e.g. refund -> payment). */
export interface CollectionTransactionRelatedDto {
  label: string;
  type: CollectionTransactionType;
  id: string;
}

/**
 * Full detail for one collection transaction, for the Finance detail
 * slideover. Every kind (wallet top-up, invoice payment, bank-transfer
 * claim, refund, inbound credit) returns the same shape; kind-specific
 * facts ride in `details` so the slideover never re-derives money or
 * status from raw rows. `canResolve` is true only for an inbound credit
 * that still needs a student (unmatched, or matched but not yet granted).
 */
export interface CollectionTransactionDetailDto {
  id: string;
  type: CollectionTransactionType;
  occurredAt: string;
  student: { id: string; name: string; admissionNumber: string | null } | null;
  invoice: {
    id: string;
    status: string;
    totalDueKobo: number;
    totalPaidKobo: number;
    balanceKobo: number;
  } | null;
  amountKobo: number;
  status: string;
  reference: string | null;
  receiptNumber: string | null;
  /** Payment that carries the receipt, when one exists. */
  paymentId: string | null;
  canResolve: boolean;
  details: CollectionTransactionDetailFieldDto[];
  related: CollectionTransactionRelatedDto[];
}
