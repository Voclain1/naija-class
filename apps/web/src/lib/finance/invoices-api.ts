import type {
  CreatePublicPaymentLinkInput,
  GenerateInvoicesInput,
  GenerateInvoicesResponseDto,
  InvoiceAdjustmentDto,
  InvoiceDto,
  InvoiceStatus,
  PaymentLinkStateDto,
  PaginatedInvoicesDto,
  PreviewLineDto,
  PublicPaymentLinkCreatedDto,
  PublicPaymentLinkDto,
  RegenerateInvoiceResponseDto,
  RegenerateInvoiceInput,
  RegenerateInvoicePreviewDto,
} from "@school-kit/types";

import { apiFetch, apiFetchResponse } from "../api-client";
import { saveResponseAsFile } from "../file-download";

export function previewInvoices(params: {
  termId: string;
  classArmId: string;
}): Promise<PreviewLineDto[]> {
  const qs = new URLSearchParams({ termId: params.termId, classArmId: params.classArmId });
  return apiFetch<PreviewLineDto[]>(`/invoices/arm/preview?${qs}`, { method: "GET" });
}

export function generateInvoices(
  input: GenerateInvoicesInput,
): Promise<GenerateInvoicesResponseDto> {
  return apiFetch<GenerateInvoicesResponseDto>("/invoices/arm/generate", {
    method: "POST",
    body: input,
  });
}

export function listInvoices(options: {
  termId?: string;
  classArmId?: string;
  studentId?: string;
  status?: InvoiceStatus;
  archived?: boolean;
  /** Student name or admission number (Record payment). */
  search?: string;
  /** Only bills that can still take a payment. */
  unpaid?: boolean;
  page?: number;
  limit?: number;
} = {}): Promise<PaginatedInvoicesDto> {
  const params = new URLSearchParams();
  if (options.termId) params.set("termId", options.termId);
  if (options.classArmId) params.set("classArmId", options.classArmId);
  if (options.studentId) params.set("studentId", options.studentId);
  if (options.archived) params.set("archived", "true");
  if (options.status) params.set("status", options.status);
  if (options.search) params.set("search", options.search);
  if (options.unpaid) params.set("unpaid", "true");
  if (options.page !== undefined) params.set("page", String(options.page));
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const qs = params.toString() ? `?${params.toString()}` : "";
  return apiFetch<PaginatedInvoicesDto>(`/invoices${qs}`, { method: "GET" });
}

export function getInvoice(id: string): Promise<InvoiceDto> {
  return apiFetch<InvoiceDto>(`/invoices/${id}`, { method: "GET" });
}

export function cancelInvoice(id: string): Promise<InvoiceDto> {
  return apiFetch<InvoiceDto>(`/invoices/${id}/cancel`, { method: "POST" });
}

/**
 * Canonical Checkout 2.0 staff payment links (docs/checkout-v2-api.md).
 * Creation returns the token-bearing SchoolKit /pay/... URL exactly once;
 * listing returns metadata only and can never recover that URL. Reissue is
 * an explicit new creation. Revoke is by the listed link's explicit id.
 */
export function createPublicPaymentLink(
  invoiceId: string,
  // The schema supplies the validityDays default server-side, so both
  // fields are optional on the wire even though the parsed type is not.
  input: Partial<CreatePublicPaymentLinkInput> = {},
): Promise<PublicPaymentLinkCreatedDto> {
  return apiFetch<PublicPaymentLinkCreatedDto>(
    `/finance/invoices/${encodeURIComponent(invoiceId)}/public-links`,
    { method: "POST", body: input },
  );
}

export function listPublicPaymentLinks(invoiceId: string): Promise<PublicPaymentLinkDto[]> {
  return apiFetch<PublicPaymentLinkDto[]>(
    `/finance/invoices/${encodeURIComponent(invoiceId)}/public-links`,
    { method: "GET" },
  );
}

export function revokePublicPaymentLink(linkId: string): Promise<PublicPaymentLinkDto> {
  return apiFetch<PublicPaymentLinkDto>(
    `/finance/public-links/${encodeURIComponent(linkId)}/revoke`,
    { method: "POST" },
  );
}

/**
 * LEGACY provider payment requests. These endpoints only manage requests
 * issued before Checkout 2.0; they are not a sharing path. New links are
 * created with createPublicPaymentLink above, and a legacy URL must never
 * be presented as the default way to pay.
 */
