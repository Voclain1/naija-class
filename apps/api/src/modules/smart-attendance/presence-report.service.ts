import { Injectable } from "@nestjs/common";
import { Prisma, withTenant, type PresenceDay } from "@school-kit/db";
import { NotFoundError, type PresenceCalendarInput, type PresenceReportInput, type PresenceDayCsvQuery, type PresenceScheduleInput } from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { lagosToday } from "../id-cards/id-cards.service.js";
import { attendanceIdentities } from "./presence-read-identity.js";
import { lateMinutes } from "./presence-engine.js";
import { audit, authorize, lock } from "./smart-attendance.service.js";

@Injectable()
export class PresenceReportService {
  async schedule(ctx: AuthContext, input: PresenceScheduleInput) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      await lock(db, ctx.schoolId, "schedules");
      if (input.staffId && !(await db.user.findFirst({ where: { schoolId: ctx.schoolId, id: input.staffId, isActive: true } }))) {
        throw new NotFoundError("Active staff member not found.");
      }
      if (input.roleId && !(await db.role.findFirst({ where: { id: input.roleId, OR: [{ schoolId: ctx.schoolId }, { schoolId: null }] } }))) {
        throw new NotFoundError("Staff role not found.");
      }
      const row = await db.presenceSchedule.upsert({
        where: { schoolId_id: { schoolId: ctx.schoolId, id: input.id } },
        create: { schoolId: ctx.schoolId, ...input }, update: input,
      });
      await audit(db, ctx, "presence.schedule.updated", row.id, "presence_schedule", input);
      return row;
    });
  }

  async schedules(ctx: AuthContext, offset: number) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      return db.presenceSchedule.findMany({ where: { schoolId: ctx.schoolId }, take: 50, skip: offset, orderBy: { id: "asc" } });
    });
  }

  async calendar(ctx: AuthContext, input: PresenceCalendarInput) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      const day = new Date(input.day);
      const fields = { working: input.working, reason: input.reason };
      const row = await db.presenceCalendarOverride.upsert({
        where: { schoolId_day: { schoolId: ctx.schoolId, day } },
        create: { schoolId: ctx.schoolId, day, ...fields }, update: fields,
      });
      await audit(db, ctx, "presence.calendar.updated", ctx.schoolId, "presence_calendar_override", input);
      return row;
    });
  }

  async report(ctx: AuthContext, input: PresenceReportInput, exportPage = false, named = false) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, exportPage ? "presence.export" : "presence.read");
      const now = new Date();
      const filteredDays = presenceDayScope(ctx.schoolId, input, now);
      const rows = await db.$queryRaw<PresenceDay[]>`
        SELECT d.holder_kind AS "holderKind", d.holder_id AS "holderId", d.school_day AS "schoolDay",
          d.policy_version AS "policyVersion", d.arrival_cutoff AS "arrivalCutoff", d.first_in AS "firstIn",
          d.last_out AS "lastOut", d.open_since AS "openSince", d.completed_minutes AS "completedMinutes",
          d.review_required AS "reviewRequired", d.shift_end AS "shiftEnd",
          d.shift_close_until AS "shiftCloseUntil", d.departure_grace_minutes AS "departureGraceMinutes"
        ${filteredDays}
        ORDER BY d.school_day DESC, d.holder_kind ASC, d.holder_id ASC LIMIT ${input.limit + 1} OFFSET ${input.offset}
      `;
      const trends = await db.$queryRaw<{ day: string; visits: number; lateVisits: number; completedMinutes: number }[]>`
        SELECT d.school_day::text AS day,
          count(*) FILTER (WHERE d.first_in IS NOT NULL)::int AS visits,
          count(*) FILTER (WHERE d.arrival_cutoff IS NOT NULL AND d.first_in >
            (CASE WHEN d.shift_end IS NULL THEN date_trunc('day', d.first_in + interval '1 hour')
              ELSE d.school_day::timestamp END + make_interval(mins => d.arrival_cutoff - 60)))::int AS "lateVisits",
          coalesce(sum(d.completed_minutes), 0)::int AS "completedMinutes"
        ${filteredDays}
        GROUP BY d.school_day ORDER BY d.school_day
      `;
      if (exportPage) await audit(db, ctx, "presence.report.exported", ctx.schoolId, "presence_day", input);
      const selected = rows.slice(0, input.limit);
      const identify = named ? await attendanceIdentities(db, ctx.schoolId, selected.map((row) => ({
        holderId: row.holderId, holderKind: row.holderKind, schoolDay: lagosToday(row.schoolDay),
      }))) : null;
      const data = selected.map((row) => {
        const early = row.shiftEnd && row.lastOut && !row.openSince
          ? Math.max(0, Math.floor((+row.shiftEnd - +row.lastOut) / 60_000) - (row.departureGraceMinutes ?? 0)) : null;
        const { arrivalCutoff: _cutoff, shiftCloseUntil, ...visible } = row;
        const schoolDay = lagosToday(row.schoolDay);
        return { ...visible, schoolDay, lateMinutes: lateMinutes(row), earlyDepartureMinutes: early,
          ...(identify ? { person: identify({ ...row, schoolDay }) } : {}),
          missingCheckout: !!row.openSince && (shiftCloseUntil ? shiftCloseUntil < now : lagosToday(row.schoolDay) < lagosToday(now)) };
      });
      return {
        data, trends, hasMore: rows.length > input.limit,
        pageTotals: { completedMinutes: data.reduce((total, row) => total + row.completedMinutes, 0),
          lateVisits: data.filter((row) => (row.lateMinutes ?? 0) > 0).length,
          missingCheckouts: data.filter((row) => row.missingCheckout).length },
      };
    });
  }
}

