import type {
  CorrectStaffAttendanceInput,
  MyStaffAttendanceDto,
  StaffAttendanceDayDto,
  StaffAttendanceRowDto,
  StaffAttendanceSettingsDto,
  StaffAttendanceSettingsInput,
} from "@school-kit/types";

import { apiFetch } from "../api-client";

// Staff attendance (2026-12-19): own clock-in/out for every staff member;
// the whole-school day list only answers for owner/admin/Principal/Head
// Teacher/deputies (the page hides that section on a 403).
export function getMyStaffAttendance(): Promise<MyStaffAttendanceDto> {
  return apiFetch<MyStaffAttendanceDto>("/staff-attendance/me", { method: "GET" });
}

export function clockIn(): Promise<StaffAttendanceRowDto> {
  return apiFetch<StaffAttendanceRowDto>("/staff-attendance/me/clock-in", {
    method: "POST",
    body: {},
  });
}

export function clockOut(): Promise<StaffAttendanceRowDto> {
  return apiFetch<StaffAttendanceRowDto>("/staff-attendance/me/clock-out", {
    method: "POST",
    body: {},
  });
}

export function getStaffAttendanceDay(date?: string): Promise<StaffAttendanceDayDto> {
  const params = date ? `?date=${encodeURIComponent(date)}` : "";
  return apiFetch<StaffAttendanceDayDto>(`/staff-attendance${params}`, { method: "GET" });
}

export function correctStaffAttendance(
  userId: string,
  date: string,
  input: CorrectStaffAttendanceInput,
): Promise<StaffAttendanceRowDto> {
  return apiFetch<StaffAttendanceRowDto>(
    `/staff-attendance/${encodeURIComponent(userId)}/${encodeURIComponent(date)}`,
    { method: "PUT", body: input },
  );
}

export function updateStaffAttendanceSettings(
  input: StaffAttendanceSettingsInput,
): Promise<StaffAttendanceSettingsDto> {
  return apiFetch<StaffAttendanceSettingsDto>("/staff-attendance/settings", {
    method: "PUT",
    body: input,
  });
}
