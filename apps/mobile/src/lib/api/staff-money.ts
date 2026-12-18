import type {
  CreateExpenseInput,
  CreatePublicPaymentLinkInput,
  ListReceiptsInput,
  PaymentReceiptUrlDto,
  ReceiptListResponse,
  ReissueReceiptResultDto,
  ManualPaymentResultDto,
  RecordManualPaymentInput,
  ExpenseCategoryDto,
  ExpenseDto,
  PaymentLinkStateDto,
  PublicPaymentLinkCreatedDto,
  PublicPaymentLinkDto,
  SendRemindersInput,
  SendRemindersResult,
} from "@school-kit/types";
import { REMINDER_SKIP_REASONS } from "@school-kit/types";

import { apiFetch } from "./client";
import { uploadMultipart } from "./native-upload";
import { reminderBatches } from "../staff/money";

// CP9b — the money jobs that moved to the phone (D38).
//
// Every one of these goes to the same endpoint the website uses, through the
// same FinanceService/PaymentsService code, and is audited there. The phone
// computes no fee, discount or balance: it shows what the API returned.
//
// No automatic retries anywhere in this file. Reminders are journalled and
// deduped server-side, but a silent retry would still hide where a run
// stopped; a retried payment is guarded by its idempotency key (D37), and
// that guard is for the HUMAN retry, not a silent one.

/**
 * Fee reminders, in batches of the server's limit (50). Sequential, and
 * stops at the first failure so the caller can say exactly how many batches
 * were queued. Each batch is journalled server-side before any provider
 * call and deduped per student for 15 minutes, so a lost response cannot
 * double-text a family on a later press; this client still never retries
 * by itself. Counts are queued, never sent or delivered.
 */
export async function staffSendReminders(
  termId: string,
  studentIds: readonly string[],
): Promise<SendRemindersResult & { campaignIds: string[]; batchesSent: number; batchesTotal: number }> {
  const batches = reminderBatches(studentIds);
  // Totals across batches, reasons included, so the screen can say why a
  // family was not queued, as the website does.
  const total: SendRemindersResult = {
    queued: 0,
    queuedSends: 0,
    campaignId: null,
    skipped: 0,
    skippedBy: { NO_BALANCE: 0, NO_GUARDIAN: 0, NO_CONTACT: 0, NOT_FOUND: 0, ALREADY_QUEUED: 0, NO_CHANNEL: 0 },
    noChannel: false,
  };
  const campaignIds: string[] = [];
  let batchesSent = 0;
  for (const batch of batches) {
    const body: SendRemindersInput = { termId, studentIds: [...batch] };
    const result = await apiFetch<SendRemindersResult>("/finance/debtors/remind", { method: "POST", body });
    total.queued += result.queued;
    total.queuedSends += result.queuedSends;
    if (result.campaignId) campaignIds.push(result.campaignId);
    total.skipped += result.skipped;
    for (const reason of REMINDER_SKIP_REASONS) total.skippedBy[reason] += result.skippedBy?.[reason] ?? 0;
    total.noChannel = total.noChannel || Boolean(result.noChannel);
    batchesSent += 1;
    // No channel: later batches would queue nothing either. Stop and say so.
    if (result.noChannel) break;
  }
  total.campaignId = campaignIds.length === 1 ? campaignIds[0]! : null;
  return { ...total, campaignIds, batchesSent, batchesTotal: batches.length };
}

/**
 * Record money received (POST /payments/manual). The body MUST carry the
 * form's idempotencyKey (D37), and a retry MUST resend the identical body —
 * same key, same paidAt — so a lost reply can be retried without recording the
 * cash twice. `replayed: true` means the first attempt had got through.
 */
export function staffRecordPayment(
  input: RecordManualPaymentInput & { idempotencyKey: string },
): Promise<ManualPaymentResultDto> {
  return apiFetch<ManualPaymentResultDto>("/payments/manual", { method: "POST", body: input });
}

/**
 * Canonical Checkout 2.0 staff payment links (docs/checkout-v2-api.md).
 * Creation returns the token-bearing SchoolKit /pay/... URL exactly once —
 * callers keep it in screen state only, never in the query cache. Listing
 * returns metadata only; a lost URL is replaced by creating a new link.
 * Revoke is by the listed link's explicit id.
 */
