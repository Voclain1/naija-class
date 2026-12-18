import { z } from "zod";

// Staff attendance (2026-12-19): clock-in/out for EMPLOYEES. This is not
// student attendance (`attendance.*`, class registers) and not Smart
// Attendance gate presence (`presence.*`, PRs #619/#621) — a separate,
// simple self-service clock with leadership visibility:
//   - staff-attendance.clock  — clock yourself in/out, see your own record
//   - staff-attendance.read   — whole-school list (owner/admin/principal/
//                               head teacher/deputies)
//   - staff-attendance.manage — correct a record / mark absent or excused
//                               (owner/admin/principal/head teacher;
//                               deputies read only)
// Days are Africa/Lagos calendar days (UTC+1, no DST). "Late" is a
// clock-in after the school's start time plus its grace minutes; both are
// snapshotted onto the record so changing the setting never rewrites
// history.

export const STAFF_ATTENDANCE_STATUSES = [
  "PRESENT",
  "LATE",
  "ABSENT",
  "EXCUSED",
  "NOT_CLOCKED_OUT",
  "NOT_CLOCKED_IN_YET",
] as const;
export type StaffAttendanceStatus = (typeof STAFF_ATTENDANCE_STATUSES)[number];

// Statuses a manager may set by hand. NOT_CLOCKED_OUT / NOT_CLOCKED_IN_YET
// are derived from the clock times and the day, never stored or set.
export const STAFF_ATTENDANCE_CORRECTABLE_STATUSES = [
  "PRESENT",
  "LATE",
  "ABSENT",
  "EXCUSED",
] as const;
export type StaffAttendanceCorrectableStatus =
  (typeof STAFF_ATTENDANCE_CORRECTABLE_STATUSES)[number];

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-19")
  .refine((value) => {
    const parsed = new Date(`${value}T12:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, "That is not a real calendar date");

export const staffAttendanceDayQuerySchema = z.object({
  date: dateString.optional(),
});
export type StaffAttendanceDayQuery = z.infer<typeof staffAttendanceDayQuerySchema>;

export const staffAttendanceHistoryQuerySchema = z.object({
  from: dateString.optional(),
  to: dateString.optional(),
});
export type StaffAttendanceHistoryQuery = z.infer<typeof staffAttendanceHistoryQuerySchema>;

export const correctStaffAttendanceSchema = z
  .object({
    status: z.enum(STAFF_ATTENDANCE_CORRECTABLE_STATUSES),
    clockInAt: z.string().datetime({ offset: true }).nullable().optional(),
    clockOutAt: z.string().datetime({ offset: true }).nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .refine(
    (value) =>
      !value.clockInAt || !value.clockOutAt || new Date(value.clockOutAt) > new Date(value.clockInAt),
    { message: "Clock-out must be after clock-in" },
  );
export type CorrectStaffAttendanceInput = z.infer<typeof correctStaffAttendanceSchema>;

// Minutes since midnight, Lagos wall clock (CLAUDE.md time-of-day rule).
export const staffAttendanceSettingsSchema = z.object({
  startMinute: z.number().int().min(0).max(1439),
  lateGraceMinutes: z.number().int().min(0).max(240),
});
export type StaffAttendanceSettingsInput = z.infer<typeof staffAttendanceSettingsSchema>;

export interface StaffAttendanceSettingsDto extends StaffAttendanceSettingsInput {
  /** Owner/admin may change the start time; everyone else reads it. */
  canEdit: boolean;
}

export interface StaffAttendanceRowDto {
  userId: string;
  name: string;
  /** Lagos calendar day, YYYY-MM-DD. */
  date: string;
  status: StaffAttendanceStatus;
  /** True when the clock-in was after start + grace, even if the day
   *  later became NOT_CLOCKED_OUT. */
  wasLate: boolean;
  clockInAt: string | null;
  clockOutAt: string | null;
  /** Whole minutes between clock-in and clock-out; null until both exist. */
  minutesWorked: number | null;
  note: string | null;
  corrected: boolean;
}

export interface StaffAttendanceDayDto {
  date: string;
  /** True when `date` is today in Lagos. */
  isToday: boolean;
  settings: StaffAttendanceSettingsDto;
  summary: Record<StaffAttendanceStatus, number>;
  /** Owner/admin/Principal/Head Teacher may correct; deputies read only. */
  canManage: boolean;
  rows: StaffAttendanceRowDto[];
}

export interface MyStaffAttendanceDto {
  today: StaffAttendanceRowDto;
  settings: StaffAttendanceSettingsDto;
  /** Most recent days first, including today. */
  history: StaffAttendanceRowDto[];
}