export function getLegacyPaymentRequest(id: string, installmentId?: string): Promise<PaymentLinkStateDto> {
  return apiFetch<PaymentLinkStateDto>(`/invoices/${encodeURIComponent(id)}${installmentId ? `/installments/${encodeURIComponent(installmentId)}` : ""}/payment-link`, {
    method: "GET",
  });
}

export function archiveLegacyPaymentRequest(id: string, installmentId?: string): Promise<PaymentLinkStateDto> {
  return apiFetch<PaymentLinkStateDto>(`/invoices/${encodeURIComponent(id)}${installmentId ? `/installments/${encodeURIComponent(installmentId)}` : ""}/payment-link/archive`, {
    method: "POST",
  });
}

/** One invoice as a PDF, saved through the browser. */
export async function downloadInvoicePdf(id: string): Promise<void> {
  await saveResponseAsFile(await apiFetchResponse(`/invoices/${encodeURIComponent(id)}/pdf`, { method: "GET" }), "invoice.pdf");
}

/** The named invoices (at most 500) as one zip of PDFs. */
export async function downloadInvoicesZip(invoiceIds: string[]): Promise<void> {
  await saveResponseAsFile(
    await apiFetchResponse("/invoices/bulk-pdf", { method: "POST", body: { invoiceIds } }),
    "invoices.zip",
  );
}

/** The most invoices one zip can carry; the API refuses more. */
export const MAX_BULK_INVOICE_DOWNLOAD = 500;


export type InvoiceLifecycleAction = "archive" | "restore" | "delete-draft";

export function manageInvoiceLifecycle(ids: string[], action: InvoiceLifecycleAction, reason?: string) {
  return apiFetch<Array<{ id: string; outcome: string }>>("/invoices/lifecycle", {
    method: "POST",
    body: { ids, action, ...(reason ? { reason, confirm: true } : {}) },
  });
}

export function previewRegenerateCancelledInvoice(id: string): Promise<RegenerateInvoicePreviewDto> {
  return apiFetch<RegenerateInvoicePreviewDto>(`/invoices/${encodeURIComponent(id)}/regenerate/preview`, { method: "GET" });
}

export function regenerateCancelledInvoice(id: string, input: RegenerateInvoiceInput = {}): Promise<RegenerateInvoiceResponseDto> {
  return apiFetch<RegenerateInvoiceResponseDto>(`/invoices/${encodeURIComponent(id)}/regenerate`, {
    method: "POST",
    body: input,
  });
}

export function listInvoiceAdjustments(id: string): Promise<InvoiceAdjustmentDto[]> {
  return apiFetch<InvoiceAdjustmentDto[]>(`/invoices/${id}/adjustments`, { method: "GET" });
}

export function proposeInvoiceAdjustment(id: string, input: { deltaKobo: number; reason: string }): Promise<InvoiceAdjustmentDto> {
  return apiFetch<InvoiceAdjustmentDto>(`/invoices/${id}/adjustments`, { method: "POST", body: input });
}

export function approveInvoiceAdjustment(id: string, adjustmentId: string, note?: string): Promise<InvoiceAdjustmentDto> {
  return apiFetch<InvoiceAdjustmentDto>(`/invoices/${id}/adjustments/${adjustmentId}/approve`, { method: "POST", body: { note } });
}

export function rejectInvoiceAdjustment(id: string, adjustmentId: string, note?: string): Promise<InvoiceAdjustmentDto> {
  return apiFetch<InvoiceAdjustmentDto>(`/invoices/${id}/adjustments/${adjustmentId}/reject`, { method: "POST", body: { note } });
}

export function reverseInvoiceAdjustment(id: string, adjustmentId: string, reason: string, currentPassword?: string): Promise<InvoiceAdjustmentDto> {
  return apiFetch<InvoiceAdjustmentDto>(`/invoices/${id}/adjustments/${adjustmentId}/reverse`, { method: "POST", body: { reason, ...(currentPassword ? { currentPassword } : {}) } });
}

export function discountInvoice(id: string, input: { amountKobo: number; reason: string; currentPassword: string; confirmed: true; idempotencyKey: string }): Promise<InvoiceAdjustmentDto> {
  return apiFetch<InvoiceAdjustmentDto>(`/invoices/${id}/adjustments/discount`, { method: "POST", body: input });
}