export function presenceDayScope(schoolId: string, input: PresenceDayCsvQuery, now: Date): Prisma.Sql {
  const from = new Date(input.from);
  const to = new Date(input.to);
  const classScope = input.classArmId || input.classLevelId ? Prisma.sql`
    AND d.holder_kind = 'STUDENT' AND EXISTS (
      SELECT 1 FROM enrollments e
      JOIN terms t ON t.school_id = e.school_id AND t.id = e.term_id
      JOIN class_arms a ON a.school_id = e.school_id AND a.id = e.class_arm_id
      WHERE e.school_id = d.school_id AND e.student_id = d.holder_id
        AND d.school_day BETWEEN t.start_date AND t.end_date
        ${input.classArmId ? Prisma.sql`AND a.id = ${input.classArmId}` : Prisma.empty}
        ${input.classLevelId ? Prisma.sql`AND a.class_level_id = ${input.classLevelId}` : Prisma.empty}
    )` : Prisma.empty;
  const staffScope = input.roleId || input.department ? Prisma.sql`
    AND d.holder_kind = 'STAFF' AND EXISTS (
      SELECT 1 FROM users u WHERE u.school_id = d.school_id AND u.id = d.holder_id
        ${input.department ? Prisma.sql`AND u.department = ${input.department}` : Prisma.empty}
        ${input.roleId ? Prisma.sql`AND EXISTS (
          SELECT 1 FROM user_roles r JOIN roles rr ON rr.id = r.role_id
          WHERE r.user_id = u.id AND rr.id = ${input.roleId} AND (rr.school_id IS NULL OR rr.school_id = u.school_id)
        )` : Prisma.empty}
    )` : Prisma.empty;
  return Prisma.sql`
    FROM presence_days d
    WHERE d.school_id = ${schoolId} AND d.school_day BETWEEN ${from}::date AND ${to}::date
      ${input.kind ? Prisma.sql`AND d.holder_kind = ${input.kind}` : Prisma.empty}
      ${input.holderId ? Prisma.sql`AND d.holder_id = ${input.holderId}` : Prisma.empty}
      ${classScope} ${staffScope}
      ${input.exceptionsOnly ? Prisma.sql`AND (d.review_required OR (d.open_since IS NOT NULL AND
        (d.shift_close_until < ${now} OR (d.shift_close_until IS NULL AND d.school_day < ${lagosToday(now)}::date))))` : Prisma.empty}
  `;
}
