import type { SchoolBankDetails } from "./bank-details.js";
import type { FeeRiskDto } from "./fee-risk.dto.js";
import { formatKobo } from "./format.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Response DTO — one row per outstanding invoice in the debtor list
// ---------------------------------------------------------------------------

export interface DebtorDto {
  invoiceId: string;
  studentId: string;
  studentName: string;         // firstName + " " + lastName
  admissionNumber: string;
  classArm: string;            // e.g. "JSS2 Blue" (the arm's own name; not unique across levels)
  /** The arm's id this term (2026-11-09): the identity to filter by. Null when not enrolled this term. */
  classArmId: string | null;
  /** The arm's level name, e.g. "JSS 2". Null when not enrolled this term. */
  classLevel: string | null;
  totalDue: number;            // kobo
  totalPaid: number;           // kobo
  balance: number;             // totalDue − totalPaid (kobo), computed server-side
  status: "ISSUED" | "PARTIALLY_PAID" | "OVERDUE";
  dueDate: string | null;      // ISO date (YYYY-MM-DD) or null if not set
  hasPaymentPlan: boolean;
  /** Phase 9 / CP5.1 — a supplementary invoice, not the term invoice. */
  supplementary: boolean;
  /** Phase 9 / CP10.2 — the child's fee-default risk (rules, not a model). */
  risk: FeeRiskDto;
}

// ---------------------------------------------------------------------------
// Request schemas
// ---------------------------------------------------------------------------

export const listDebtorsSchema = z.object({
  termId: z.string().uuid(),
});
export type ListDebtorsInput = z.infer<typeof listDebtorsSchema>;

/** GET /finance/students/:studentId/fee-risk — the current term when omitted. */
export const studentFeeRiskQuerySchema = z.object({
  termId: z.string().uuid().optional(),
});
export type StudentFeeRiskQuery = z.infer<typeof studentFeeRiskQuerySchema>;

export const sendRemindersSchema = z.object({
  termId: z.string().uuid(),
  studentIds: z.array(z.string().uuid()).min(1).max(50),
});
export type SendRemindersInput = z.infer<typeof sendRemindersSchema>;

// ---------------------------------------------------------------------------
// Response DTO — legacy reminder queue result
// ---------------------------------------------------------------------------

/**
 * Why a debtor was not queued for a reminder. `NOT_DELIVERED` is deliberately
 * gone (2026-12-18): POST /finance/debtors/remind now journals planned sends
 * through the reminder-campaign worker (docs/modules/reminder-campaigns.md)
 * and answers before any provider is called, so it cannot honestly report a
 * delivery outcome. Per-send ACCEPTED / FAILED / UNKNOWN outcomes live on the
 * campaign (`campaignId` below), read through the reminder-campaigns routes.
 */
export const REMINDER_SKIP_REASONS = [
  "NO_BALANCE",
  "NO_GUARDIAN",
  "NO_CONTACT",
  /** The id is not a student of this school (previously folded into NO_BALANCE). */
  "NOT_FOUND",
  /**
   * A reminder for this student was already journalled inside the dedupe
   * window — a second click, a repeat inside this request, or a reviewed
   * campaign queued moments earlier. Nothing new was queued for them. This
   * also covers a recent UNKNOWN send: it may have gone out, so it is never
   * re-queued automatically inside the window.
   */
  "ALREADY_QUEUED",
  /** No channel could be tried at all; see `noChannel`. */
  "NO_CHANNEL",
] as const;
export type ReminderSkipReason = (typeof REMINDER_SKIP_REASONS)[number];

/**
 * How long a journalled reminder blocks re-queueing the same student through
 * the legacy endpoint. Long enough to absorb a double-click, a retried
 * request whose response was lost, and two staff pressing at once; short
 * enough that fixing a guardian's contact detail and pressing again the same
 * morning still works. A school's configured campaign frequency interval
 * (REMINDER_FREQUENCY_MINUTES_BY_SCHOOL) widens it server-side when longer.
 */
export const REMINDER_DEDUPE_WINDOW_MINUTES = 15;

export interface SendRemindersResult {
  /**
   * Students with at least one planned send journalled by THIS request.
   * Queued is not sent, accepted or delivered: the worker claims each send,
   * commits the claim, then calls the provider. There is deliberately no
   * `sent` field any more.
   */
  queued: number;
  /** Planned sends journalled (one email per guardian plus one push-or-SMS per student). */
  queuedSends: number;
  /**
   * The journal campaign this request created, or null when nothing was
   * queued (every student skipped, or no channel). Its per-send outcomes are
   * readable by the requester at GET /finance/reminder-campaigns/:campaignId
   * whether or not the `reminder-campaigns` switch is on.
   */
  campaignId: string | null;
  skipped: number;
  /** The skips, by reason. Sums to `skipped`; `queued + skipped` is the request's student count. */
  skippedBy: Record<ReminderSkipReason, number>;
  /**
   * True when no channel could be tried at all: email, SMS and app alerts are
   * all switched off in Settings, or email and SMS are not set up on the
   * server. Every otherwise-eligible debtor is then skipped NO_CHANNEL, and
   * the reason is the school's settings, not the families.
   */
  noChannel: boolean;
}

