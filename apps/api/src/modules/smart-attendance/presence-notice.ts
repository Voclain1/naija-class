import type { PrismaClient } from "@school-kit/db";

const NOTICE_WINDOW = 15 * 60_000;

export async function gateNoticeCurrent(db: PrismaClient, schoolId: string, eventId: string, guardianId?: string) {
  if (process.env.SMART_ATTENDANCE_ENABLED !== "true" || process.env.SMART_ATTENDANCE_NOTIFICATIONS !== "true") return false;
  const school = await db.school.findFirst({
    where: { id: schoolId, status: "ACTIVE", suspendedAt: null, deletionStartedAt: null }, select: { id: true },
  });
  const policy = await db.presencePolicy.findUnique({ where: { schoolId }, select: { enabled: true } });
  const settings = await db.presenceExtensions.findUnique({ where: { schoolId }, select: { notifications: true } });
  if (!school || !policy?.enabled || !settings?.notifications) return false;
  const event = await db.presenceEvent.findFirst({
    where: { schoolId, id: eventId, holderKind: "STUDENT", outcome: "RECORDED",
      capturedAt: { gte: new Date(Date.now() - NOTICE_WINDOW) } },
  });
  if (!event || +event.capturedAt !== +event.receivedAt) return false;
  const superseded = await db.presenceEvent.findFirst({ where: {
    schoolId, holderKind: "STUDENT", holderId: event.holderId, ordinal: { gt: event.ordinal },
    outcome: { in: ["RECORDED", "CORRECTED"] },
  }, select: { id: true } });
  if (superseded) return false;
  return !guardianId || !!(await db.studentGuardian.findFirst({
    where: { schoolId, studentId: event.holderId, guardianId }, select: { id: true },
  }));
}
