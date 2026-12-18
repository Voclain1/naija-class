import { Injectable } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  type CorrectStaffAttendanceInput,
  type MyStaffAttendanceDto,
  type StaffAttendanceDayDto,
  type StaffAttendanceRowDto,
  type StaffAttendanceSettingsDto,
  type StaffAttendanceSettingsInput,
  type StaffAttendanceStatus,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import {
  assertUserActiveAndHasOneOf,
  getActiveUserRoleKeys,
} from "../../common/auth/role-check.js";

// Staff attendance (2026-12-19) — employees clock themselves in and out;
// leadership sees the whole school. NOT student registers (`attendance.*`)
// and NOT Smart Attendance gate presence (`presence.*`, #619/#621): no
// cards, no gate, no student data. If gate presence lands later it can
// feed this record; the two must not be conflated (gate arrival is not
// classroom attendance, and neither is a self clock-in proof of presence
// beyond the signed-in account — that limit is stated in the module doc).
//
// Visibility (permission gate in the controller, role gate re-checked
// here — two independent gates, as in health):
//   - own record + clock in/out: any active staff member holding
//     staff-attendance.clock (every system staff role; owner by wildcard)
//   - whole-school day list: owner, admin, Principal, Head Teacher and
//     the deputies (Vice Principal / Assistant Head Teacher)
//   - corrections (mark absent/excused, fix times): owner, admin,
//     Principal, Head Teacher — deputies read only
//   - start-time/grace settings: owner/admin (school settings rule)
//
// Days are Africa/Lagos calendar days. Lagos is UTC+1 with no DST, so a
// fixed offset is exact (same reasoning as the bursar dashboard day).

const READ_ROLES = [
  "owner",
  "admin",
  "principal",
  "head_teacher",
  "vice_principal",
  "assistant_head_teacher",
] as const;
const MANAGE_ROLES = ["owner", "admin", "principal", "head_teacher"] as const;
const SETTINGS_ROLES = ["owner", "admin"] as const;

const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const MAX_HISTORY_DAYS = 62;

