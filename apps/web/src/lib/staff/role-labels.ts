// Plain school language for staff access (#626). One vocabulary everywhere:
// the invite form, the staff filter, Staff access and the permissions
// matrix all read from here, so a role you can filter by is a role you can
// give someone, under the same name.

export const STAFF_ROLE_OPTIONS: { key: string; name: string; plain: string }[] = [
  { key: "owner", name: "Owner", plain: "Owns the school account. Can do everything." },
  { key: "admin", name: "Administrator", plain: "Runs the school day to day. Almost everything except owner-only actions." },
  { key: "principal", name: "Principal", plain: "Appointment held alongside a main role. Oversees results and parent messages." },
  { key: "head_teacher", name: "Head Teacher", plain: "Appointment held alongside a main role. Oversees classes, teachers and results." },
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
  { job: "Principal / Head Teacher (appointment)", can: "Everything their main role allows, plus result sign-off and parent-message oversight", cannot: "Anything on its own — always held with a main role like Teacher or Administrator" },
  { job: "Teacher", can: "Register and scores for their classes/subjects, lesson notes, homework", cannot: "Fees, payroll, other teachers' classes, school settings" },
  { job: "Bursar", can: "Fees, bills (invoices), payments, debtors, payroll", cannot: "Student/class records, scores, inviting staff" },
  { job: "Health officer / Librarian / House master / Storekeeper", can: "Their own area only (health, library, hostel, store)", cannot: "Fees, scores, staff access, settings" },
];
