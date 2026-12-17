// Plain school language for staff access (#626). One vocabulary everywhere:
// the invite form, the staff filter, Staff access and the permissions
// matrix all read from here, under the same names. The filter lists every
// role below; the invite form offers a subset as the main role (never
// owner, admissions officer or inbox officer — those two are appointed in
// Settings) plus the extra duties, so filter and invite are not identical
// lists. "Cannot" in the matrix means that duty alone cannot: another role
// the same person holds may allow it.

export const STAFF_ROLE_OPTIONS: { key: string; name: string; plain: string }[] = [
  { key: "owner", name: "Owner", plain: "Owns the school account. Can do everything SchoolKit offers." },
  { key: "admin", name: "Administrator", plain: "Runs the school day to day with the owner. Almost everything except owner-only actions. Not the front-desk role — see Secretary." },
  { key: "principal", name: "Principal", plain: "Extra duty alongside a main role. Whole-school oversight dashboard, attendance exceptions, report-card approval and release, behaviour decisions, announcements incl. email/website, admissions review (no applicant documents), Insights, parent messages incl. flagged." },
  { key: "head_teacher", name: "Head Teacher (Headmistress/Headmaster)", plain: "Extra duty alongside a main role. Usually leads nursery/primary, but oversight in SchoolKit is whole-school: dashboard, attendance exceptions, report-card approval and release, behaviour decisions, announcements incl. email/website, admissions review (no applicant documents), Insights, parent messages incl. flagged." },
  { key: "vice_principal", name: "Vice Principal", plain: "Extra duty alongside a main role. Deputises with whole-school oversight: attendance exceptions, report-card approval and release, behaviour decisions, in-app announcements, admissions review (no applicant documents), parent-message reply/start. No mass email, website announcements, flagged messages or Insights." },
  { key: "assistant_head_teacher", name: "Assistant Head Teacher", plain: "Extra duty alongside a main role. Deputises for the Head Teacher with whole-school oversight: attendance exceptions, report-card approval and release, behaviour decisions, in-app announcements, admissions review (no applicant documents), parent-message reply/start. No mass email, website announcements, flagged messages or Insights." },
  { key: "hod_coordinator", name: "HOD / Level Coordinator", plain: "Extra duty alongside a main role. Reviews scores and results completeness. No department scoping yet, so those reads are whole-school." },
  { key: "exam_officer", name: "Exam Officer", plain: "Extra duty alongside a main role. Exams, CBT, exam papers, question approval and results collation. Whole-school student list, no guardian contacts." },
  { key: "guidance_counsellor", name: "Guidance Counsellor", plain: "Extra duty alongside a main role. Behaviour and welfare cases and decisions, whole-school student/guardian read, parent messages. No health records or fees." },
  { key: "secretary", name: "Secretary / Admin Officer", plain: "Main front-office role (not an admin). Whole-school student/guardian records, admissions list, parent inbox, calendar read only. No fees, settings or inviting staff." },
  { key: "teacher", name: "Teacher", plain: "Their own classes and subjects: register, scores, homework, lesson notes, health note for children they teach." },
  { key: "bursar", name: "Bursar", plain: "Fees, bills (invoices), payments and preparing payroll. No student record pages, scores or settings; parent messages only if addressed to them." },
  { key: "admission_officer", name: "Admissions officer", plain: "Extra duty appointed in Settings → Admissions, alongside a main role. Handles applications and applicant documents; admitting stays owner/admin." },
  { key: "inbox_officer", name: "Inbox officer", plain: "Extra duty appointed in Settings → Messaging, alongside a main role. Answers parent messages to the school office." },
  { key: "health_officer", name: "Health officer", plain: "Students' health records and sickbay only. No School news from this role alone." },
  { key: "librarian", name: "Librarian", plain: "Library books and lending only. No School news from this role alone." },
  { key: "house_master", name: "House master", plain: "Hostel boarders and visitor log only. No School news from this role alone." },
  { key: "storekeeper", name: "Storekeeper", plain: "School store and asset register only; does not sell. No School news from this role alone." },
];

export const ROLE_NAME: Record<string, string> = Object.fromEntries(
  STAFF_ROLE_OPTIONS.map((r) => [r.key, r.name]),
);

/** "Teacher + Head Teacher" for an invitation with an appointment. */
export function invitationRoleLabel(roleKey: string, appointmentRoleKeys: string[] = []): string {
  const parts = [ROLE_NAME[roleKey] ?? roleKey, ...appointmentRoleKeys.map((k) => ROLE_NAME[k] ?? k)];
  return parts.join(" + ");
}

/** Who can do what, in words a proprietor can check before inviting.
 * "Cannot" means that duty alone cannot — another role the same person
 * holds may allow it (Admin + Principal can invite because they are Admin;
 * Teacher + Principal sees the health note for their own class). */
