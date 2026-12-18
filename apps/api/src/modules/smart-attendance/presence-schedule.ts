import type { PresenceSchedule, PrismaClient } from "@school-kit/db";

import { lagosToday } from "../id-cards/id-cards.service.js";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const BUFFER = 120 * MINUTE;

export function chooseSchedule(rules: PresenceSchedule[], staffId: string, roles: Set<string>, weekday: number | null) {
  return rules.filter((rule) => rule.enabled && (weekday === null || rule.weekdays.includes(weekday)) &&
      (rule.staffId === staffId || (!rule.staffId && (!rule.roleId || roles.has(rule.roleId)))))
    .sort((a, b) => specificity(b) - specificity(a) || b.priority - a.priority || a.id.localeCompare(b.id))[0];
}

function specificity(rule: PresenceSchedule) {
  return rule.staffId ? 2 : rule.roleId ? 1 : 0;
}

export function shiftTimes(day: Date, rule: Pick<PresenceSchedule, "startMinute" | "durationMinutes">) {
  const startsAt = new Date(+day + (rule.startMinute - 60) * MINUTE);
  const shiftEnd = new Date(+startsAt + rule.durationMinutes * MINUTE);
  const shiftCloseUntil = new Date(+shiftEnd + BUFFER);
  return { startsAt, shiftEnd, shiftCloseUntil };
}

export async function scheduledDay(db: PrismaClient, schoolId: string, staffId: string, now: Date) {
  const today = new Date(lagosToday(now));
  const previous = new Date(+today - DAY);
  const grants = await db.userRole.findMany({ where: { userId: staffId,
    role: { OR: [{ schoolId }, { schoolId: null }] },
  }, select: { roleId: true } });
  const roleIds = grants.map((g) => g.roleId);
  const rules = await db.presenceSchedule.findMany({
    where: { schoolId, enabled: true, OR: [{ staffId }, { staffId: null, roleId: { in: roleIds } }, { staffId: null, roleId: null }] },
  });
  const roles = new Set(roleIds);
  // Today's shift wins an overlapping grace window. An open prior shift is
  // resolved independently before the caller chooses a fresh shift.
  for (const day of [today, previous]) {
    const override = await db.presenceCalendarOverride.findUnique({ where: { schoolId_day: { schoolId, day } } });
    if (override?.working === false) continue;
    const weekday = day.getUTCDay() || 7;
    const rule = chooseSchedule(rules, staffId, roles, weekday) ??
      (override?.working ? chooseSchedule(rules, staffId, roles, null) : undefined);
    if (!rule) continue;
    const times = shiftTimes(day, rule);
    if (+now < +times.startsAt - BUFFER || now > times.shiftEnd) continue;
    if (!override && await db.schoolEvent.findFirst({
      where: { schoolId, category: { in: ["HOLIDAY", "BREAK"] }, startDate: { lte: day }, endDate: { gte: day } }, select: { id: true },
    })) continue;
    return { day, ...times, arrivalCutoff: rule.startMinute + rule.graceMinutes, departureGraceMinutes: rule.departureGraceMinutes };
  }
  return null;
}
