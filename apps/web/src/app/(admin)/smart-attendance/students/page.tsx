"use client";

import {
  HolderWorkspace,
  SmartAttendanceShell,
} from "@/components/smart-attendance/workspace";

export default function SmartAttendanceStudentsPage() {
  return (
    <SmartAttendanceShell
      active="students"
      title="Students"
      subtitle="Student arrival and departure by school day. Pick a date, find a holder reference, open the detail to see the gate events behind the day."
    >
      <HolderWorkspace kind="STUDENT" />
    </SmartAttendanceShell>
  );
}
