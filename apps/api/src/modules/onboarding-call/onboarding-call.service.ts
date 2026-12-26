import { Injectable, Logger } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  NotFoundError,
  SCHOOLKIT_SUPPORT,
  ValidationError,
  formatCallSlot,
  onboardingCallDays,
  onboardingCallStarts,
  type BookOnboardingCallInput,
  type OnboardingCallBookingDto,
  type OnboardingCallConfirmationResultDto,
  type OnboardingCallStateDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf, getActiveUserRoleKeys } from "../../common/auth/role-check.js";
import { EmailService } from "../../common/email/email.service.js";
import { sendWhatsappAlert } from "../../common/whatsapp/whatsapp-cloud.js";
import { escapeHtml } from "../admissions/admissions.shared.js";

// Setup calls (docs/modules/onboarding-call.md). After the setup wizard the
// owner sees a page offering a call with the SchoolKit team, once: booking or
// skipping closes it for good. A booking is saved under the school's RLS,
// emailed to the team, sent to the team's WhatsApp when that is configured,
// and listed in the platform admin.

export const ONBOARDING_CALL_AUDIT = {
  booked: "onboarding_call.booked",
  skipped: "onboarding_call.skipped",
  done: "onboarding_call.done",
  confirmationEmail: "onboarding_call.confirmation_email",
} as const;

export const BOOKING_SELECT = {
  id: true,
  callDate: true,
  startMinute: true,
  contactName: true,
  contactPhone: true,
  note: true,
  createdAt: true,
  doneAt: true,
  bookedBy: true,
  confirmationEmailStatus: true,
  confirmationEmailSentAt: true,
} as const;

interface BookingRow {
  id: string;
  callDate: Date;
  startMinute: number;
  contactName: string;
  contactPhone: string;
  note: string | null;
  createdAt: Date;
  doneAt: Date | null;
  bookedBy: string;
  confirmationEmailStatus: string | null;
  confirmationEmailSentAt: Date | null;
}

export function toDto(row: BookingRow): OnboardingCallBookingDto {
  return {
    id: row.id,
    date: row.callDate.toISOString().slice(0, 10),
    startMinute: row.startMinute,
    contactName: row.contactName,
    contactPhone: row.contactPhone,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
  };
}

export function alertEmailTo(): string {
  return process.env.ONBOARDING_CALL_ALERT_EMAIL || "hello@schoolkit.ng";
}

export function buildBookingEmailHtml(opts: {
  schoolName: string;
  schoolSlug: string;
  booking: OnboardingCallBookingDto;
  /** The booker's account email, for when their phone is not on WhatsApp. */
  bookerEmail?: string | null;
}): string {
  const b = opts.booking;
  const row = (label: string, value: string) =>
    `<tr><td style="padding:6px 16px 6px 0;color:#5B6B70">${label}</td><td style="padding:6px 0;font-weight:600">${escapeHtml(value)}</td></tr>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>New setup call</title></head>
<body style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#13262E">
  <h2 style="margin:0 0 16px">New setup call booked</h2>
  <table style="border-collapse:collapse">
    ${row("School", `${opts.schoolName} (${opts.schoolSlug})`)}
    ${row("When", `${formatCallSlot(b.date, b.startMinute)}, Lagos time`)}
    ${row("Name", b.contactName)}
    ${row("Phone", b.contactPhone)}
    ${opts.bookerEmail ? row("Email", opts.bookerEmail) : ""}
    ${b.note ? row("Note", b.note) : ""}
  </table>
  <p style="margin-top:20px;color:#5B6B70;font-size:13px">Confirm the time with them on WhatsApp or by email, then mark the call done in the platform admin under Setup calls.</p>
</body></html>`;
}

/** The original SchoolKit lockup, served by the web app (apps/web/public/brand). */
export function confirmationLogoUrl(): string {
  const base = (process.env.WEB_BASE_URL || "https://app.schoolkit.ng").replace(/\/$/, "");
  return `${base}/brand/schoolkit-lockup-dark.png`;
}

/**
 * The confirmation the school itself receives (2026-12-26): slot in Lagos
 * time, WhatsApp voice call, what to prepare, pioneer pricing, and how to
 * reschedule. Everything the school typed is HTML-escaped.
 */
