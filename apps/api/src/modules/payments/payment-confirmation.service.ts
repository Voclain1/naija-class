import { Injectable, Logger, Optional } from "@nestjs/common";

import { withTenant, type PrismaClient } from "@school-kit/db";
import { formatKobo } from "@school-kit/types";

import { EmailService } from "../../common/email/email.service.js";
import { isSuppressedForAll } from "../announcements/announcement-email.shared.js";
import { escapeHtml } from "../admissions/admissions.shared.js";
import { PaidMessagingService } from "../notifications/messaging/paid-messaging.service";
import { EventNotifierService } from "../notifications/event-notifier.service.js";

// The family's confirmation of an ONLINE payment, in the school's name
// (2026-10-21).
//
// Every school's payment runs through SchoolKit's one Paystack integration,
// so Paystack's own receipt email says "payment to SchoolKit". The owner
// switches those emails off in the Paystack dashboard and this one replaces
// them: from "<school> via SchoolKit", naming the child, the amount and what
// is left to pay. It confirms the money arrived; the school still issues the
// receipt, as it does for cash.
//
// Sent once per guardian per payment, however many of the three success paths
// (webhook, the portal's verify poll, a payment link) see the payment: the
// notification_deliveries row is claimed before the send, so two racing
// callers produce one email, and a crash after the claim is a missed email
// rather than a duplicate — the push rail's rule (N7).
//
// Fire and forget: called after the payment's transaction has committed, and
// it never throws. A payment must not fail because Resend is slow.

export const PAYMENT_CONFIRMATION_EMAIL_EVENT = "payment.confirmation-email";

@Injectable()
export class PaymentConfirmationService {
  private readonly logger = new Logger(PaymentConfirmationService.name);

  constructor(
    @Optional() private readonly email?: EmailService,
    @Optional() private readonly events?: EventNotifierService,
    @Optional() private readonly paid?: PaidMessagingService,
  ) {}

  async queuePaidConfirmation(db: PrismaClient, schoolId: string, paymentId: string, studentId: string): Promise<void> {
    await this.paid?.queueVerifiedPayment(db, schoolId, paymentId, studentId);
  }

  async onlinePaymentSucceeded(schoolId: string, paymentId: string): Promise<void> {
    // The app's "payment recorded" push, which cash payments already send.
    await this.events?.paymentRecorded({ schoolId, paymentId });
    try {
      await this.sendEmails(schoolId, paymentId);
    } catch (err) {
      this.logger.error(`Payment confirmation email for ${paymentId} failed; the payment stands. ${String(err)}`);
    }
  }

  private async sendEmails(schoolId: string, paymentId: string): Promise<void> {
    if (!this.email?.isConfigured) return;
    const ctx = await withTenant(schoolId, async (db) => {
      const payment = await db.payment.findUnique({
        where: { id: paymentId },
        select: {
          schoolId: true,
          invoiceId: true,
          purpose: true,
          studentId: true,
          amount: true,
          allocatedKobo: true,
          method: true,
          status: true,
          paidAt: true,
          paystackReference: true,
        },
      });
      if (!payment || payment.schoolId !== schoolId) return null;
      if (payment.status !== "SUCCESS" || payment.method !== "PAYSTACK") return null;
      const invoice = payment.invoiceId
        ? await db.invoice.findUniqueOrThrow({
            where: { id: payment.invoiceId },
            select: { termId: true, totalDue: true, totalPaid: true },
          })
        : null;
      const term = invoice
        ? await db.term.findUnique({ where: { id: invoice.termId }, select: { name: true } })
        : null;
      const student = await db.student.findUniqueOrThrow({
        where: { id: payment.studentId },
        select: { firstName: true, lastName: true },
      });
      const school = await db.school.findUniqueOrThrow({ where: { id: schoolId }, select: { name: true } });
      const links = await db.studentGuardian.findMany({
        where: { studentId: payment.studentId },
        select: { guardian: { select: { id: true, firstName: true, email: true } } },
      });
      const recipients: { guardianId: string; firstName: string; email: string }[] = [];
      for (const { guardian } of links) {
        if (!guardian.email || recipients.some((r) => r.guardianId === guardian.id)) continue;
        if (await isSuppressedForAll(db, schoolId, guardian.email)) continue;
        recipients.push({ guardianId: guardian.id, firstName: guardian.firstName, email: guardian.email });
      }
      const creditGranted = await db.studentCreditEntry.aggregate({
        where: { schoolId, sourcePaymentId: paymentId, kind: { in: ["GRANT", "REVERSE_GRANT"] } },
        _sum: { amountKobo: true },
      });
      return {
        payment, invoice, termName: term?.name ?? null, student, schoolName: school.name, recipients,
        creditKobo: Math.max(0, creditGranted._sum.amountKobo ?? 0),
      };
    });
    if (!ctx) return;

    const studentName = `${ctx.student.firstName} ${ctx.student.lastName}`;
    for (const recipient of ctx.recipients) {
      const claimed = await withTenant(schoolId, async (db) => {
        try {
          await db.notificationDelivery.create({
            data: {
              schoolId,
              eventType: PAYMENT_CONFIRMATION_EMAIL_EVENT,
              eventId: paymentId,
              principalType: "GUARDIAN",
              principalId: recipient.guardianId,
              channel: "EMAIL",
            },
          });
          return true;
        } catch {
          return false; // already told
        }
      });
      if (!claimed) continue;
      try {
        await this.email.send({
          to: recipient.email,
          purpose: "payment-confirmation",
          schoolName: ctx.schoolName,
          subject: ctx.payment.purpose === "WALLET"
            ? `Wallet top-up received: ${studentName}'s student wallet`
            : ctx.payment.allocatedKobo === 0 && ctx.creditKobo === 0
              ? "Funds received and awaiting reconciliation"
              : `Payment received: ${studentName}'s school fees`,
          html: buildPaymentConfirmationHtml({
            schoolName: ctx.schoolName,
            guardianFirstName: recipient.firstName,
            studentName,
            termName: ctx.termName,
            amount: ctx.payment.amount,
            allocatedKobo: ctx.payment.allocatedKobo ?? ctx.payment.amount,
            creditKobo: ctx.creditKobo,
            balance: ctx.invoice ? Math.max(0, ctx.invoice.totalDue - ctx.invoice.totalPaid) : 0,
            walletTopUp: ctx.payment.purpose === "WALLET",
            paidAt: ctx.payment.paidAt ?? new Date(),
            reference: ctx.payment.paystackReference,
          }),
        });
      } catch (err) {
        this.logger.warn(`Payment confirmation email for ${paymentId} not sent: ${String(err)}`);
      }
    }
  }
}

