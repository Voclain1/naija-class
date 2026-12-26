import { Injectable } from "@nestjs/common";

import { basePrisma, withTenant } from "@school-kit/db";
import { NotFoundError, type OnboardingCallConfirmationResultDto, type PlatformOnboardingCallDto } from "@school-kit/types";

import { BOOKING_SELECT, ONBOARDING_CALL_AUDIT, OnboardingCallService, toDto } from "./onboarding-call.service.js";

// SchoolKit's side of setup calls (docs/modules/onboarding-call.md):
// PlatformAdminGuard only. basePrisma reads `schools` (no RLS) and writes the
// platform-admin audit row, which carries no school; every booking is read
// and changed under its own school's GUC through withTenant.
@Injectable()
export class OnboardingCallPlatformService {
  constructor(private readonly onboardingCalls: OnboardingCallService) {}

  /**
   * Every booking, newest first. Read school by school under each school's own
   * GUC, for the schools holding one (schools has no RLS), like the Smart
   * Import beta results: no SECURITY DEFINER function.
   */
  async listAll(): Promise<PlatformOnboardingCallDto[]> {
    const schools = await basePrisma.school.findMany({
      where: { onboardingCallBookedAt: { not: null } },
      orderBy: { onboardingCallBookedAt: "desc" },
      select: { id: true, name: true, slug: true },
      take: 500,
    });
    const rows: PlatformOnboardingCallDto[] = [];
    for (const school of schools) {
      // The booker's account email rides along (2026-11-02): a phone typed
      // into the form may not be on WhatsApp.
      const { bookings, emails } = await withTenant(school.id, async (db) => {
        const bookings = await db.onboardingCallBooking.findMany({ orderBy: { createdAt: "desc" }, select: BOOKING_SELECT, take: 20 });
        const users = await db.user.findMany({
          where: { id: { in: [...new Set(bookings.map((b) => b.bookedBy))] } },
          select: { id: true, email: true },
        });
        return { bookings, emails: new Map(users.map((u) => [u.id, u.email])) };
      });
      for (const b of bookings) {
        rows.push({
          ...toDto(b),
          schoolId: school.id,
          schoolName: school.name,
          schoolSlug: school.slug,
          doneAt: b.doneAt?.toISOString() ?? null,
          contactEmail: emails.get(b.bookedBy) ?? null,
          confirmationEmailStatus: b.confirmationEmailStatus,
          confirmationEmailSentAt: b.confirmationEmailSentAt?.toISOString() ?? null,
        });
      }
    }
    return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Send the school's confirmation email for a booking that has none yet
   * (backfill for bookings made before confirmations shipped, or a retry
   * after the provider refused). Exactly-once claim lives in
   * OnboardingCallService.sendConfirmationEmail; a second call answers
   * ALREADY_SENT and sends nothing.
   */
  async sendConfirmation(platformAdminUserId: string, schoolId: string, bookingId: string): Promise<OnboardingCallConfirmationResultDto> {
    const school = await basePrisma.school.findUnique({ where: { id: schoolId }, select: { id: true, name: true } });
    if (!school) throw new NotFoundError("School not found.");
    const { booking, email } = await withTenant(schoolId, async (db) => {
      const row = await db.onboardingCallBooking.findUnique({ where: { id: bookingId }, select: BOOKING_SELECT });
      if (!row) throw new NotFoundError("Booking not found.");
      const user = await db.user.findUnique({ where: { id: row.bookedBy }, select: { email: true } });
      return { booking: toDto(row), email: user?.email ?? null };
    });
    const result = await this.onboardingCalls.sendConfirmationEmail({
      schoolId,
      schoolName: school.name,
      booking,
      to: email,
      actorUserId: platformAdminUserId,
    });
    await basePrisma.auditLog.create({
      data: {
        schoolId: null,
        userId: platformAdminUserId,
        action: ONBOARDING_CALL_AUDIT.confirmationEmail,
        entityType: "onboarding_call_booking",
        entityId: bookingId,
        metadata: { schoolId, status: result.status, via: "platform-admin" },
      },
    });
    return result;
  }

  async markDone(platformAdminUserId: string, schoolId: string, bookingId: string, done: boolean): Promise<void> {
    const school = await basePrisma.school.findUnique({ where: { id: schoolId }, select: { id: true } });
    if (!school) throw new NotFoundError("School not found.");
    await withTenant(schoolId, async (db) => {
      const updated = await db.onboardingCallBooking.updateMany({ where: { id: bookingId }, data: { doneAt: done ? new Date() : null } });
      if (updated.count === 0) throw new NotFoundError("Booking not found.");
    });
    // Platform-admin audit rows carry no school id (CLAUDE.md, platform admin).
    await basePrisma.auditLog.create({
      data: { schoolId: null, userId: platformAdminUserId, action: ONBOARDING_CALL_AUDIT.done, entityType: "onboarding_call_booking", entityId: bookingId, metadata: { schoolId, done } },
    });
  }
}