export function buildConfirmationEmailHtml(opts: {
  schoolName: string;
  booking: OnboardingCallBookingDto;
  logoUrl?: string;
}): string {
  const b = opts.booking;
  const slot = formatCallSlot(b.date, b.startMinute);
  const firstName = escapeHtml(b.contactName.trim().split(/\s+/)[0] ?? "");
  const waUrl = `https://wa.me/${SCHOOLKIT_SUPPORT.phoneDigits}?text=${encodeURIComponent(
    `Hello SchoolKit, I need to reschedule our setup call for ${opts.schoolName} (${slot}, Lagos time).`,
  )}`;
  const li = (text: string) => `<li style="margin:0 0 6px">${text}</li>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Your SchoolKit setup call is booked</title></head>
<body style="font-family:Helvetica,Arial,sans-serif;background:#F4F7F4;margin:0;padding:24px;color:#13262E">
  <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border-radius:16px;padding:32px 28px">
    <img src="${escapeHtml(opts.logoUrl ?? confirmationLogoUrl())}" alt="SchoolKit" width="180" style="display:block;width:180px;max-width:60%;height:auto;margin:0 0 24px">
    <h1 style="margin:0 0 12px;font-size:24px;line-height:1.25">Your setup call is booked</h1>
    <p style="margin:0 0 16px;line-height:1.6">Hello ${firstName}, thank you for booking a setup call for <strong>${escapeHtml(opts.schoolName)}</strong>.</p>
    <div style="background:#EAF6EE;border-radius:12px;padding:16px 18px;margin:0 0 20px;line-height:1.6">
      <strong>${escapeHtml(slot)}, Lagos time</strong><br>
      Benedict from SchoolKit will call <strong>${escapeHtml(b.contactPhone)}</strong> on <strong>WhatsApp voice call</strong>. Please keep that phone nearby.
    </div>
    <h2 style="margin:0 0 10px;font-size:16px">Please have these ready, if available</h2>
    <ul style="margin:0 0 20px;padding-left:20px;line-height:1.6">
      ${li("Your classes (for example Nursery 1-2, Primary 1-6, JSS 1-3)")}
      ${li("School fee for each class this term")}
      ${li("Approximate number of pupils")}
      ${li("Number of teachers and staff")}
      ${li("Current term start and end dates")}
    </ul>
    <h2 style="margin:0 0 10px;font-size:16px">Pricing</h2>
    <p style="margin:0 0 20px;line-height:1.6">Pioneer schools get <strong>one full term free</strong>, including guided setup. After the free term: Free plan below 100 students; Starter &#8358;45,000/term up to 200 students; Growth &#8358;90,000/term up to 600; Professional &#8358;180,000/term up to 1,200. We will confirm your exact plan on the call.</p>
    <h2 style="margin:0 0 10px;font-size:16px">Need to reschedule?</h2>
    <p style="margin:0 0 24px;line-height:1.6">Reply to this email, write to <a href="mailto:${SCHOOLKIT_SUPPORT.email}" style="color:#0B7A3E">${SCHOOLKIT_SUPPORT.email}</a>, or message us on <a href="${waUrl}" style="color:#0B7A3E">WhatsApp (${SCHOOLKIT_SUPPORT.phoneDisplay})</a> and we will move it.</p>
    <p style="margin:0 0 4px;line-height:1.6">We look forward to speaking with you.</p>
    <p style="margin:0;line-height:1.6"><strong>Benedict</strong><br>SchoolKit</p>
    <hr style="border:none;border-top:1px solid #E3EAE3;margin:28px 0 16px">
    <p style="margin:0;color:#5B6B70;font-size:13px;line-height:1.6">SchoolKit - a product of Nexagen Platforms LTD<br><a href="https://schoolkit.ng" style="color:#0B7A3E">schoolkit.ng</a> &middot; ${SCHOOLKIT_SUPPORT.email}</p>
  </div>
</body></html>`;
}

@Injectable()
export class OnboardingCallService {
  private readonly logger = new Logger(OnboardingCallService.name);

  constructor(private readonly email: EmailService) {}