const SKIP_TEXT: Record<ReminderSkipReason, (n: number) => string> = {
  NO_BALANCE: (n) => `${n} no longer owe${n === 1 ? "s" : ""} anything this term`,
  NO_GUARDIAN: (n) => `${n} ${n === 1 ? "has" : "have"} no parent or guardian linked`,
  NO_CONTACT: (n) => `${n} ${n === 1 ? "has" : "have"} a guardian with no email, phone or app`,
  NOT_FOUND: (n) => `${n} ${n === 1 ? "is" : "are"} not a student of this school`,
  ALREADY_QUEUED: (n) =>
    `${n} ${n === 1 ? "was" : "were"} already queued a reminder in the last ${REMINDER_DEDUPE_WINDOW_MINUTES} minutes and ${n === 1 ? "was" : "were"} not queued again`,
  NO_CHANNEL: (n) => `${n} could not be queued because no channel is available`,
};

/** The line the debtors page shows after queueing, in words a bursar acts on. */
export function reminderResultText(r: SendRemindersResult): string {
  const head = `Reminders queued for ${r.queued} student${r.queued === 1 ? "" : "s"}.`;
  if (r.noChannel) {
    return `${head} None could be queued: email, SMS and app alerts are all off or not set up. Turn one on in Settings → Notifications.`;
  }
  const parts = REMINDER_SKIP_REASONS.filter((k) => r.skippedBy[k] > 0).map((k) => SKIP_TEXT[k](r.skippedBy[k]));
  return parts.length ? `${head} Not queued: ${parts.join("; ")}.` : head;
}

// ---------------------------------------------------------------------------
// WhatsApp share — ONE debtor at a time
// ---------------------------------------------------------------------------

/**
 * The message a staff member shares with a single family about an unpaid
 * balance. (Not "a bursar" — many small schools have no such role.)
 *
 * Deliberately per-row, not bulk. `buildNoRecipientWhatsAppUrl` (payment-link.dto)
 * opens WhatsApp with NO recipient — the sender picks the conversation — so it
 * cannot be looped over a debtor list. Real bulk WhatsApp needs the WhatsApp
 * Business API, whose approval state CLAUDE.md still lists as undecided. Bulk
 * reminders go through POST /finance/debtors/remind (email + SMS + push),
 * which journals them through the reminder-campaign worker and stays the
 * only bulk sender.
 *
 * Uses formatKobo rather than hand-rolling naira formatting — format.ts is
 * documented as the only place that lives. (buildPaymentLinkMessage predates
 * that rule and still formats inline; not changed here, since altering a
 * shipped payment message is not this change's business.)
 */
export function buildDebtorReminderMessage(input: {
  schoolName: string;
  studentName: string;
  balance: number; // kobo
  termName: string;
  dueDate: string | null;
  /** Where this school's parents log in. From SchoolMeDto.portalUrl. */
  portalUrl?: string | null;
  /**
   * A LIVE Paystack payment link for this invoice, for exactly `balance`.
   * Resolve it with shareablePaymentLinkUrl (apps/web), never pass one blindly.
   */
  paymentLinkUrl?: string | null;
  /** Only ever the resolved value — see resolveSchoolBankDetails. */
  bankDetails?: SchoolBankDetails | null;
}): string {
  const due = input.dueDate ? ` It was due on ${input.dueDate}.` : "";

  // Each option is included ONLY when the school actually supports it. A line
  // promising a payment link that does not exist, or a transfer account a
  // school never filled in, is worse than a shorter message — the parent
  // cannot act on it and has to ring the school anyway, which is the outcome
  // this whole message exists to avoid.
  const options: string[] = [];
  if (input.paymentLinkUrl) options.push(`Pay online: ${input.paymentLinkUrl}`);
  if (input.portalUrl) options.push(`Or log in to the parent portal: ${input.portalUrl}`);
  if (input.bankDetails) {
    options.push(
      `Or transfer to ${input.bankDetails.bankAccountName}, ` +
        `${input.bankDetails.bankAccountNumber}, ${input.bankDetails.bankName}`,
    );
  }

  const howToPay = options.length > 0 ? ` ${options.join(". ")}.` : " Please contact the school to settle it.";

  return (
    `${input.schoolName}: ${formatKobo(input.balance)} is outstanding on ` +
    `${input.studentName}'s school fees for ${input.termName}.${due}` +
    howToPay
  );
}
