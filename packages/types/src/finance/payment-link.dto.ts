export type PaymentLinkStateDto =
  | { state: "CONNECT_PAYSTACK" }
  | { state: "NOT_CREATED"; lifecycle?: "ALREADY_PAID" }
  | {
      state: "CREATING";
      lifecycle?: "INVALIDATION_PENDING";
      /** Stuck archival (PR #605 phase 2, C7): present while an ARCHIVE_PENDING link blocks a replacement. Server-computed; the UI displays it, never computes it. */
      retryCount?: number;
      lastAttemptAt?: string | null;
      nextRetryAt?: string | null;
    }
  | { state: "RETRYABLE_FAILURE"; failureCode: string | null; lifecycle?: "EXPIRED" }
  | {
      state: "LIVE";
      id: string;
      url: string;
      amount: number;
      currency: "NGN";
      schoolName: string;
      studentLabel: string;
      requestCode?: string;
      createdAt: string;
      expiresAt?: string | null;
    };

/** One stuck ARCHIVE_PENDING link, school-scoped (PR #605 phase 2, C7). */
export interface StuckPaymentLinkDto {
  linkId: string;
  invoiceId: string;
  studentName: string | null;
  admissionNumber: string | null;
  requestCode: string;
  retryCount: number;
  lastAttemptAt: string | null;
  nextRetryAt: string | null;
  expiresAt: string | null;
}

export function buildPaymentLinkMessage(input: {
  schoolName: string;
  studentLabel: string;
  amount: number;
  url: string;
}): string {
  const amount = `₦${(input.amount / 100).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
  return `${input.schoolName}: ${amount} school-fee balance for ${input.studentLabel}. Pay securely: ${input.url}`;
}

export function buildNoRecipientWhatsAppUrl(message: string): string {
  return `https://wa.me/?text=${encodeURIComponent(message)}`;
}