export function staffCreatePublicPaymentLink(
  invoiceId: string,
  input: Partial<CreatePublicPaymentLinkInput> = {},
): Promise<PublicPaymentLinkCreatedDto> {
  return apiFetch<PublicPaymentLinkCreatedDto>(
    `/finance/invoices/${encodeURIComponent(invoiceId)}/public-links`,
    { method: "POST", body: input },
  );
}

export function staffListPublicPaymentLinks(invoiceId: string): Promise<PublicPaymentLinkDto[]> {
  return apiFetch<PublicPaymentLinkDto[]>(
    `/finance/invoices/${encodeURIComponent(invoiceId)}/public-links`,
  );
}

export function staffRevokePublicPaymentLink(linkId: string): Promise<PublicPaymentLinkDto> {
  return apiFetch<PublicPaymentLinkDto>(
    `/finance/public-links/${encodeURIComponent(linkId)}/revoke`,
    { method: "POST" },
  );
}

/**
 * LEGACY provider payment requests: status/archive for requests issued
 * before Checkout 2.0 only. Never a sharing path, and there is no legacy
 * create on the phone.
 */
export function staffLegacyPaymentRequest(invoiceId: string): Promise<PaymentLinkStateDto> {
  return apiFetch<PaymentLinkStateDto>(`/invoices/${encodeURIComponent(invoiceId)}/payment-link`);
}

export function staffArchiveLegacyPaymentRequest(invoiceId: string): Promise<PaymentLinkStateDto> {
  return apiFetch<PaymentLinkStateDto>(
    `/invoices/${encodeURIComponent(invoiceId)}/payment-link/archive`,
    { method: "POST" },
  );
}

export function staffExpenseCategories(): Promise<ExpenseCategoryDto[]> {
  return apiFetch<ExpenseCategoryDto[]>("/expense-categories");
}

export function staffCreateExpense(input: CreateExpenseInput): Promise<ExpenseDto> {
  return apiFetch<ExpenseDto>("/expenses", { method: "POST", body: input });
}

/** Attach a receipt photo (JPEG/PNG) or PDF, through the native uploader (CP8's fix). */
export function staffUploadExpenseReceipt(
  expenseId: string,
  file: { uri: string; mimeType: string },
): Promise<ExpenseDto> {
  return uploadMultipart<ExpenseDto>(`/expenses/${encodeURIComponent(expenseId)}/receipt`, {
    fileUri: file.uri,
    fieldName: "file",
    mimeType: file.mimeType,
    parameters: {},
  });
}

// Branded receipts (docs/modules/branded-receipts.md D6). Owner, admin and
// bursar only — the server checks the role as well as the permission.

export function staffListReceipts(query: Partial<ListReceiptsInput> = {}): Promise<ReceiptListResponse> {
  const params = new URLSearchParams();
  if (query.search) params.set("search", query.search);
  if (query.page) params.set("page", String(query.page));
  const suffix = params.toString();
  return apiFetch<ReceiptListResponse>(`/payments/receipts${suffix ? `?${suffix}` : ""}`);
}

export function staffReceiptUrl(paymentId: string): Promise<PaymentReceiptUrlDto> {
  return apiFetch<PaymentReceiptUrlDto>(`/payments/${encodeURIComponent(paymentId)}/receipt`);
}

export function staffReissueReceipt(paymentId: string): Promise<ReissueReceiptResultDto> {
  return apiFetch<ReissueReceiptResultDto>(`/payments/${encodeURIComponent(paymentId)}/receipt/reissue`, {
    method: "POST",
  });
}

/**
 * The receipt document itself. The signed URL points at storage, not the API,
 * so no bearer token goes with it — the signature is the authorisation, and
 * it expires in minutes.
 */
export async function staffFetchReceiptHtml(paymentId: string): Promise<string> {
  const { url } = await staffReceiptUrl(paymentId);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`RECEIPT_FETCH_FAILED_${response.status}`);
  const html = await response.text();
  if (!html.includes("OFFICIAL RECEIPT") && !html.includes("Official Receipt")) {
    throw new Error("RECEIPT_NOT_A_RECEIPT");
  }
  return html;
}