  async state(ctx: AuthContext): Promise<OnboardingCallStateDto> {
    const roleKeys = await getActiveUserRoleKeys(ctx);
    return withTenant(ctx.schoolId, async (db) => {
      const [school, user, booking] = await Promise.all([
        db.school.findUnique({ where: { id: ctx.schoolId }, select: { status: true, onboardingCallPromptClosedAt: true } }),
        db.user.findUnique({ where: { id: ctx.userId }, select: { firstName: true, lastName: true, phone: true } }),
        db.onboardingCallBooking.findFirst({ orderBy: { createdAt: "desc" }, select: BOOKING_SELECT }),
      ]);
      if (!school) throw new NotFoundError("School not found.");
      return {
        show: roleKeys.includes("owner") && school.status === "ACTIVE" && school.onboardingCallPromptClosedAt === null,
        canBook: (roleKeys.includes("owner") || roleKeys.includes("admin")) && school.status === "ACTIVE" && booking === null,
        booking: booking ? toDto(booking) : null,
        suggestedName: user ? `${user.firstName} ${user.lastName}`.trim() : "",
        suggestedPhone: user?.phone ?? "",
      };
    });
  }

  async book(ctx: AuthContext, input: BookOnboardingCallInput, ipAddress: string | null, now: Date = new Date()): Promise<OnboardingCallBookingDto> {
    await assertUserActiveAndHasOneOf(ctx, ["owner", "admin"]);
    if (!onboardingCallDays(now).includes(input.date)) {
      throw new ValidationError("ONBOARDING_CALL_DAY", "Choose a day from the calendar.");
    }
    if (!onboardingCallStarts().includes(input.startMinute)) {
      throw new ValidationError("ONBOARDING_CALL_TIME", "Choose one of the times shown.");
    }

    const { booking, school, bookerEmail } = await withTenant(ctx.schoolId, async (db) => {
      const created = await db.onboardingCallBooking.create({
        data: {
          schoolId: ctx.schoolId,
          bookedBy: ctx.userId,
          callDate: new Date(`${input.date}T00:00:00Z`),
          startMinute: input.startMinute,
          contactName: input.contactName,
          contactPhone: input.contactPhone,
          note: input.note?.trim() || null,
        },
        select: BOOKING_SELECT,
      });
      const school = await db.school.update({
        where: { id: ctx.schoolId },
        data: { onboardingCallPromptClosedAt: now, onboardingCallBookedAt: now },
        select: { name: true, slug: true },
      });
      const booker = await db.user.findUnique({ where: { id: ctx.userId }, select: { email: true } });
      // The audit row carries the slot, never the phone number.
      await db.auditLog.create({
        data: {
          schoolId: ctx.schoolId,
          userId: ctx.userId,
          action: ONBOARDING_CALL_AUDIT.booked,
          entityType: "onboarding_call_booking",
          entityId: created.id,
          ipAddress,
          metadata: { date: input.date, startMinute: input.startMinute },
        },
      });
      return { booking: toDto(created), school, bookerEmail: booker?.email ?? null };
    });

    await this.notify(school, booking, bookerEmail, ctx.schoolId);
    return booking;
  }


