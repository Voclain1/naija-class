import type {
  GenerateInvoicesInput,
  GenerateInvoicesResponseDto,
  InvoiceDto,
  InvoiceStatus,
  PaymentLinkStateDto,
  PaginatedInvoicesDto,
  PreviewLineDto,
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

export function getPaymentLink(id: string, installmentId?: string): Promise<PaymentLinkStateDto> {
  return apiFetch<PaymentLinkStateDto>(`/invoices/${encodeURIComponent(id)}${installmentId ? `/installments/${encodeURIComponent(installmentId)}` : ""}/payment-link`, {
    method: "GET",
  });
}

export function createPaymentLink(id: string, installmentId?: string): Promise<PaymentLinkStateDto> {
  return apiFetch<PaymentLinkStateDto>(`/invoices/${encodeURIComponent(id)}${installmentId ? `/installments/${encodeURIComponent(installmentId)}` : ""}/payment-link`, {
    method: "POST",
  });
}

export function archivePaymentLink(id: string, installmentId?: string): Promise<PaymentLinkStateDto> {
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
