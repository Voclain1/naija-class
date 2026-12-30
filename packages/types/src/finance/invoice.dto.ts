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

/**
 * Sequence semantics (PR #605 phase 6, D-E01): 0 = current term invoice,
 * positive = supplementary, negative = re-keyed cancelled term history.
 * "HISTORY" is additive: older consumers that only distinguished
 * SUPPLEMENTARY keep working, and `isHistorical` carries the same fact for
 * consumers that cannot accept a new kind value.
 */
export type InvoiceKind = "TERM" | "SUPPLEMENTARY" | "HISTORY";

/**
 * The one human invoice reference (#634): "INV-9F2C1B7E". The invoice PDF
 * has always printed this form while the web list/CSV showed the bare hex
 * segment, so a parent quoting the paper and a bursar reading the screen
 * held two different-looking references for one bill. Derived from the id
 * (no stored number, no migration): stable for the life of the row, and
 * the full id stays the machine identifier in URLs and the CSV.
 */
export function invoiceReferenceFor(invoiceId: string): string {
  return `INV-${invoiceId.slice(0, 8).toUpperCase()}`;
}
export function invoiceKind(sequence: number): InvoiceKind {
  return sequence < 0 ? "HISTORY" : sequence === 0 ? "TERM" : "SUPPLEMENTARY";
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
  /** Lineage, populated (null when none) by staff detail AND list reads. */
  replacesInvoiceId?: string | null;
  replacementInvoiceId?: string | null;
  canRegenerate?: boolean;
  /** True for re-keyed cancelled history (stored sequence < 0). Additive. */
  isHistorical?: boolean;
  id: string;
  /** Human reference (invoiceReferenceFor), server-computed. Optional only
   *  for rolling deploy: older API responses omit it and clients derive it
   *  from `id` with the same helper. */
  reference?: string;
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
   * Stored sequence, reported truthfully (no clamp): 0 term, positive
   * supplementary, negative re-keyed cancelled history (see invoiceKind).
   */
  sequence: number;
  kind: InvoiceKind;
  items: InvoiceLineItemDto[];
  totalAmount: number;   // kobo
  totalDiscount: number; // kobo
  totalDue: number;      // kobo
  totalPaid: number;     // kobo — updated by slice 7 payment service
  /** Due before any approved adjustment; equals totalDue when unadjusted. */
  originalTotalDue: number; // kobo
  approvedAdjustmentDelta: number; // signed kobo, APPROVED only
  hasApprovedAdjustment: boolean;
  hasPendingAdjustment: boolean;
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
  /**
   * Explicit confirmation that a run in which EVERY new invoice would be
   * ₦0 is intended (a genuinely free term, or full scholarships/discounts
   * for every student). Without it the API refuses an all-₦0 run loudly
   * instead of silently "succeeding" when no fees are set. A mixed run
   * (some students pay, some are on a full waiver) needs no confirmation.
   */
  confirmZeroInvoices: z.literal(true).optional(),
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

// ---------------------------------------------------------------------------
// Regeneration (B5 historical fallback, PR #605 phase 6)
// ---------------------------------------------------------------------------

/** Why a student with no current ENROLLED enrolment may still owe this term. */
export const historicalRegenerationBases = [
  "WITHDRAWN_AFTER_BILLING",
  "GRADUATED_AFTER_BILLING",
  "TRANSFERRED_AFTER_BILLING",
  "TERM_COMPLETED_HISTORICAL",
] as const;
export type HistoricalRegenerationBasis = (typeof historicalRegenerationBases)[number];

/**
 * POST /invoices/:id/regenerate body. Empty/absent stays valid for the
 * standard path (exactly one current ENROLLED enrolment) so existing
 * clients keep working. The historical fallback (no current enrolment)
 * additionally requires reason + confirm + a basis that matches the
 * server-derived eligibility — the server never trusts the basis alone.
 */
export const regenerateInvoiceSchema = z.object({
  reason: z.string().trim().min(5).max(500).optional(),
  confirm: z.literal(true).optional(),
  historicalBasis: z.enum(historicalRegenerationBases).optional(),
}).refine((input) => Boolean(input.reason) === Boolean(input.confirm), {
  message: "Supply a reason and explicit confirmation together, or omit both.",
});
export type RegenerateInvoiceInput = z.infer<typeof regenerateInvoiceSchema>;

export type RegenerationEligibility =
  | "STANDARD_ENROLLED"
  | "HISTORICAL_FALLBACK"
  | "INELIGIBLE";

/** Impact preview shown before a replacement creates a new payable obligation. */
export interface RegenerateInvoicePreviewDto {
  sourceInvoiceId: string;
  studentId: string;
  termId: string;
  eligibility: RegenerationEligibility;
  /** Server-derived basis for the fallback; null on the standard path. */
  derivedBasis: HistoricalRegenerationBasis | null;
  requiresHistoricalConfirmation: boolean;
  snapshot: {
    classArmId: string | null;
    totalDue: number;
    issuedAt: Date | null;
    archivedAt: Date | null;
  };
  studentStatus: string | null;
  enrolmentStatus: string | null;
  enrolmentClassArmId: string | null;
  proposedClassArmId: string | null;
  armChangedFromSnapshot: boolean;
  /** Priced from current fees/discounts/charges for the proposed arm. */
  proposedTotalDue: number | null;
  totalDueDelta: number | null;
  chargesCarried: { count: number; totalKobo: number };
  previousPlan: { hadPlan: boolean };
  blockers: string[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Invoice adjustments (maker-checker, reversible, original preserved)
// ---------------------------------------------------------------------------

export type InvoiceAdjustmentStatus =
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "REJECTED"
  | "REVERSED";

export interface InvoiceAdjustmentDto {
  id: string;
  invoiceId: string;
  status: InvoiceAdjustmentStatus;
  deltaKobo: number;
  reason: string;
  originalTotalDueKobo: number;
  resultingTotalDueKobo: number;
  makerId: string;
  checkerId: string | null;
  decisionNote: string | null;
  decidedAt: Date | null;
  reversedById: string | null;
  reversalReason: string | null;
  reversedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** Caller may approve/reject: has approve permission and is not the maker. */
  canDecide: boolean;
  /** Caller may reverse: approved and has approve permission. The maker may
   *  only reverse their own adjustment as owner/admin with password re-auth. */
  canReverse: boolean;
  /** Applied immediately by an owner/admin direct discount (maker = checker). */
  appliedDirectly: boolean;
  /** Caller proposed/applied this adjustment. */
  isMaker: boolean;
  replayed?: boolean;
}

export const ProposeInvoiceAdjustmentSchema = z.object({
  deltaKobo: z.number().int().refine((v) => v !== 0, "Adjustment amount must not be zero"),
  reason: z.string().trim().min(3).max(500),
});
export type ProposeInvoiceAdjustmentInput = z.infer<typeof ProposeInvoiceAdjustmentSchema>;

export const DecideInvoiceAdjustmentSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
export type DecideInvoiceAdjustmentInput = z.infer<typeof DecideInvoiceAdjustmentSchema>;

export const ReverseInvoiceAdjustmentSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  // Required only when the maker reverses their own adjustment (owner/admin).
  currentPassword: z.string().min(1).max(200).optional(),
});

/**
 * Owner/admin direct discount on an existing invoice: no external (second
 * person) approval. The caller re-enters their password and explicitly
 * confirms; the adjustment is recorded APPROVED immediately with the
 * original invoice preserved. Bursar proposals keep maker-checker.
 */
export const DirectDiscountInvoiceSchema = z.object({
  amountKobo: z.number().int().positive(),
  reason: z.string().trim().min(3).max(500),
  currentPassword: z.string().min(1).max(200),
  confirmed: z.literal(true),
  idempotencyKey: z.string().uuid(),
});
export type DirectDiscountInvoiceInput = z.infer<typeof DirectDiscountInvoiceSchema>;
export type ReverseInvoiceAdjustmentInput = z.infer<typeof ReverseInvoiceAdjustmentSchema>;
