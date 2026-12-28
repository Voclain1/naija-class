import {
  BarChart3,
  IdCard,
  BookOpenCheck,
  Bus,
  BedDouble,
  DoorOpen,
  Inbox,
  Library,
  Package,
  Megaphone,
  CalendarClock,
  CalendarCheck,
  ScanLine,
  CalendarDays,
  Globe,
  ClipboardList,
  Contact,
  FileBarChart,
  FileQuestion,
  FileSearch,
  FileText,
  GraduationCap,
  HeartPulse,
  History,
  Stethoscope,
  LayoutDashboard,
  NotebookText,
  ScrollText,
  ShieldAlert,
  MonitorCheck,
  Newspaper,
  Settings,
  Sparkles,
  SlidersHorizontal,
  UserCircle,
  Upload,
  UserPlus,
  Users,
  Wallet,
  type LucideIcon,
  MessagesSquare,
} from "lucide-react";

import type { NavGroupKey } from "./nav-groups";
import type { SchoolModuleKey } from "@school-kit/types";

export interface NavItem {
  /** Stable key shared by navigation, search and task launchers. */
  id?: string;
  label: string;
  href: string;
  icon: LucideIcon;
  enabled: boolean;
  // Permission required to see this item. Omitted -> visible to anyone who
  // reaches the admin shell at all (today: owner/admin, both of which hold
  // every permission below anyway). Set on items a narrower role (bursar)
  // might reach the shell without holding — see useVisibleAdminNavItems()
  // in sidebar.tsx, which filters NAV_ITEMS against the signed-in user's
  // actual permissions rather than assuming shell access implies full access.
  requiredPermission?: string;
  // Visible when the person holds ANY of these (finance visibility grants
  // can open one finance section without the dashboard, 2026-12-19).
  requiredAnyPermission?: string[];
  // Visible only to holders of one of these roles, on top of any
  // permission gate: for owner/admin screens whose permission a narrower
  // role also holds for a scoped purpose (the admin Gradebook picker —
  // every teacher holds assessment-score.create for their own subjects,
  // roles QA 2026-12-20).
  requiredRoleKeys?: string[];
  // The family this page belongs to in the menu (nav-groups.ts). Omitted ->
  // the item stands on its own (Dashboard, Profile).
  group?: NavGroupKey;
  // Everyday words a member of staff might type in the menu's search box to
  // find this page ("fees" finds Finance, "parents" finds Guardians).
  keywords?: string[];
  // Hidden from anyone who holds this permission: for a page that a stronger
  // one already covers (School news is the reading view of Announcements, so
  // whoever sends announcements sees the sending desk instead).
  hiddenWithPermission?: string;
  /** School-selected product area. Omitted means always-visible shell/setup. */
  module?: SchoolModuleKey;
}

/** Null/undefined preferences belong to schools created before module choices existed. */
export function isSchoolModuleVisible(
  module: SchoolModuleKey | undefined,
  selected: readonly SchoolModuleKey[] | undefined,
): boolean {
  return !module || selected === undefined || selected.includes(module);
}