  /**
   * Send (or backfill) the school's confirmation email exactly once per
   * booking. The claim is a conditional update: only a booking never
   * attempted (null, including pre-feature bookings) or one the provider
   * refused (FAILED) can be claimed, so a double click, a retry and the
   * booking-time send can never produce two emails. UNKNOWN is never
   * auto-retried: the provider may already have accepted it. Resend also
   * receives a per-booking idempotency key. Never throws for a provider
   * outcome; the caller decides what to show.
   */
  async sendConfirmationEmail(opts: {
    schoolId: string;
    schoolName: string;
    booking: OnboardingCallBookingDto;
    to: string | null;
    actorUserId?: string | null;
  }): Promise<OnboardingCallConfirmationResultDto> {
    if (!opts.to) return { status: "NO_EMAIL", confirmationEmailSentAt: null };
    const claimed = await withTenant(opts.schoolId, (db) =>
      db.onboardingCallBooking.updateMany({
        where: {
          id: opts.booking.id,
          OR: [{ confirmationEmailStatus: null }, { confirmationEmailStatus: "FAILED" }],
        },
        data: { confirmationEmailStatus: "SENDING", confirmationEmailAttempts: { increment: 1 }, confirmationEmailLastError: null },
      }),
    );
    if (claimed.count === 0) {
      const row = await withTenant(opts.schoolId, (db) =>
        db.onboardingCallBooking.findUnique({ where: { id: opts.booking.id }, select: { confirmationEmailStatus: true, confirmationEmailSentAt: true } }),
      );
      if (!row) throw new NotFoundError("Booking not found.");
      return {
        status: row.confirmationEmailStatus === "SENT" ? "ALREADY_SENT" : row.confirmationEmailStatus === "UNKNOWN" ? "UNKNOWN" : "IN_PROGRESS",
        confirmationEmailSentAt: row.confirmationEmailSentAt?.toISOString() ?? null,
      };
    }

    const outcome = await this.email.sendWithOutcome({
      to: opts.to,
      subject: `Your SchoolKit setup call is booked: ${formatCallSlot(opts.booking.date, opts.booking.startMinute)} (Lagos time)`,
      html: buildConfirmationEmailHtml({ schoolName: opts.schoolName, booking: opts.booking }),
      replyTo: SCHOOLKIT_SUPPORT.email,
      idempotencyKey: `onboarding-call-confirmation:${opts.booking.id}`,
      purpose: "onboarding-call-confirmation",
    });
    const now = new Date();
    const status = outcome.status === "ACCEPTED" ? "SENT" : outcome.status === "REJECTED" ? "FAILED" : "UNKNOWN";
    await withTenant(opts.schoolId, async (db) => {
      await db.onboardingCallBooking.update({
        where: { id: opts.booking.id },
        data: {
          confirmationEmailStatus: status,
          confirmationEmailSentAt: status === "SENT" ? now : null,
          confirmationEmailProviderRef: outcome.status === "ACCEPTED" ? outcome.providerRef : null,
          confirmationEmailLastError: outcome.status === "ACCEPTED" ? null : outcome.reason,
        },
      });
      // Status only: never the address, phone or body.
      await db.auditLog.create({
        data: {
          schoolId: opts.schoolId,
          userId: opts.actorUserId ?? null,
          action: ONBOARDING_CALL_AUDIT.confirmationEmail,
          entityType: "onboarding_call_booking",
          entityId: opts.booking.id,
          metadata: { status },
        },
      });
    });
    return { status, confirmationEmailSentAt: status === "SENT" ? now.toISOString() : null };
  }

  async skip(ctx: AuthContext, ipAddress: string | null): Promise<void> {
    await assertUserActiveAndHasOneOf(ctx, ["owner", "admin"]);
    await withTenant(ctx.schoolId, async (db) => {
      const updated = await db.school.updateMany({
        where: { id: ctx.schoolId, onboardingCallPromptClosedAt: null },
        data: { onboardingCallPromptClosedAt: new Date() },
      });
      if (updated.count === 0) return;
      await db.auditLog.create({
        data: { schoolId: ctx.schoolId, userId: ctx.userId, action: ONBOARDING_CALL_AUDIT.skipped, entityType: "school", entityId: ctx.schoolId, ipAddress },
      });
    });
  }

  // Email first, WhatsApp second; neither may fail the booking, which is saved
  // and listed in the platform admin whatever happens here.
  private async notify(
    school: { name: string; slug: string },
    booking: OnboardingCallBookingDto,
    bookerEmail: string | null,
    schoolId?: string,
  ): Promise<void> {
    // The school's own confirmation first, then the team's alert; neither
    // may fail the booking.
    if (schoolId && bookerEmail) {
      await this.sendConfirmationEmail({ schoolId, schoolName: school.name, booking, to: bookerEmail }).catch((err) =>
        this.logger.warn(`Setup call confirmation failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    try {
      await this.email.send({
        to: alertEmailTo(),
        subject: `Setup call: ${school.name}, ${formatCallSlot(booking.date, booking.startMinute)}`,
        html: buildBookingEmailHtml({ schoolName: school.name, schoolSlug: school.slug, booking, bookerEmail }),
        purpose: "onboarding-call-booked",
      });
    } catch (err) {
      this.logger.warn(`Setup call email failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await sendWhatsappAlert(process.env, {
      template: process.env.WHATSAPP_BOOKING_TEMPLATE,
      parameters: [school.name, `${formatCallSlot(booking.date, booking.startMinute)} (Lagos)`, booking.contactName, booking.contactPhone],
      purpose: "onboarding-call-booked",
    });
  }
}