export function buildPaymentConfirmationHtml(opts: {
  schoolName: string;
  guardianFirstName: string;
  studentName: string;
  termName: string | null;
  amount: number;
  allocatedKobo?: number;
  creditKobo?: number;
  balance: number;
  paidAt: Date;
  reference: string | null;
  /** Parent wallet top-up: no invoice, the full amount is wallet credit. */
  walletTopUp?: boolean;
}): string {
  const e = escapeHtml;
  const cell = "padding:8px;border:1px solid #e5e7eb";
  const row = (label: string, value: string) =>
    `<tr><td style="${cell}">${label}</td><td style="${cell};font-weight:600">${value}</td></tr>`;
  const allocated = opts.allocatedKobo ?? opts.amount;
  const credit = Math.max(0, opts.creditKobo ?? 0);
  const unapplied = Math.max(0, opts.amount - allocated - credit);
  const date = opts.paidAt.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Lagos" });
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Payment received</title></head>
<body style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
  <h2 style="color:#1a1a1a">${e(opts.schoolName)}</h2>
  <p>Dear ${e(opts.guardianFirstName)},</p>
  <p>${opts.walletTopUp
    ? `${e(opts.schoolName)} has received your wallet top-up for <strong>${e(opts.studentName)}</strong>. It has been added to the student's wallet.`
    : `${e(opts.schoolName)} has received your online payment for <strong>${e(opts.studentName)}</strong>'s school fees.`}</p>
  <table style="border-collapse:collapse;width:100%">
    ${row(unapplied + credit > 0 ? "Funds received" : "Amount paid", e(formatKobo(opts.amount)))}
    ${!opts.walletTopUp && unapplied + credit > 0 ? row("Applied to this invoice", e(formatKobo(allocated))) : ""}
    ${credit > 0 ? row(opts.walletTopUp ? "Added to the student's wallet" : "Held as credit on the student's account", e(formatKobo(credit))) : ""}
    ${unapplied > 0 ? row("Awaiting reconciliation", e(formatKobo(unapplied))) : ""}
    ${opts.termName ? row("For", e(opts.termName)) : ""}
    ${row("Date", e(date))}
    ${opts.reference ? row("Payment reference", e(opts.reference)) : ""}
    ${allocated > 0 ? row("Balance left", opts.balance > 0 ? e(formatKobo(opts.balance)) : "Nothing. This bill is fully paid.") : ""}
  </table>
  <p>${opts.walletTopUp
    ? "The wallet balance can be applied to a future bill by the school, or refunded — contact the bursary if you would like either. You can see the balance and history in the parent portal."
    : allocated > 0 ? `${e(opts.schoolName)} will issue your receipt${unapplied + credit > 0 ? " for the applied amount" : ""}.` : credit > 0 ? "The amount is held as credit on the student's account and will be applied to a future bill." : "Your school will review these funds. This email acknowledges receipt of funds and does not change the invoice."}</p>
  <p style="color:#6b7280;font-size:13px">Online payments are processed by Paystack for SchoolKit, which ${e(opts.schoolName)} uses for school fees. Your bank statement may show SchoolKit.</p>
</body>
</html>`;
}