// Shared between the sidebar and the ⌘K command dialog — one source of truth
// for "what pages exist and are they live yet."
//
// The mockup's "LATER PHASES" section lists Attendance/Report cards/Staff &
// payroll/Communication/AI tutor as an illustrative example, but those first
// four are real, shipped features in THIS codebase (Phase 2-4) — greying them
// out here would be a functional regression dressed up as a restyle, not a
// visual change. Only what's genuinely unbuilt goes in LATER_PHASE_ITEMS:
// Reports (pre-existing disabled item), AI Tutor (Phase 5, not started), and
// four items added 2026-07-31 (Arinzechukwu's request) — Timetable
// generator, Event calendar, Assessments & exams, Result checker — all
// still-unbuilt features tracked in docs/deferred.md's "Future feature
// ideas" section. (Lesson notes was a fifth until 2026-09-08, when it was
// promoted to a live NAV_ITEM: the feature had in fact shipped in the
// teacher shell as /teacher/lesson-plans and only the nav entry was stale.) Same treatment: greyed out, non-clickable (NavList's
// `!item.enabled` branch renders a non-link span with `title="Coming soon"`),
// no functionality behind them yet.
//
// Event calendar left this list on 2026-09-13, promoted to NAV_ITEMS when
// Phase 8 / CP1 shipped it (docs/modules/phase-8.md §15). Reports followed with
// Phase 8 / CP2 (§16). Timetable followed with Phase 8 / CP3 (§17).
export const NAV_ITEMS: NavItem[] = [
  { id: "dashboard", label: "Dashboard", href: "/dashboard", icon: LayoutDashboard, enabled: true, requiredPermission: "dashboard.read" },
  { label: "Students", href: "/students", icon: GraduationCap, group: "students", module: "students", keywords: ["pupils", "children", "learners"], enabled: true, requiredPermission: "student.read" },
  // Guided-setup support sessions hold student.import but deliberately not
  // student.read, so the roster entry above hides the only import door.
  // This entry is for them: hidden from student.read holders, who reach
  // import from the roster as before. No student list is exposed.
  { label: "Import students", href: "/students/import", icon: Upload, group: "students", module: "students", keywords: ["import", "csv", "upload pupils", "bulk students"], enabled: true, requiredPermission: "student.import", hiddenWithPermission: "student.read" },
  // Added 2026-09-16. The guardian roster — the parent-facing product's front
  // door, which did not exist: parents were reachable only one student at a
  // time. Gated on guardian.read, which owner and admin hold.
  { label: "Parents & guardians", href: "/guardians", icon: Contact, group: "students", module: "parent-communication", keywords: ["guardians", "parents", "families"], enabled: true, requiredPermission: "guardian.read" },
  { label: "Staff", href: "/staff", icon: Users, group: "staff", keywords: ["teachers", "employees", "salary", "invite"], enabled: true, requiredPermission: "user.read" },
  // Staff attendance (2026-12-19): employee clock-in/out. Leadership
  // (staff-attendance.read) sees the whole school; any staff member in
  // this shell (bursar, secretary…) clocks themselves in. Student
  // registers stay under "Attendance" below.
  { label: "Staff attendance", href: "/staff-attendance", icon: CalendarClock, group: "staff", keywords: ["clock in", "clock out", "staff present", "late", "absent staff"], enabled: true, requiredAnyPermission: ["staff-attendance.read", "staff-attendance.clock"] },
  { label: "HR", href: "/hr", icon: Users, group: "staff", keywords: ["hr", "employees", "departments", "onboarding", "probation", "documents"], enabled: true, requiredPermission: "hr.read" },
  { label: "Students in classes", href: "/enrollments", icon: UserPlus, group: "students", module: "students", keywords: ["enrollments", "classes", "placement", "promote", "term"], enabled: true, requiredPermission: "enrollment.read" },
  // Guided-setup support holds promotion.commit (TERM_ROLL only, enforced
  // server-side) but not enrollment.read, so the entry above hides the
  // Bring students forward door. Hidden from enrollment.read holders, who
  // reach it from Students in classes as before.
  { label: "Bring students forward", href: "/enrollments/promote", icon: UserPlus, group: "students", module: "students", keywords: ["bring forward", "term roll", "next term", "promote"], enabled: true, requiredPermission: "promotion.commit", hiddenWithPermission: "enrollment.read" },
  {
    id: "attendance",
    label: "Attendance",
    href: "/teacher/attendance",
    icon: CalendarCheck,
    group: "academics",
    module: "attendance",
    keywords: ["class register", "register", "mark attendance", "take attendance", "roll call", "mark class"],
    enabled: true,
    requiredPermission: "attendance.read",
  },
  {
    id: "smart-attendance",
    label: "Smart Attendance",
    href: "/smart-attendance",
    icon: ScanLine,
    group: "academics",
    module: "attendance",
    keywords: ["gate", "check in", "check out", "presence", "qr scan", "clock in"],
    enabled: true,
    requiredPermission: "presence.read",
  },
  {
    id: "gate-scanner",
    label: "Gate scanner",
    href: "/gate",
    icon: ScanLine,
    group: "academics",
    module: "attendance",
    keywords: ["scan id card", "gate desk", "operator"],
    enabled: true,
  },
  // Phase 9 / CP7.1 — admission applications (docs/modules/phase-9.md §16.8).
  // admission.read: owner, admin and Admissions officers.
  { label: "Admissions", href: "/admissions", icon: Inbox, group: "students", module: "students", keywords: ["applications", "apply", "new students"], enabled: true, requiredPermission: "admission.read" },
  // ID cards (2026-10-19, docs/modules/id-cards-and-store.md §3): owner and admin.
  { label: "Student ID cards", href: "/id-cards/students", icon: IdCard, group: "students", module: "students", keywords: ["identity card", "badge", "photo", "print cards"], enabled: true, requiredPermission: "id-card.read" },
  { label: "Staff ID cards", href: "/id-cards/staff", icon: IdCard, group: "staff", keywords: ["identity card", "badge", "staff card"], enabled: true, requiredPermission: "id-card.read" },
  // Phase 8 / CP3 (docs/modules/phase-8.md §17 D36). Promoted from "Coming soon".
  // Gated on timetable.read — owner/admin only in CP3; teacher, student and
  // guardian timetable views are CP4's.
  { label: "Timetable", href: "/timetable", icon: CalendarClock, group: "academics", module: "students", keywords: ["periods", "schedule"], enabled: true, requiredPermission: "timetable.read" },
  // Lesson plans (Phase 5 / slice 2, shipped). The admin sidebar previously
  // listed this under "Coming soon" pointing at /lesson-notes — a route that
  // NEVER EXISTED. The feature shipped in the TEACHER shell as
  // /teacher/lesson-plans, under a different name, so the admin sidebar was
  // advertising a page nobody built for a feature that was already live.
  //
  // This deliberately links ACROSS SHELLS, which is a real wart: clicking it
  // swaps the admin chrome for the teacher chrome. It is accepted over the
  // alternatives because (a) building a separate admin lesson-plans view is
  // days of work outside a nav fix, and (b) silently dropping the item would
  // hide a shipped feature owner/admin genuinely hold permissions for.
  // (teacher)/layout.tsx has NO role gate — a bare RequireAuth — so an
  // admin can open it; that is what makes this viable at all.
  { label: "Lesson notes", href: "/teacher/lesson-plans", icon: NotebookText, group: "academics", module: "results", keywords: ["lesson plans", "lesson notes", "scheme of work"], enabled: true, requiredPermission: "lesson-plan.read" },
  // 2026-10-19 (the role audit). Owner and admin hold curriculum.* but no
  // menu reached the curriculum library; cross-shell like Lesson plans,
  // which it feeds.
  { label: "Scheme of work", href: "/teacher/curriculum", icon: Library, group: "academics", module: "results", keywords: ["curriculum", "syllabus", "scheme of work", "upload"], enabled: true, requiredPermission: "curriculum.read" },
  // Homework (docs/modules/the-school-day.md Part B), added 2026-10-14 by the
  // pre-build audit. A read-only lookup by class, so a bursar can answer "what
  // homework does my child have?" at the counter — the reason they hold
  // homework.read, which no screen used. Owner, admin and bursar hold it;
  // teachers do too but set homework from the teacher shell.
  { label: "Homework", href: "/homework", icon: BookOpenCheck, group: "academics", module: "homework", keywords: ["assignments"], enabled: true, requiredPermission: "homework.read" },
  // Phase 8c / CP5b (docs/modules/phase-8.md §22.2). Links across shells into
  // the teacher shell, exactly as Lesson plans above does and for the same
  // reasons. Owner/admin see every subject there.
  { label: "Question bank", href: "/teacher/question-bank", icon: FileQuestion, group: "academics", module: "cbt", keywords: ["questions"], enabled: true, requiredPermission: "question.read" },
  // Added 2026-09-15. Owner/admin score entry for any class and subject. The
  // API has allowed it since Phase 2 / Slice 2 (admins unscoped), but the only
  // gradebook screen was the teacher's, so owners were inviting themselves as
  // teachers to enter marks. Gated on assessment-score.create: owner (wildcard)
  // and admin hold it; bursar does not; teachers hold it but use the teacher
  // shell's own Gradebook and never see this sidebar.
  { label: "Gradebook", href: "/gradebook", icon: ClipboardList, group: "results", module: "results", keywords: ["scores", "marks", "CA"], enabled: true, requiredPermission: "assessment-score.create", requiredRoleKeys: ["owner", "admin"] },
  // Phase 8c / CP5c (§22.3). Promoted from "Coming soon" as "Assessments &
  // Exams": papers set from the bank, printed or exported. Cross-shell, as above.
  { label: "Exam papers", href: "/teacher/exam-papers", icon: ScrollText, group: "results", module: "results", keywords: ["exams", "papers"], enabled: true, requiredPermission: "exam-paper.read" },
  // Online exams (CBT, docs/modules/cbt.md): a FINAL paper sat on the school's
  // lab computers. Cross-shell, as above.
  { label: "CBT exams", href: "/teacher/cbt", icon: MonitorCheck, group: "results", module: "cbt", keywords: ["online exams", "CBT", "computer exams"], enabled: true, requiredPermission: "cbt.read" },
  { label: "Report cards", href: "/report-cards", icon: FileText, group: "results", module: "results", keywords: ["results", "result", "terminal report"], enabled: true, requiredPermission: "report-card.read" },
  // Phase 8c / CP6b (docs/modules/phase-8.md §21). Promoted from "Coming soon"
  // on 2026-10-05: the feature shipped in #365/#366, but this entry kept saying
  // "Coming soon" for a feature schools already had. It lands on the PIN cards
  // page — the school's side of the checker; the checker itself is the public
  // portal page families use. Gated on result-pin.read: owner/admin only.
  { label: "Result checker", href: "/report-cards/pins", icon: FileSearch, group: "results", module: "results", keywords: ["PIN", "scratch card", "check result"], enabled: true, requiredPermission: "result-pin.read" },
  // Phase 9 / CP2.2 (docs/modules/phase-9.md §9 CP2-D2) — incidents involving
  // more than one student. Gated on behaviour.read, which owner and admin hold
  // here and bursar never does (C14). Teachers reach it in their own shell.
  { label: "Behaviour & discipline", href: "/behaviour", icon: ShieldAlert, group: "welfare", module: "students", keywords: ["discipline", "incidents"], enabled: true, requiredPermission: "behaviour.read" },
  // Phase 9 / CP3.1 — health records (docs/modules/phase-9.md §10). Owner, admin
  // and the Health officer, whose whole menu this is.
  { label: "Health records", href: "/health", icon: HeartPulse, group: "welfare", module: "health", keywords: ["medical", "allergies", "vaccinations"], enabled: true, requiredPermission: "health.read" },
  // Phase 9 / CP3.3 — the sickbay log. sickbay.manage: owner, admin and the
  // Health officer. A teacher never holds it.
  { label: "Sickbay", href: "/sickbay", icon: Stethoscope, group: "welfare", module: "health", keywords: ["clinic", "nurse", "sick"], enabled: true, requiredPermission: "sickbay.manage" },
  // Phase 9 / CP5.2 — transport (docs/modules/phase-9.md §13). transport.read:
  // owner, admin and the bursar (who sets route fees there). Teachers never.
  { label: "Transport", href: "/transport", icon: Bus, group: "facilities", module: "transport", keywords: ["bus", "school bus", "routes"], enabled: true, requiredPermission: "transport.read" },
  // Phase 9 / CP6b.1 — hostels (docs/modules/phase-9.md §15). hostel.read:
  // owner, admin and the bursar (who sets hostel fees there).
  { label: "Hostels", href: "/hostels", icon: BedDouble, group: "facilities", module: "hostel", keywords: ["boarding house", "beds", "rooms"], enabled: true, requiredPermission: "hostel.read" },
  // Phase 9 / CP6b.2 — a hostel's boarders and visitor log. hostel.house:
  // admin and the House master, whose whole menu this is. (A teacher who keeps
  // a hostel reaches it from the teacher portal.)
  { label: "Boarding", href: "/boarding", icon: DoorOpen, group: "facilities", module: "hostel", keywords: ["boarders", "exeat", "leave-out", "visitors"], enabled: true, requiredPermission: "hostel.house" },
  // Phase 9 / CP6.1 — the library (docs/modules/phase-9.md §14). library.read:
  // owner, admin and the Librarian, whose whole menu this is.
  { label: "Library", href: "/library", icon: Library, group: "facilities", module: "library", keywords: ["books", "borrow"], enabled: true, requiredPermission: "library.read" },
  // The school store (2026-10-19, docs/modules/id-cards-and-store.md §4).
  // store.read: owner, admin, the Storekeeper and the bursar.
  { label: "Store", href: "/store", icon: Package, group: "facilities", module: "store", keywords: ["inventory", "stock", "uniforms", "stores", "assets", "asset register"], enabled: true, requiredPermission: "store.read" },
  { id: "fees-payments", label: "Fees & payments", href: "/finance/dashboard", icon: Wallet, module: "fees", keywords: ["bursary", "finance", "fees", "bill", "bills", "invoices", "payments", "debtors", "expenses", "payroll", "salary"], enabled: true, requiredAnyPermission: ["finance.dashboard.read", "finance.debtors.read", "invoice.read", "payment.read", "payment.record", "payment.refund"] },
  // Phase 9 / CP8.1 — private messages from parents (docs/modules/phase-9.md
  // §17.8). messages.read: admin and bursar here (teachers, principals and
  // head teachers reach it from the teacher portal); the service shows each
  // only the conversations addressed or passed to them.
  { label: "Messages", href: "/messages", icon: MessagesSquare, group: "communication", module: "parent-communication", keywords: ["inbox", "chat", "parents"], enabled: true, requiredPermission: "messages.read" },
  // Announcements (docs/modules/announcements.md). Gated on
  // announcement.create, not announcement.read: every staff role can READ the
  // school's announcements in their own feed, but this page is the sending
  // desk, and owner/admin are the only roles allowed to send (A1). Gating on
  // read would put it in a teacher's and a bursar's sidebar pointing at a
  // compose form the API refuses.
  { label: "Announcements", href: "/announcements", icon: Megaphone, group: "communication", module: "parent-communication", keywords: ["news", "broadcast", "email parents"], enabled: true, requiredPermission: "announcement.create" },
  // 2026-10-19 (the role audit) — announcements for staff to read. Every
  // staff role holds announcement.read but only senders had a page; a bursar,
  // a health officer or a librarian could read the school's news only in the
  // phone app.
  { label: "School news", href: "/news", icon: Newspaper, group: "communication", module: "parent-communication", keywords: ["announcements", "notices"], enabled: true, requiredPermission: "announcement.read", hiddenWithPermission: "announcement.create" },
  // Phase 8 / CP1 (docs/modules/phase-8.md §15). Promoted from "Coming soon".
  // Gated on calendar-event.read, which owner/admin/teacher/bursar all hold
  // (D4: visible to all users) — so bursar's filtered sidebar shows it too, and
  // the page itself hides management controls from anyone without the write
  // permissions.
  { label: "School website", href: "/settings/website", icon: Globe, group: "communication", module: "parent-communication", keywords: ["website", "public page", "news", "gallery", "photos"], enabled: true, requiredPermission: "website.manage" },
  { label: "Events calendar", href: "/events", icon: CalendarDays, group: "communication", module: "parent-communication", keywords: ["event calendar", "calendar", "holidays", "PTA", "RSVP"], enabled: true, requiredPermission: "calendar-event.read" },
  // Phase 8 / CP2 (docs/modules/phase-8.md §16). Promoted from "Coming soon".
  // v1 is a recording-completeness report, not outcome analytics (§16.1).
  // Gated on reports.completeness.read — owner/admin only, so teacher and
  // bursar sidebars never show it.
  { label: "Reports", href: "/reports", icon: FileBarChart, group: "reports", module: "insights", keywords: ["attendance report", "completeness"], enabled: true, requiredPermission: "reports.completeness.read" },
  // Phase 5 / Slice 8. Gated on insight.read, which admin/owner hold and
  // bursar and teacher do not — these reports rank classes and subjects
  // against each other across the school, which is management information
  // about colleagues' work rather than teaching or finance workflow.
  { label: "Insights", href: "/insights", icon: Sparkles, group: "reports", module: "insights", keywords: ["analytics", "performance"], enabled: true, requiredPermission: "insight.read" },
  // Gated on a WRITE permission (not academic-year.read) on purpose: bursar
  // holds academic-year.read/term.read/class-arm.read too (added 2026-08-02,
  // see PHASE_3_BURSAR_PERMISSIONS) but only as read-only scoping context for
  // finance pages, not access to the academic-structure management screens
  // this nav item links to (years/terms/class-levels/arms/subjects/matrix
  // CRUD). Gating on a create permission keeps bursar's filtered sidebar
  // showing just Finance, matching what they can actually do here.
  { label: "Sessions & classes", href: "/settings/academic", icon: BarChart3, group: "setup", keywords: ["academics", "sessions", "terms", "classes", "subjects", "arms"], enabled: true, requiredPermission: "academic-year.create" },
  { label: "Grading", href: "/settings/grading", icon: SlidersHorizontal, group: "setup", keywords: ["grades", "grading scheme"], enabled: true, requiredPermission: "grading-scheme.read" },
  { label: "Settings", href: "/settings", icon: Settings, group: "setup", keywords: ["profile", "logo", "SMS", "sign in"], enabled: true, requiredPermission: "school.update" },
  { label: "Features your school uses", href: "/settings/modules", icon: Settings, group: "setup", keywords: ["modules", "features", "hide menu", "show menu"], enabled: true, requiredPermission: "school.update" },
  // 2026-10-19 (the role audit). Every member of staff has their own
  // profile (their BVN for payroll), but it was linked only from the Settings
  // page, which a bursar, health officer, librarian or house master cannot
  // open. No permission: it is about the person themselves.
  { label: "My profile", href: "/settings/profile", icon: UserCircle, keywords: ["BVN", "bank", "my account"], enabled: true },
  // "What's new" (2026-12-19, docs/modules/what-changed.md): new features
  // and important fixes in plain words. No permission and no module: every
  // signed-in member of staff may read it, whatever their role or the areas
  // their school uses. It sits outside the (admin) shell (like /help) so
  // teachers reach the same page from the Help menu in their topbar.
  { label: "What's new", href: "/what-changed", icon: History, keywords: ["new", "updates", "changes", "what's new", "release notes"], enabled: true },
];

