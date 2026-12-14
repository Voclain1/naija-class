"use client";

import {
  HolderWorkspace,
  SmartAttendanceShell,
} from "@/components/smart-attendance/workspace";

export default function SmartAttendanceStaffPage() {
  return (
    <SmartAttendanceShell
      active="staff"
      title="Staff"
      subtitle="Staff arrival and departure by school day, including shift-schedule lateness where schedules are enabled. Pick a date, search by name or role, and open a person for the events behind the day."
    >
      <HolderWorkspace kind="STAFF" />
    </SmartAttendanceShell>
  );
}
