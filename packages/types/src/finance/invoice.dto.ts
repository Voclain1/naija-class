import { z } from "zod";

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

// Bills that can still take a payment. The record forms and the unpaid
// filter on GET /invoices share this one list.
export const PAYABLE_INVOICE_STATUSES = ["ISSUED", "PARTIALLY_PAID", "OVERDUE"] as const;

export const INVOICE_STATUSES_HIDDEN_FROM_FAMILIES = ["DRAFT", "CANCELLED"] as const;

export const invoiceStatusValues = [
  "DRAFT",
  "ISSUED",
  "PARTIALLY_PAID",
  "PAID",
  "OVERDUE",
  "CANCELLED",
  "REFUNDED",
] as const;
export type InvoiceStatus = (typeof invoiceStatusValues)[number];

/** Amount that can still be collected, independent of the original invoice snapshot. */
export function invoicePayableBalance({ status, totalDue, totalPaid }: {
  status: string; totalDue: number; totalPaid: number;
}): number {
  return PAYABLE_INVOICE_STATUSES.some((payable) => payable === status)
    ? Math.max(0, totalDue - totalPaid)
    : 0;
}

export type InvoiceKind = "TERM" | "SUPPLEMENTARY";
export function invoiceKind(sequence: number): InvoiceKind {
  return sequence <= 0 ? "TERM" : "SUPPLEMENTARY";
}

// ---------------------------------------------------------------------------
// Snapshot types — frozen at issue time, never mutated by service layer
// ---------------------------------------------------------------------------

export interface DiscountSnapshotDto {
  ruleId: string;
  ruleName: string;
  discountAmount: number; // kobo — individual rule's contribution before stacking cap
}

export interface InvoiceLineItemDto {
  /** The fee item this line came from; null on a student-charge line. */
  feeItemId: string | null;
  /**
   * Phase 9 / CP5.1 — the student charge this line came from; absent on a
   * fee-item line (and on every invoice issued before charges existed).
   * Discounts never apply to a charge line.
   */
  chargeId?: string | null;
  categoryName: string;
  feeName: string;
  amount: number; // kobo — original fee item amount (frozen)
  discountsApplied: DiscountSnapshotDto[];
  netAmount: number; // kobo — amount minus capped stacked discount, always >= 0
}

// ---------------------------------------------------------------------------
// Response DTO
// ---------------------------------------------------------------------------

export interface InvoiceDto {
  archivedAt?: Date | null;
  replacesInvoiceId?: string | null;
  replacementInvoiceId?: string | null;
  canRegenerate?: boolean;
  id: string;
  schoolId: string;
  studentId: string;
  /**
   * Tenant-scoped server resolution of `studentId` — the same contract
   * `issuedByName` established: consumers must never render the raw student
   * id as a human-facing fallback. Null only when the student row has since
   * been hard-deleted; the UI shows "Unknown student" in that case, not a
   * UUID. Batched per page (one findMany, no N+1) in
   * InvoiceGenerationService.resolveStudentIdentities.
   */
  studentName: string | null;
  /**
   * The school's own admission number for `studentId` — free text, unique
   * per school. Secondary identity: what a bursar reads out on the phone
   * when two children share a name. Null under the same condition as
   * `studentName`.
   */
  admissionNumber: string | null;
  termId: string;
  academicYearId: string;
  /** Immutable issuance-time arm snapshot; null only for unresolved legacy rows. */
  classArmId: string | null;
  status: InvoiceStatus;
  /**
   * Phase 9 / CP5.1 — 0 is the term invoice; 1, 2, … are supplementary
   * invoices for charges raised after it went out.
   */
  sequence: number;
  kind: InvoiceKind;
  items: InvoiceLineItemDto[];
  totalAmount: number;   // kobo
  totalDiscount: number; // kobo
  totalDue: number;      // kobo
  totalPaid: number;     // kobo — updated by slice 7 payment service
  dueDate: string | null; // ISO date string (DATE col, no time)
  issuedAt: Date | null;
  issuedBy: string | null;
  // Tenant-scoped server resolution of `issuedBy`. Consumers must never
  // render the raw user id as a human-facing fallback.
  issuedByName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Request schemas
// ---------------------------------------------------------------------------

export const generateInvoicesSchema = z.object({
  termId: z.string().uuid(),
  classArmId: z.string().uuid(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "dueDate must be YYYY-MM-DD").optional(),
});
export type GenerateInvoicesInput = z.infer<typeof generateInvoicesSchema>;

export const previewInvoicesSchema = z.object({
  termId: z.string().uuid(),
  classArmId: z.string().uuid(),
});
export type PreviewInvoicesInput = z.infer<typeof previewInvoicesSchema>;

export const listInvoicesSchema = z.object({
  archived: z.enum(["true", "false"]).optional(),
  termId: z.string().uuid().optional(),
  classArmId: z.string().uuid().optional(),
  studentId: z.string().uuid().optional(),
  status: z.enum(invoiceStatusValues).optional(),
  // Record payment (2026-10-30): find a student's bills by name or admission number, without student.read — a bursar holds invoice.read only. Matches the student, not the bill, and returns that student's bills.
  search: z.string().trim().min(2).max(100).optional(),
  // Only bills that can still take a payment (ISSUED, PARTIALLY_PAID, OVERDUE).
  unpaid: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(200).default(50),
});
export type ListInvoicesInput = z.infer<typeof listInvoicesSchema>;

// ---------------------------------------------------------------------------
// Response shapes for generate / preview
// ---------------------------------------------------------------------------

export interface PreviewLineDto {
  studentId: string;
  /** See InvoiceDto.studentName — same resolution, same batching. */
  studentName: string | null;
  /** See InvoiceDto.admissionNumber. */
  admissionNumber: string | null;
  feeItemCount: number;
  /** Phase 9 / CP5.1 — the student's OPEN charges for the term, billed with the fees. */
  chargeCount: number;
  totalAmount: number;   // kobo
  totalDiscount: number; // kobo
  totalDue: number;      // kobo
  /**
   * True when this student already has an invoice for this term, and will
   * therefore be SKIPPED by `POST /invoices/arm/generate` rather than billed.
   *
   * Added for F-34. Preview used to list every enrolled student with no way
   * to tell which ones generation would actually create, so a review built on
   * it overstated both the count and the naira total — on a re-run of an
   * already-billed arm it would promise "30 students, ₦1,350,000" when the
   * true answer was "0 created, 30 skipped".
   *
   * Computed by the server with the same eligibility rules as generation.
   * A cancelled term invoice without payments is eligible for replacement.
   */
  alreadyInvoiced: boolean;
}

export interface GenerateInvoicesResponseDto {
  created: number;
  skipped: number;
  invoices: InvoiceDto[];
}

/**
 * POST /invoices/:id/regenerate response (PR #605 phase 2, spec §7.1).
 * The replacement invoice plus what moved onto it: the OPEN charges the
 * cancel had released (count + total kobo, carried onto the replacement by
 * generateForArmInTransaction) and whether the cancelled invoice had an
 * instalment plan — so staff can prompt the guardian to request a new plan
 * for the replacement. Nothing is auto-copied to the replacement.
 */
export interface RegenerateInvoiceResponseDto {
  invoice: InvoiceDto;
  replacesInvoiceId: string;
  chargesCarried: { count: number; totalKobo: number };
  previousPlan: { hadPlan: boolean };
}

export interface PaginatedInvoicesDto {
  data: InvoiceDto[];
  total: number;
  page: number;
  limit: number;
}