// Unavailable products do not occupy the daily menu. They belong in product
// updates or the module explorer once there is something the school can use.
export const LATER_PHASE_ITEMS: NavItem[] = [];

export type PrimaryTaskKey = "take-attendance" | "record-payment" | "add-student" | "enter-scores";

export interface PrimaryTask {
  key: PrimaryTaskKey;
  label: string;
  href: string;
  permission: string;
  emphasis: "primary" | "secondary";
  aliases: string[];
}

/**
 * The daily work launchers. Dashboard buttons and searchable task results use
 * this registry so a core action cannot exist in one surface and disappear
 * from another.
 */
export const PRIMARY_TASKS: PrimaryTask[] = [
  {
    key: "take-attendance",
    label: "Take attendance",
    href: "/teacher/attendance",
    // Marking, not reading: leadership (Principal/Head/Vice/Assistant)
    // holds attendance.mark for oversight/exceptions, so they are offered
    // "Take attendance"; a future counsellor/secretary attendance.read
    // holder who cannot mark must not be. The Attendance nav item above
    // stays on attendance.read with the honest label "Attendance".
    permission: "attendance.mark",
    emphasis: "primary",
    aliases: ["attendance", "class register", "register", "roll call", "mark class"],
  },
  {
    key: "record-payment",
    label: "Record payment",
    href: "/finance/payments/record",
    permission: "payment.record",
    emphasis: "secondary",
    aliases: ["fees", "fee payment", "record fee", "cash payment", "POS", "bank transfer"],
  },
  {
    key: "add-student",
    label: "Add student",
    href: "/students/intake",
    permission: "student.create",
    emphasis: "secondary",
    aliases: ["add pupil", "new pupil", "admit student", "enrol pupil"],
  },
  {
    key: "enter-scores",
    label: "Enter scores",
    href: "/gradebook",
    permission: "assessment-score.create",
    emphasis: "secondary",
    aliases: ["results", "marks", "gradebook", "enter results", "report card"],
  },
];