export function lagosDateString(now: Date): string {
  return new Date(now.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

export function lagosMinuteOfDay(now: Date): number {
  const lagos = new Date(now.getTime() + LAGOS_OFFSET_MS);
  return lagos.getUTCHours() * 60 + lagos.getUTCMinutes();
}

export function isLateClockIn(
  clockInAt: Date,
  expectedStartMinute: number,
  lateGraceMinutes: number,
): boolean {
  return lagosMinuteOfDay(clockInAt) > expectedStartMinute + lateGraceMinutes;
}

interface RecordLike {
  status: string;
  clockInAt: Date | null;
  clockOutAt: Date | null;
  expectedStartMinute: number;
  lateGraceMinutes: number;
  note: string | null;
  correctedBy: string | null;
}

/**
 * The status leadership sees for one person on one day. Stored status is
 * PRESENT/LATE/ABSENT/EXCUSED; NOT_CLOCKED_OUT and NOT_CLOCKED_IN_YET are
 * derived here so they can never go stale in the database.
 */
export function deriveStatus(
  record: RecordLike | null,
  date: string,
  today: string,
  now: Date,
  settings: StaffAttendanceSettingsInput,
): { status: StaffAttendanceStatus; wasLate: boolean } {
  if (!record) {
    if (date < today) return { status: "ABSENT", wasLate: false };
    // Today: absent only once the start time plus grace has passed;
    // before that the honest label is "not clocked in yet".
    const pastStart =
      lagosMinuteOfDay(now) > settings.startMinute + settings.lateGraceMinutes;
    return { status: pastStart ? "ABSENT" : "NOT_CLOCKED_IN_YET", wasLate: false };
  }
  const wasLate =
    record.status === "LATE" ||
    (record.clockInAt !== null &&
      isLateClockIn(record.clockInAt, record.expectedStartMinute, record.lateGraceMinutes));
  if (record.clockInAt && !record.clockOutAt && date < today) {
    return { status: "NOT_CLOCKED_OUT", wasLate };
  }
  return { status: record.status as StaffAttendanceStatus, wasLate };
}

function toRow(
  user: { id: string; firstName: string; lastName: string },
  record: RecordLike | null,
  date: string,
  today: string,
  now: Date,
  settings: StaffAttendanceSettingsInput,
): StaffAttendanceRowDto {
  const { status, wasLate } = deriveStatus(record, date, today, now, settings);
  return {
    userId: user.id,
    name: `${user.firstName} ${user.lastName}`,
    date,
    status,
    wasLate,
    clockInAt: record?.clockInAt?.toISOString() ?? null,
    clockOutAt: record?.clockOutAt?.toISOString() ?? null,
    minutesWorked:
      record?.clockInAt && record.clockOutAt
        ? Math.max(
            0,
            Math.round((record.clockOutAt.getTime() - record.clockInAt.getTime()) / 60000),
          )
        : null,
    note: record?.note ?? null,
    corrected: record?.correctedBy != null,
  };
}

type Db = Parameters<Parameters<typeof withTenant>[1]>[0];

interface RequestContext {
  ipAddress: string | null;
}

@Injectable()
export class StaffAttendanceService {
  private async settings(
    db: Db,
    schoolId: string,
    canEdit: boolean,
  ): Promise<StaffAttendanceSettingsDto> {
    const school = await db.school.findUnique({
      where: { id: schoolId },
      select: { staffAttendanceStartMinute: true, staffAttendanceLateGraceMinutes: true },
    });
    return {
      startMinute: school?.staffAttendanceStartMinute ?? 450,
      lateGraceMinutes: school?.staffAttendanceLateGraceMinutes ?? 15,
      canEdit,
    };
  }

  private async audit(
    db: Db,
    authCtx: AuthContext,
    action: string,
    entityId: string,
    reqCtx: RequestContext,
    metadata: Record<string, string | number | boolean | null>,
  ): Promise<void> {
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action,
        entityType: "staff_attendance_record",
        entityId,
        ipAddress: reqCtx.ipAddress,
        metadata,
      },
    });
  }

  // =========================================================================
  // Own record + clock in/out (staff-attendance.clock)
  // =========================================================================
  async mine(
    authCtx: AuthContext,
    query: { from?: string; to?: string },
    now: Date = new Date(),
  ): Promise<MyStaffAttendanceDto> {
    const roleKeys = await getActiveUserRoleKeys(authCtx);
    const today = lagosDateString(now);
    const to = query.to ?? today;
    const from =
      query.from ??
      lagosDateString(new Date(now.getTime() - 13 * 24 * 60 * 60 * 1000));
    if (from > to) {
      throw new ValidationError("INVALID_RANGE", "The start date must be before the end date.");
    }
    const spanDays =
      (new Date(`${to}T12:00:00Z`).getTime() - new Date(`${from}T12:00:00Z`).getTime()) /
        86400000 +
      1;
    if (spanDays > MAX_HISTORY_DAYS) {
      throw new ValidationError(
        "RANGE_TOO_WIDE",
        `Choose at most ${MAX_HISTORY_DAYS} days at a time.`,
      );
    }
    return withTenant(authCtx.schoolId, async (db) => {
      const settings = await this.settings(
        db,
        authCtx.schoolId,
        roleKeys.some((key) => (SETTINGS_ROLES as readonly string[]).includes(key)),
      );
      const user = await db.user.findFirst({
        where: { id: authCtx.userId, schoolId: authCtx.schoolId },
        select: { id: true, firstName: true, lastName: true },
      });
      if (!user) throw new NotFoundError("Staff member not found.");
      const records = await db.staffAttendanceRecord.findMany({
        where: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          date: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) },
        },
        orderBy: { date: "desc" },
      });
      const byDate = new Map(
        records.map((record) => [record.date.toISOString().slice(0, 10), record]),
      );
      const history: StaffAttendanceRowDto[] = [];
      for (let offset = 0; offset < spanDays; offset += 1) {
        const date = new Date(new Date(`${to}T12:00:00Z`).getTime() - offset * 86400000)
          .toISOString()
          .slice(0, 10);
        history.push(toRow(user, byDate.get(date) ?? null, date, today, now, settings));
      }
      const todayRow =
        history.find((row) => row.date === today) ??
        toRow(user, byDate.get(today) ?? null, today, today, now, settings);
      return { today: todayRow, settings, history };
    });
  }

  async clockIn(
    authCtx: AuthContext,
    reqCtx: RequestContext,
    now: Date = new Date(),
  ): Promise<StaffAttendanceRowDto> {
    await getActiveUserRoleKeys(authCtx);
    const today = lagosDateString(now);
    return withTenant(authCtx.schoolId, async (db) => {
      const settings = await this.settings(db, authCtx.schoolId, false);
      const user = await db.user.findFirst({
        where: { id: authCtx.userId, schoolId: authCtx.schoolId },
        select: { id: true, firstName: true, lastName: true },
      });
      if (!user) throw new NotFoundError("Staff member not found.");
      const existing = await db.staffAttendanceRecord.findUnique({
        where: {
          schoolId_userId_date: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            date: new Date(`${today}T00:00:00Z`),
          },
        },
      });
      // Double-tap / retry: already clocked in today — return the record
      // unchanged rather than erroring or moving the first clock-in.
      if (existing?.clockInAt) {
        return toRow(user, existing, today, today, now, settings);
      }
      const status = isLateClockIn(now, settings.startMinute, settings.lateGraceMinutes)
        ? "LATE"
        : "PRESENT";
      const record = existing
        ? await db.staffAttendanceRecord.update({
            where: { id: existing.id },
            data: {
              status,
              clockInAt: now,
              expectedStartMinute: settings.startMinute,
              lateGraceMinutes: settings.lateGraceMinutes,
            },
          })
        : await db.staffAttendanceRecord.create({
            data: {
              schoolId: authCtx.schoolId,
              userId: authCtx.userId,
              date: new Date(`${today}T00:00:00Z`),
              status,
              clockInAt: now,
              expectedStartMinute: settings.startMinute,
              lateGraceMinutes: settings.lateGraceMinutes,
            },
          });
      await this.audit(db, authCtx, "staff-attendance.clock-in", record.id, reqCtx, {
        date: today,
        status,
        previousStatus: existing?.status ?? null,
      });
      return toRow(user, record, today, today, now, settings);
    });
  }

  async clockOut(
    authCtx: AuthContext,
    reqCtx: RequestContext,
    now: Date = new Date(),
  ): Promise<StaffAttendanceRowDto> {
    await getActiveUserRoleKeys(authCtx);
    const today = lagosDateString(now);
    return withTenant(authCtx.schoolId, async (db) => {
      const settings = await this.settings(db, authCtx.schoolId, false);
      const user = await db.user.findFirst({
        where: { id: authCtx.userId, schoolId: authCtx.schoolId },
        select: { id: true, firstName: true, lastName: true },
      });
      if (!user) throw new NotFoundError("Staff member not found.");
      const existing = await db.staffAttendanceRecord.findUnique({
        where: {
          schoolId_userId_date: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            date: new Date(`${today}T00:00:00Z`),
          },
        },
      });
      if (!existing?.clockInAt) {
        throw new ConflictError(
          "NOT_CLOCKED_IN",
          "You have not clocked in today, so there is nothing to clock out. If you forgot this morning, ask the Principal, Head Teacher or an admin to correct today.",
        );
      }
      if (existing.clockOutAt) {
        return toRow(user, existing, today, today, now, settings);
      }
      const record = await db.staffAttendanceRecord.update({
        where: { id: existing.id },
        data: { clockOutAt: now },
      });
      await this.audit(db, authCtx, "staff-attendance.clock-out", record.id, reqCtx, {
        date: today,
      });
      return toRow(user, record, today, today, now, settings);
    });
  }

  // =========================================================================
  // Whole-school day (staff-attendance.read)
  // =========================================================================
  async day(
    authCtx: AuthContext,
    query: { date?: string },
    now: Date = new Date(),
  ): Promise<StaffAttendanceDayDto> {
    const roleKeys = await getActiveUserRoleKeys(authCtx);
    if (!roleKeys.some((key) => (READ_ROLES as readonly string[]).includes(key))) {
      throw new ForbiddenError(
        "The whole-school staff attendance list is for the owner, admins, Principal, Head Teacher and deputies. You can see your own record above.",
      );
    }
    const canManage = roleKeys.some((key) =>
      (MANAGE_ROLES as readonly string[]).includes(key),
    );
    const today = lagosDateString(now);
    const date = query.date ?? today;
    if (date > today) {
      throw new ValidationError("FUTURE_DATE", "Staff attendance cannot be shown for a future day.");
    }
    return withTenant(authCtx.schoolId, async (db) => {
      const settings = await this.settings(db, authCtx.schoolId, false);
      const staff = await db.user.findMany({
        where: {
          schoolId: authCtx.schoolId,
          isActive: true,
          archivedAt: null,
          employmentStatus: "ACTIVE",
        },
        select: { id: true, firstName: true, lastName: true },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      });
      const records = await db.staffAttendanceRecord.findMany({
        where: { schoolId: authCtx.schoolId, date: new Date(`${date}T00:00:00Z`) },
      });
      const byUser = new Map(records.map((record) => [record.userId, record]));
      const rows = staff.map((user) =>
        toRow(user, byUser.get(user.id) ?? null, date, today, now, settings),
      );
      const summary: Record<StaffAttendanceStatus, number> = {
        PRESENT: 0,
        LATE: 0,
        ABSENT: 0,
        EXCUSED: 0,
        NOT_CLOCKED_OUT: 0,
        NOT_CLOCKED_IN_YET: 0,
      };
      for (const row of rows) summary[row.status] += 1;
      return { date, isToday: date === today, settings, summary, canManage, rows };
    });
  }

  // =========================================================================
  // Correction (staff-attendance.manage; deputies are read-only)
  // =========================================================================
  async correct(
    authCtx: AuthContext,
    userId: string,
    date: string,
    input: CorrectStaffAttendanceInput,
    reqCtx: RequestContext,
    now: Date = new Date(),
  ): Promise<StaffAttendanceRowDto> {
    await assertUserActiveAndHasOneOf(authCtx, MANAGE_ROLES);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T12:00:00Z`).getTime())) {
      throw new ValidationError("INVALID_DATE", "Use a date like 2026-12-19.");
    }
    const today = lagosDateString(now);
    if (date > today) {
      throw new ValidationError("FUTURE_DATE", "Staff attendance cannot be corrected for a future day.");
    }
    for (const [label, value] of [
      ["Clock-in", input.clockInAt],
      ["Clock-out", input.clockOutAt],
    ] as const) {
      if (value && lagosDateString(new Date(value)) !== date) {
        throw new ValidationError(
          "TIME_OUTSIDE_DAY",
          `${label} must fall on ${date} (Lagos time). Overnight clock-outs are corrected on the day the person clocked in, with the time they actually left noted.`,
        );
      }
    }
    if (
      (input.status === "ABSENT" || input.status === "EXCUSED") &&
      (input.clockInAt || input.clockOutAt)
    ) {
      throw new ValidationError(
        "TIMES_WITH_ABSENCE",
        "An absent or excused day cannot also have clock-in/out times. Clear the times, or choose Present/Late.",
      );
    }
    return withTenant(authCtx.schoolId, async (db) => {
      const settings = await this.settings(db, authCtx.schoolId, false);
      const user = await db.user.findFirst({
        where: { id: userId, schoolId: authCtx.schoolId },
        select: { id: true, firstName: true, lastName: true },
      });
      // Same 404 whether the person is in another school or does not
      // exist — never confirm another tenant's ids.
      if (!user) throw new NotFoundError("Staff member not found.");
      const existing = await db.staffAttendanceRecord.findUnique({
        where: {
          schoolId_userId_date: {
            schoolId: authCtx.schoolId,
            userId,
            date: new Date(`${date}T00:00:00Z`),
          },
        },
      });
      const clockInAt =
        input.clockInAt === undefined
          ? (existing?.clockInAt ?? null)
          : input.clockInAt
            ? new Date(input.clockInAt)
            : null;
      const clockOutAt =
        input.clockOutAt === undefined
          ? (existing?.clockOutAt ?? null)
          : input.clockOutAt
            ? new Date(input.clockOutAt)
            : null;
      const cleared = input.status === "ABSENT" || input.status === "EXCUSED";
      const data = {
        status: input.status,
        clockInAt: cleared ? null : clockInAt,
        clockOutAt: cleared ? null : clockOutAt,
        note: input.note === undefined ? (existing?.note ?? null) : input.note,
        expectedStartMinute: existing?.expectedStartMinute ?? settings.startMinute,
        lateGraceMinutes: existing?.lateGraceMinutes ?? settings.lateGraceMinutes,
        correctedBy: authCtx.userId,
        correctedAt: now,
      };
      const record = existing
        ? await db.staffAttendanceRecord.update({ where: { id: existing.id }, data })
        : await db.staffAttendanceRecord.create({
            data: {
              schoolId: authCtx.schoolId,
              userId,
              date: new Date(`${date}T00:00:00Z`),
              ...data,
            },
          });
      await this.audit(db, authCtx, "staff-attendance.correct", record.id, reqCtx, {
        date,
        targetUserId: userId,
        previousStatus: existing?.status ?? null,
        status: input.status,
      });
      return toRow(user, record, date, today, now, settings);
    });
  }

  // =========================================================================
  // Settings (read: clock holders; write: owner/admin)
  // =========================================================================
  async getSettings(authCtx: AuthContext): Promise<StaffAttendanceSettingsDto> {
    const roleKeys = await getActiveUserRoleKeys(authCtx);
    return withTenant(authCtx.schoolId, (db) =>
      this.settings(
        db,
        authCtx.schoolId,
        roleKeys.some((key) => (SETTINGS_ROLES as readonly string[]).includes(key)),
      ),
    );
  }

  async updateSettings(
    authCtx: AuthContext,
    input: StaffAttendanceSettingsInput,
    reqCtx: RequestContext,
  ): Promise<StaffAttendanceSettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, SETTINGS_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const before = await this.settings(db, authCtx.schoolId, true);
      await db.school.update({
        where: { id: authCtx.schoolId },
        data: {
          staffAttendanceStartMinute: input.startMinute,
          staffAttendanceLateGraceMinutes: input.lateGraceMinutes,
        },
      });
      await this.audit(db, authCtx, "staff-attendance.settings", authCtx.schoolId, reqCtx, {
        previousStartMinute: before.startMinute,
        previousLateGraceMinutes: before.lateGraceMinutes,
        startMinute: input.startMinute,
        lateGraceMinutes: input.lateGraceMinutes,
      });
      return { ...input, canEdit: true };
    });
  }
}
