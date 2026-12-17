// Plain school language for staff access (#626). One vocabulary everywhere:
// the invite form, the staff filter, Staff access and the permissions
// matrix all read from here, so a role you can filter by is a role you can
// give someone, under the same name.

export const STAFF_ROLE_OPTIONS: { key: string; name: string; plain: string }[] = [
  { key: "owner", name: "Owner", plain: "Owns the school account. Can do everything." },
  { key: "admin", name: "Administrator", plain: "Runs the school day to day. Almost everything except owner-only actions." },
  { key: "principal", name: "Principal", plain: "Extra duty alongside a main role. Whole-school oversight dashboard, results approval, parent messages." },
  { key: "head_teacher", name: "Head Teacher (Headmistress/Headmaster)", plain: "Extra duty alongside a main role. Whole-school oversight dashboard, classes/teachers/results, parent messages." },
  { key: "vice_principal", name: "Vice Principal", plain: "Extra duty alongside a main role. Deputises: whole-school oversight dashboard, approvals, parent messages." },
  { key: "assistant_head_teacher", name: "Assistant Head Teacher", plain: "Extra duty alongside a main role. Deputises for the Head Teacher: whole-school oversight, approvals, parent messages." },
  { key: "hod_coordinator", name: "HOD / Level Coordinator", plain: "Extra duty alongside a main role. Reviews scores and results completeness for their subject/level." },
  { key: "exam_officer", name: "Exam Officer", plain: "Extra duty alongside a main role. Exams, CBT, exam papers and results collation." },
  { key: "guidance_counsellor", name: "Guidance Counsellor", plain: "Extra duty alongside a main role. Behaviour and welfare cases. No health records or fees." },
  { key: "secretary", name: "Secretary / Admin Officer", plain: "Front-office records, admissions read, parent inbox and calendar. No fees or settings." },
  { key: "teacher", name: "Teacher", plain: "Their classes and subjects: register, scores, lesson notes." },
  { key: "bursar", name: "Bursar", plain: "Fees, bills (invoices), payments and payroll. No class or student records." },
  { key: "admission_officer", name: "Admissions officer", plain: "Appointment: handles admission applications alongside a main role." },
  { key: "inbox_officer", name: "Inbox officer", plain: "Appointment: helps answer parent messages alongside a main role." },
  { key: "health_officer", name: "Health officer", plain: "Students' health records and sickbay." },
  { key: "librarian", name: "Librarian", plain: "Library books and lending." },
  { key: "house_master", name: "House master", plain: "Hostel boarders and visitor log." },
  { key: "storekeeper", name: "Storekeeper", plain: "School store and asset register." },
];

export const ROLE_NAME: Record<string, string> = Object.fromEntries(
  STAFF_ROLE_OPTIONS.map((r) => [r.key, r.name]),
);

/** "Teacher + Head Teacher" for an invitation with an appointment. */
export function invitationRoleLabel(roleKey: string, appointmentRoleKeys: string[] = []): string {
  const parts = [ROLE_NAME[roleKey] ?? roleKey, ...appointmentRoleKeys.map((k) => ROLE_NAME[k] ?? k)];
  return parts.join(" + ");
}

/** Who can do what, in words a proprietor can check before inviting. */
export const PERMISSIONS_MATRIX: { job: string; can: string; cannot: string }[] = [
  { job: "Owner", can: "Everything, including inviting administrators and deleting records", cannot: "—" },
  { job: "Administrator", can: "Students, staff, classes, fees, results, settings; invite staff (not administrators)", cannot: "Owner-only deletions and inviting administrators" },
  { job: "Principal / Head Teacher (Headmistress/Headmaster) / Vice Principal / Assistant Head Teacher (extra duty)", can: "Whole-school oversight dashboard (enrolment, attendance, fees summary), students/classes/staff lists, report-card approval and release, behaviour decisions, announcements, parent messages — plus everything their main role allows", cannot: "Payroll, recording payments, inviting staff or changing access, school settings, health records. Always held with a main role like Teacher" },
  { job: "HOD / Level Coordinator (extra duty)", can: "Review scores and results completeness, subjects/classes/timetable read — plus their main role", cannot: "Fees, payroll, approving/releasing report cards, staff access, settings" },
  { job: "Exam Officer (extra duty)", can: "CBT sittings, exam papers, question approval, results collation and completeness — plus their main role", cannot: "Fees, payroll, result PINs, staff access, settings" },
  { job: "Guidance Counsellor (extra duty)", can: "Behaviour/welfare cases and decisions, student/guardian read, parent messages — plus their main role", cannot: "Health records, fees, payroll, staff access, settings" },
  { job: "Secretary / Admin Officer", can: "Student/guardian/enrolment and admissions read, parent inbox, calendar", cannot: "Fees, payroll, inviting staff or changing access, school settings, sending announcements" },
  { job: "Teacher", can: "Register and scores for their classes/subjects, lesson notes, homework", cannot: "Fees, payroll, other teachers' classes, school settings" },
  { job: "Bursar", can: "Fees, bills (invoices), payments, debtors, payroll", cannot: "Student/class records, scores, inviting staff" },
  { job: "Health officer / Librarian / House master / Storekeeper", can: "Their own area only (health, library, hostel, store)", cannot: "Fees, scores, staff access, settings" },
];