/**
 * Sprint 3 duty entries for the teacher shell (M10). A Teacher+HOD/Exam/
 * Counsellor otherwise saw only their own classes: the whole-school pages
 * their duty exists for (results review/collation, school timetable,
 * welfare cases) live in the admin shell and were unreachable from here.
 * Gated on BOTH the duty role and the permission the page's API enforces,
 * so a bundle change cannot strand a dead entry, and deduped by href for
 * someone holding two duties.
 */
export function teacherDutyNavItems(
  roleKeys: readonly string[],
  permissions: readonly string[],
): NavItem[] {
  const holds = (permission: string) =>
    permissions.includes("*") || permissions.includes(permission);
  const items: NavItem[] = [];
  if (
    (roleKeys.includes("hod_coordinator") || roleKeys.includes("exam_officer")) &&
    holds("reports.completeness.read")
  ) {
    items.push({
      label: roleKeys.includes("exam_officer") && !roleKeys.includes("hod_coordinator")
        ? "Results collation"
        : "Results review",
      href: "/reports",
      icon: FileBarChart,
      group: "results",
      keywords: ["completeness", "results", "collation", "review"],
      enabled: true,
      requiredPermission: "reports.completeness.read",
    });
  }
  if (roleKeys.includes("hod_coordinator") && holds("timetable.read")) {
    items.push({
      label: "School timetable",
      href: "/timetable",
      icon: CalendarClock,
      group: "school",
      keywords: ["periods", "schedule", "timetable"],
      enabled: true,
      requiredPermission: "timetable.read",
    });
  }
  if (roleKeys.includes("guidance_counsellor") && holds("behaviour.read")) {
    items.push({
      label: "Welfare cases",
      href: "/behaviour",
      icon: ShieldAlert,
      group: "school",
      keywords: ["welfare", "counselling", "discipline", "behaviour"],
      enabled: true,
      requiredPermission: "behaviour.read",
    });
  }
  // If counsellor/secretary attendance.read is granted (bundle decision),
  // the admin-shell Attendance item already appears on that permission;
  // a Teacher+Counsellor already has Attendance in the teacher base items.
  return [...new Map(items.map((item) => [item.href, item])).values()];
}