export const PERMISSIONS_MATRIX: { job: string; can: string; cannot: string }[] = [
  { job: "Owner", can: "Everything SchoolKit offers, including inviting administrators, reopening report cards and owner-only deletions", cannot: "Student records are not hard-deleted" },
  { job: "Administrator", can: "Students, staff, classes, fees, results, settings; invite staff (not administrators). For a trusted co-manager only — not the front desk", cannot: "Inviting administrators, reopening report cards, owner-only deletions, owner's two-factor sign-in, messaging-wallet top-up / paid messaging" },
  { job: "Secretary / Admin Officer (main role)", can: "Front office: whole-school student/guardian/enrolment read, admissions list and staff list read, parent inbox (read, reply, start), calendar and announcements read, download tables they can see", cannot: "Applicant documents, deciding admissions, sending announcements, adding calendar events, fees, payroll, inviting staff or changing access, school settings" },
  { job: "Principal / Head Teacher (Headmistress/Headmaster) (extra duty)", can: "Whole-school oversight dashboard (enrolment, attendance, fees summary), student/guardian/classes/staff lists, attendance oversight incl. marking/correcting any register, report-card approval and release, behaviour decisions, announcements incl. emailing families and the school website, Insights (spends AI budget), admissions review (start review, assessment, result — no applicant documents), parent messages incl. flagged — plus everything their main role allows. Head Teacher oversight is whole-school, not only nursery/primary", cannot: "Payroll, recording payments/refunds, inviting staff or changing access, school settings, health records, applicant documents, offering/rejecting/admitting applicants, whole-school table export, reopening report cards. Always held with a main role like Teacher" },
  { job: "Vice Principal / Assistant Head Teacher (extra duty, deputies)", can: "Whole-school oversight dashboard (enrolment, attendance, fees summary), student/guardian/classes/staff lists, attendance oversight incl. marking/correcting any register, report-card approval and release, behaviour decisions, in-app announcements (withdraw own only), admissions review (start review, assessment, result — no applicant documents), parent messages read/reply/start — plus everything their main role allows. Assistant Head Teacher oversight is whole-school, not only nursery/primary", cannot: "Emailing families, website announcements, withdrawing someone else's announcement, flagged parent messages, Insights/AI spend, applicant documents, offering/rejecting/admitting applicants, payroll, recording payments, inviting staff or changing access, school settings, health records, whole-school table export, reopening report cards. Always held with a main role" },
  { job: "HOD / Level Coordinator (extra duty)", can: "Review scores, report cards, form-teacher comments and results completeness; subjects/classes/timetable/grading-scheme, announcements and calendar read; download tables they can see — plus their main role. Limitation: no department scoping yet, so score reads are whole-school", cannot: "Student/guardian lists, attendance, parent messages, approving/releasing report cards, fees, payroll, staff access, settings" },
  { job: "Exam Officer (extra duty)", can: "CBT sittings, exam papers, question approval, results collation and completeness; whole-school student/enrolment list; subjects/classes/timetable, announcements and calendar read; download tables they can see — plus their main role", cannot: "Guardian contacts, parent messages, approving/releasing report cards, AI question generation, result PINs, fees, payroll, staff access, settings" },
  { job: "Guidance Counsellor (extra duty)", can: "Behaviour/welfare cases: record, propose and decide (withdraw own records only); whole-school student/guardian read; parent messages read/reply/start; announcements and calendar read; download tables they can see — plus their main role", cannot: "Withdrawing a colleague's behaviour record, health records, fees, payroll, staff access, settings" },
  { job: "Admissions officer (extra duty, appointed in Settings)", can: "Admission applications through review and offer, including applicant documents — plus their main role", cannot: "Admitting a child, admissions settings, fees, results, health records, staff access, settings" },
  { job: "Inbox officer (extra duty, appointed in Settings)", can: "Answer parent messages to the school office and start a conversation — plus their main role", cannot: "Student records, fees, results, health records, staff access, settings" },
  { job: "Teacher", can: "Register and scores for their own classes/subjects, homework, lesson notes, question bank/exam papers/CBT for their subjects, health note for children they teach, behaviour records (withdraw own only), parent messages addressed to them", cannot: "Other teachers' classes, approving/releasing report cards, deciding discipline, fees, payroll, inviting staff, school settings" },
  { job: "Bursar", can: "Fees, bills (invoices), payments, debtors, discounts, expenses, preparing payroll, store selling/stock approval, homework look-up, calendar and School news; parent messages only if addressed/passed to them", cannot: "Student record pages, staff records, scores/results, settings, refunds, salary transfers, inviting staff" },
  { job: "Health officer / Librarian / House master / Storekeeper", can: "Their own area only (health, library, hostel, store)", cannot: "Fees, scores, staff access, settings, and School news from that role alone" },
];
