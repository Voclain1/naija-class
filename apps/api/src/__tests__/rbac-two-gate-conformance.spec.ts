import { PATH_METADATA } from "@nestjs/common/constants";
import { ModulesContainer } from "@nestjs/core";
import { Test, type TestingModule } from "@nestjs/testing";
import { SYSTEM_ROLE_SEEDS } from "@school-kit/db";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AppModule } from "../app.module.js";
import { PERMISSIONS_METADATA_KEY } from "../common/auth/permissions.decorator";

type RoleKey = "owner" | "admin" | "teacher" | "bursar" | "health_officer" | "librarian" | "house_master" | "storekeeper" | "admission_officer" | "principal" | "head_teacher" | "vice_principal" | "assistant_head_teacher" | "hod_coordinator" | "exam_officer" | "guidance_counsellor" | "secretary" | "inbox_officer";
type NamedFunction = { readonly name: string; toString(): string };

type RouteGate = {
  route: string;
  permissions: string[];
  assertedRoles: RoleKey[] | null;
  serviceMethod: string | null;
};

// health_officer: Phase 9 / CP3.1 (docs/modules/phase-9.md §10 CP3-D1).
// librarian: Phase 9 / CP6.1 (§14 CP6-D8). house_master: CP6b.1 (§15.8).
const STAFF_ROLE_KEYS: RoleKey[] = ["owner", "admin", "teacher", "bursar", "health_officer", "librarian", "house_master", "storekeeper", "admission_officer", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer", "guidance_counsellor", "secretary", "inbox_officer"];

// I2 exceptions are design contracts, not a generic allowlist. Every entry is
// grouped by the narrower authorization rule that justifies it. The test below
// is deliberately two-sided: a disagreement not named here fails as
// undocumented, while an entry that no longer occurs fails as stale.
const I2_DESIGN_EXCEPTIONS = [
  {
    name: "superseded report-card PDFs are a leadership recovery view",
    reason:
      "GET /report-cards/:id/versions/:revision/pdf serves a previously issued version of a card after a reopen or correction. Teachers, the HOD/Level Coordinator and the Exam Officer read the current card; reaching earlier issued versions is a records decision for the owner, admins and school-oversight appointments, so the in-service role gate is deliberately narrower than report-card.read (2026-12-10; Sprint 3 roles added 2026-12-18).",
    disagreements: [
      "ReportCardsController.revisionPdfUrl -> ReportCardService.getRevisionPdfUrl: teacher holds report-card.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher]",
      "ReportCardsController.revisionPdfUrl -> ReportCardService.getRevisionPdfUrl: hod_coordinator holds report-card.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher]",
      "ReportCardsController.revisionPdfUrl -> ReportCardService.getRevisionPdfUrl: exam_officer holds report-card.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher]",
    ],
  },
  {
    name: "what parents are shown of the store is the school's call",
    reason:
      "PUT /store/settings decides whether parents see the store's price list. Everyone with store.read may read the setting beside the list it governs, but changing what families see is a decision for the owner and admins, not the storekeeper or the bursar who run the store (2026-10-19).",
    disagreements: [
      "StoreController.updateSettings -> StorePricesService.updateSettings: bursar holds store.read but is rejected by [owner, admin]",
      "StoreController.updateSettings -> StorePricesService.updateSettings: storekeeper holds store.read but is rejected by [owner, admin]",
    ],
  },
  {
    name: "teacher academic context comes from the scoped teacher surface",
    reason:
      "The general academic-structure routes are operator CRUD. Teachers receive only the arms, levels, subjects, and class-subject relationships in their own assignments through GET /teacher-scope/me; allowing these general routes would bypass that Q3a boundary.",
    disagreements: [
      "ClassLevelsController.list -> ClassLevelsService.list: teacher holds class-level.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
      "ClassLevelsController.findById -> ClassLevelsService.findById: teacher holds class-level.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
      "ClassArmsController.listForLevel -> ClassArmsService.listForLevel: teacher holds class-arm.read but is rejected by [owner, admin, bursar, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
      "ClassArmsController.list -> ClassArmsService.list: teacher holds class-arm.read but is rejected by [owner, admin, bursar, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
      "ClassArmsController.findById -> ClassArmsService.findById: teacher holds class-arm.read but is rejected by [owner, admin, bursar, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
      "SubjectsController.list -> SubjectsService.list: teacher holds subject.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
      "SubjectsController.findById -> SubjectsService.findById: teacher holds subject.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
      "ClassSubjectsController.listForLevel -> ClassSubjectsService.listForLevel: teacher holds class-subject.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
      "ClassSubjectsController.findById -> ClassSubjectsService.findById: teacher holds class-subject.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, hod_coordinator, exam_officer, guidance_counsellor, secretary]",
    ],
  },
  {
    name: "teacher roster reads use the assigned-arm PII-minimised endpoint",
    reason:
      "GET /students is the school-wide admin roster, GET /students/:id includes guardian phone and email, and GET /students/:id/slideover-summary is the admin roster panel's gated attendance/finance/health-link sections for any student id, with no assigned-arm check. Teachers instead use GET /teacher-scope/me/arms/:armId/students, which verifies the assigned arm and deliberately omits guardian contacts and other unnecessary PII.",
    disagreements: [
      "StudentsController.list -> StudentsService.list: teacher holds student.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, exam_officer, guidance_counsellor, secretary]",
      "StudentsController.findById -> StudentsService.findById: teacher holds student.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, exam_officer, guidance_counsellor, secretary]",
      "StudentsController.slideoverSummary -> StudentsService.slideoverSummary: teacher holds student.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, exam_officer, guidance_counsellor, secretary]",
    ],
  },
  {
    name: "teacher enrollment reads cannot use unscoped admin routes",
    reason:
      "The general enrollment list permits school-wide filters and the by-id route accepts any enrollment id; neither verifies the caller's assigned arms. A teacher's roster context is delivered through the scoped teacher surface instead.",
    disagreements: [
      "EnrollmentsController.list -> EnrollmentsService.list: teacher holds enrollment.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, exam_officer, guidance_counsellor, secretary]",
      "EnrollmentsController.findById -> EnrollmentsService.findById: teacher holds enrollment.read but is rejected by [owner, admin, principal, head_teacher, vice_principal, assistant_head_teacher, exam_officer, guidance_counsellor, secretary]",
    ],
  },
  {
    name: "teacher assignments use the self-scoped endpoint",
    reason:
      "TeacherAssignmentsController is explicitly the admin 'who teaches what' CRUD surface. Teachers receive only their own assignments through GET /teacher-scope/me, so the general list and arbitrary by-id read correctly remain owner/admin-only.",
    disagreements: [
      "TeacherAssignmentsController.list -> TeacherAssignmentsService.list: teacher holds teacher-assignment.read but is rejected by [owner, admin]",
      "TeacherAssignmentsController.findById -> TeacherAssignmentsService.findById: teacher holds teacher-assignment.read but is rejected by [owner, admin]",
    ],
  },
  {
    name: "principal note and promotion status are Principal/Head-only",
    reason:
      "Teachers hold report-card.comment for the separate form-teacher-comment path, and deputies hold report-card.comment/report-card.principal-approve for approve/release. The arm-wide principal note and promotion status are Principal/Head decisions (owner/admin/Principal/Head Teacher only; deputies gated out — Sprint 3 defaults, Voclain 2026-12-18), so those two service gates are deliberately narrower than the shared permissions.",
    disagreements: [
      "ReportCardsController.principalNote -> ReportCardWorkflowService.editPrincipalNote: teacher holds report-card.comment but is rejected by [owner, admin, principal, head_teacher]",
      "ReportCardsController.principalNote -> ReportCardWorkflowService.editPrincipalNote: vice_principal holds report-card.comment but is rejected by [owner, admin, principal, head_teacher]",
      "ReportCardsController.principalNote -> ReportCardWorkflowService.editPrincipalNote: assistant_head_teacher holds report-card.comment but is rejected by [owner, admin, principal, head_teacher]",
      "ReportCardsController.setPromotionStatus -> ReportCardWorkflowService.setPromotionStatus: vice_principal holds report-card.principal-approve but is rejected by [owner, admin, principal, head_teacher]",
      "ReportCardsController.setPromotionStatus -> ReportCardWorkflowService.setPromotionStatus: assistant_head_teacher holds report-card.principal-approve but is rejected by [owner, admin, principal, head_teacher]",
    ],
  },
  {
    name: "counsellor pass-to is the counsellor's action",
    reason:
      "behaviour.decide is shared by everyone who may decide a discipline case, but passing a case on is the Guidance Counsellor's handover (only to Principal/Head/deputy/the student's class teacher, with a recorded reason — Sprint 3 defaults, Voclain 2026-12-18), so the service gate is deliberately narrower than behaviour.decide.",
    disagreements: [
      "DisciplineController.passTo -> DisciplineService.passTo: owner holds behaviour.decide but is rejected by [guidance_counsellor]",
      "DisciplineController.passTo -> DisciplineService.passTo: admin holds behaviour.decide but is rejected by [guidance_counsellor]",
      "DisciplineController.passTo -> DisciplineService.passTo: principal holds behaviour.decide but is rejected by [guidance_counsellor]",
      "DisciplineController.passTo -> DisciplineService.passTo: head_teacher holds behaviour.decide but is rejected by [guidance_counsellor]",
      "DisciplineController.passTo -> DisciplineService.passTo: vice_principal holds behaviour.decide but is rejected by [guidance_counsellor]",
      "DisciplineController.passTo -> DisciplineService.passTo: assistant_head_teacher holds behaviour.decide but is rejected by [guidance_counsellor]",
    ],
  },
  {
    name: "teacher-self endpoints require a teacher principal",
    reason:
      "These endpoints derive their result from the caller's teacher assignments and are intentionally unavailable to a pure owner/admin, who uses the general CRUD surfaces. The role gate is any-of, so an owner/admin who also holds teacher still passes; this exception preserves that dual-role behavior.",
    disagreements: [
      "TeacherScopeController.getMyScope -> TeacherScopeService.getMyScope: owner holds teacher-assignment.read but is rejected by [teacher]",
      "TeacherScopeController.getMyScope -> TeacherScopeService.getMyScope: admin holds teacher-assignment.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: owner holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: admin holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: principal holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: head_teacher holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: vice_principal holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: assistant_head_teacher holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: exam_officer holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: guidance_counsellor holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: secretary holds student.read but is rejected by [teacher]",
      // Phase 8 / CP4 (docs/modules/phase-8.md §18 D37/D38): "my timetable" is the
      // caller's own lessons and form classes. The owner holds timetable.own.read
      // only through the wildcard and uses the builder instead; admin does not hold it.
      "TeacherTimetableController.myTimetable -> TimetableTeacherReader.getMyTimetable: owner holds timetable.own.read but is rejected by [teacher]",
    ],
  },
  {
    name: "staff detail and activity stay owner and admin",
    reason:
      "Sprint 3 oversight appointments and the Secretary hold user.read for the staff directory list (who teaches what), which StaffService.list admits. The per-person detail and audit-activity views expose employment/access history and stay owner/admin by design (staff.service.ts: 'Detail/activity/writes stay owner/admin'), so those two gates are deliberately narrower than user.read (2026-12-18).",
    disagreements: [
      "StaffController.detail -> StaffService.detail: principal holds user.read but is rejected by [owner, admin]",
      "StaffController.detail -> StaffService.detail: head_teacher holds user.read but is rejected by [owner, admin]",
      "StaffController.detail -> StaffService.detail: vice_principal holds user.read but is rejected by [owner, admin]",
      "StaffController.detail -> StaffService.detail: assistant_head_teacher holds user.read but is rejected by [owner, admin]",
      "StaffController.detail -> StaffService.detail: secretary holds user.read but is rejected by [owner, admin]",
      "StaffController.activity -> StaffService.activity: principal holds user.read but is rejected by [owner, admin]",
      "StaffController.activity -> StaffService.activity: head_teacher holds user.read but is rejected by [owner, admin]",
      "StaffController.activity -> StaffService.activity: vice_principal holds user.read but is rejected by [owner, admin]",
      "StaffController.activity -> StaffService.activity: assistant_head_teacher holds user.read but is rejected by [owner, admin]",
      "StaffController.activity -> StaffService.activity: secretary holds user.read but is rejected by [owner, admin]",
    ],
  },
  {
    name: "owner/admin direct invoice discount has no external approval",
    reason:
      "invoice.adjust lets a bursar propose adjustments for maker-checker approval, but discounting an existing invoice immediately is owner/admin only with password re-auth and explicit confirmation. Reversal only applies the owner/admin gate when the maker reverses their own adjustment; other reversals keep maker-checker.",
    disagreements: [
      "InvoicesController.discountInvoice -> InvoiceAdjustmentService.discount: bursar holds invoice.adjust but is rejected by [owner, admin]",
      "InvoicesController.reverseAdjustment -> InvoiceAdjustmentService.reverse: bursar holds invoice.adjust.approve but is rejected by [owner, admin]",
    ],
  },
  {
    name: "the form-teacher comment is the form teacher's step",
    reason:
      "Oversight appointments hold report-card.comment for the separate principal-note path. Editing the form teacher's comment is the arm's form teacher's attestation (the service also checks ClassArm.classTeacherId), so the gate stays owner/admin/teacher; an oversight appointee who is also the form teacher passes through their teacher role (2026-12-18). Form review itself was widened to the HOD/Level Coordinator, whose duty is reviewing results completeness.",
    disagreements: [
      "ReportCardsController.editComment -> ReportCardWorkflowService.editFormTeacherComment: principal holds report-card.comment but is rejected by [owner, admin, teacher]",
      "ReportCardsController.editComment -> ReportCardWorkflowService.editFormTeacherComment: head_teacher holds report-card.comment but is rejected by [owner, admin, teacher]",
      "ReportCardsController.editComment -> ReportCardWorkflowService.editFormTeacherComment: vice_principal holds report-card.comment but is rejected by [owner, admin, teacher]",
      "ReportCardsController.editComment -> ReportCardWorkflowService.editFormTeacherComment: assistant_head_teacher holds report-card.comment but is rejected by [owner, admin, teacher]",
    ],
  },
  {
    name: "report exports need reports.export, not just the report read",
    reason:
      "Completeness/analytics export routes require BOTH the report's read permission and reports.export, because an Excel/PDF copy takes named-student rows out of the system (Phase 9 CP1-D7, audited per export). reports.export is owner/admin only, so oversight, HOD and Exam Officer readers can open the reports but cannot export them; the in-service gate matches reports.export, not the read permission (2026-12-18).",
    disagreements: [
      "ReportsController.completenessExport -> ReportExportsService.completenessFile: principal holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessExport -> ReportExportsService.completenessFile: head_teacher holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessExport -> ReportExportsService.completenessFile: vice_principal holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessExport -> ReportExportsService.completenessFile: assistant_head_teacher holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessExport -> ReportExportsService.completenessFile: hod_coordinator holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessExport -> ReportExportsService.completenessFile: exam_officer holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessPdf -> ReportExportsService.requestCompletenessPdf: principal holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessPdf -> ReportExportsService.requestCompletenessPdf: head_teacher holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessPdf -> ReportExportsService.requestCompletenessPdf: vice_principal holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessPdf -> ReportExportsService.requestCompletenessPdf: assistant_head_teacher holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessPdf -> ReportExportsService.requestCompletenessPdf: hod_coordinator holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.completenessPdf -> ReportExportsService.requestCompletenessPdf: exam_officer holds reports.completeness.read but is rejected by [owner, admin]",
      "ReportsController.analyticsExport -> ReportExportsService.analyticsFile: principal holds reports.analytics.read but is rejected by [owner, admin]",
      "ReportsController.analyticsExport -> ReportExportsService.analyticsFile: head_teacher holds reports.analytics.read but is rejected by [owner, admin]",
      "ReportsController.analyticsExport -> ReportExportsService.analyticsFile: vice_principal holds reports.analytics.read but is rejected by [owner, admin]",
      "ReportsController.analyticsExport -> ReportExportsService.analyticsFile: assistant_head_teacher holds reports.analytics.read but is rejected by [owner, admin]",
      "ReportsController.analyticsPdf -> ReportExportsService.requestAnalyticsPdf: principal holds reports.analytics.read but is rejected by [owner, admin]",
      "ReportsController.analyticsPdf -> ReportExportsService.requestAnalyticsPdf: head_teacher holds reports.analytics.read but is rejected by [owner, admin]",
      "ReportsController.analyticsPdf -> ReportExportsService.requestAnalyticsPdf: vice_principal holds reports.analytics.read but is rejected by [owner, admin]",
      "ReportsController.analyticsPdf -> ReportExportsService.requestAnalyticsPdf: assistant_head_teacher holds reports.analytics.read but is rejected by [owner, admin]",
    ],
  },
  {
    name: "admission documents are not oversight reading",
    reason:
      "Oversight appointments and the Secretary hold admission.read to see applications and their status. The signed document link (birth certificates and the like) is owner/admin/Admissions-officer only (Sprint 3, Voclain 2026-12-18: no admissions documents for deputies; the same line is drawn for Principal/Head Teacher and Secretary), so the document gate is deliberately narrower than admission.read.",
    disagreements: [
      "AdmissionsController.documentUrl -> AdmissionsService.documentUrl: principal holds admission.read but is rejected by [owner, admin, admission_officer]",
      "AdmissionsController.documentUrl -> AdmissionsService.documentUrl: head_teacher holds admission.read but is rejected by [owner, admin, admission_officer]",
      "AdmissionsController.documentUrl -> AdmissionsService.documentUrl: vice_principal holds admission.read but is rejected by [owner, admin, admission_officer]",
      "AdmissionsController.documentUrl -> AdmissionsService.documentUrl: assistant_head_teacher holds admission.read but is rejected by [owner, admin, admission_officer]",
      "AdmissionsController.documentUrl -> AdmissionsService.documentUrl: secretary holds admission.read but is rejected by [owner, admin, admission_officer]",
    ],
  },
  {
    name: "mass-reach announcements are not deputy announcements",
    reason:
      "Deputies hold announcement.create for in-app announcements (urgent included, withdraw-own only), but emailing families, reading bounced addresses and showing an announcement on the public website stay owner/admin/Principal/Head Teacher (Sprint 3 confirmed deputy scope, Voclain 2026-12-18: no mass email, no website). Those gates are therefore deliberately narrower than announcement.create.",
    disagreements: [
      "AnnouncementsController.emailPreview -> AnnouncementEmailService.preview: vice_principal holds announcement.create but is rejected by [owner, admin, principal, head_teacher]",
      "AnnouncementsController.emailPreview -> AnnouncementEmailService.preview: assistant_head_teacher holds announcement.create but is rejected by [owner, admin, principal, head_teacher]",
      "AnnouncementsController.bounced -> AnnouncementEmailService.bounced: vice_principal holds announcement.create but is rejected by [owner, admin, principal, head_teacher]",
      "AnnouncementsController.bounced -> AnnouncementEmailService.bounced: assistant_head_teacher holds announcement.create but is rejected by [owner, admin, principal, head_teacher]",
      "AnnouncementsController.website -> AnnouncementsService.setShowOnWebsite: vice_principal holds announcement.create but is rejected by [owner, admin, principal, head_teacher]",
      "AnnouncementsController.website -> AnnouncementsService.setShowOnWebsite: assistant_head_teacher holds announcement.create but is rejected by [owner, admin, principal, head_teacher]",
    ],
  },
  {
    name: "payroll checker and statutory config are owner/admin, bursar is maker",
    reason:
      "HR Phase 3 payroll reuses payroll.process (owner/admin/bursar) for preparing runs, but approval, rejection, marking paid and changing PAYE/pension/NHF config are checker decisions for the owner/admin. A bursar maker therefore always needs an owner/admin checker; a solo owner/admin self-approves only with password and explicit confirmation, audited as self-approval (2026-12-26).",
    disagreements: [
      "HrPayrollController.updateConfig -> HrPayrollService.updateConfig: bursar holds payroll.process but is rejected by [owner, admin]",
      "HrPayrollController.approveRun -> HrPayrollService.approveRun: bursar holds payroll.process but is rejected by [owner, admin]",
      "HrPayrollController.rejectRun -> HrPayrollService.rejectRun: bursar holds payroll.process but is rejected by [owner, admin]",
      "HrPayrollController.markPaid -> HrPayrollService.markPaid: bursar holds payroll.process but is rejected by [owner, admin]",
    ],
  },
] as const;

function routeMethods(instance: object): string[] {
  const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto).filter((name) => {
    const fn = proto[name];
    return typeof fn === "function" && Reflect.getMetadata(PATH_METADATA, fn) !== undefined;
  });
}

function permissionsFor(instance: object, method: string): string[] {
  const fn = (Object.getPrototypeOf(instance) as Record<string, unknown>)[method] as object;
  const permissions = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, fn);
  return Array.isArray(permissions) ? permissions.filter((value): value is string => typeof value === "string") : [];
}

const sourceFiles = new Map<string, ts.SourceFile>();

function indexSourceFiles(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      indexSourceFiles(path);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts")) {
      const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const statement of source.statements) {
        if (ts.isClassDeclaration(statement) && statement.name) sourceFiles.set(statement.name.text, source);
      }
    }
  }
}

function stringArray(node: ts.Expression, source: ts.SourceFile): string[] | null {
  let value = node;
  // Follow identifier aliases (const STAFF_ROLES = CBT_STAFF_ROLES) until the
  // array literal, unwrapping as/satisfies/parentheses at each step.
  for (let hops = 0; hops < 10; hops++) {
    while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value)) {
      value = value.expression;
    }
    if (!ts.isIdentifier(value)) break;
    const identifier = value.text;
    let resolved: ts.Expression | null = null;
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === identifier && declaration.initializer) {
          resolved = declaration.initializer;
        }
      }
    }
    if (!resolved) return null;
    value = resolved;
  }
  while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value)) {
    value = value.expression;
  }
  if (!ts.isArrayLiteralExpression(value)) return null;
  const values = value.elements.map((element) => (ts.isStringLiteral(element) ? element.text : null));
  return values.every((item): item is string => item !== null) ? values : null;
}

// The role gate a service method asserts, following the calls it makes into
// its own class's methods, into functions declared in its file, and into the
// services injected through its constructor (`this.sittings.resolveScope`).
// Many services gate in a private helper or a sibling service rather than at
// the top of the public method; without following those calls, such routes
// looked ungated and their role lists were never cross-checked. That is how a
// role list could lock a role out of a permission it holds without this spec
// noticing, the shape of the three bursar bugs (deferred-archive.md,
// "RECURRING PATTERN").
type ClassInfo = {
  source: ts.SourceFile;
  methods: Map<string, ts.Block>;
  functions: Map<string, ts.Block>;
  injected: Map<string, string>;
};

const classInfoCache = new Map<string, ClassInfo | null>();

function classInfo(className: string): ClassInfo | null {
  if (classInfoCache.has(className)) return classInfoCache.get(className)!;
  const source = sourceFiles.get(className);
  let info: ClassInfo | null = null;
  if (source) {
    info = { source, methods: new Map(), functions: new Map(), injected: new Map() };
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
        info.functions.set(statement.name.text, statement.body);
      }
      if (ts.isClassDeclaration(statement) && statement.name?.text === className) {
        for (const member of statement.members) {
          if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body) {
            info.methods.set(member.name.text, member.body);
          }
          if (ts.isConstructorDeclaration(member)) {
            for (const param of member.parameters) {
              if (ts.isIdentifier(param.name) && param.type && ts.isTypeReferenceNode(param.type)) {
                info.injected.set(param.name.text, param.type.typeName.getText(source));
              }
            }
          }
        }
      }
    }
  }
  classInfoCache.set(className, info);
  return info;
}

function assertedRoles(ctor: NamedFunction, methodName: string): RoleKey[] | null {
  if (!sourceFiles.has(ctor.name)) throw new Error(`Could not locate source for ${ctor.name}`);
  const result: { found: boolean; roles: string[] | null } = { found: false, roles: null };
  const seen = new Set<ts.Block>();

  const inspectBody = (info: ClassInfo, body: ts.Block) => {
    if (seen.has(body) || result.found) return;
    seen.add(body);
    const inspect = (child: ts.Node) => {
      if (result.found) return;
      if (ts.isCallExpression(child)) {
        const callee = child.expression;
        if (ts.isIdentifier(callee) && callee.text === "assertUserActiveAndHasOneOf" && child.arguments[1]) {
          result.found = true;
          result.roles = stringArray(child.arguments[1], info.source);
          return;
        }
        if (ts.isIdentifier(callee) && info.functions.has(callee.text)) {
          inspectBody(info, info.functions.get(callee.text)!);
        }
        if (ts.isPropertyAccessExpression(callee)) {
          const target = callee.expression;
          // this.helper(...)
          if (target.kind === ts.SyntaxKind.ThisKeyword && info.methods.has(callee.name.text)) {
            inspectBody(info, info.methods.get(callee.name.text)!);
          }
          // this.injectedService.method(...)
          if (
            ts.isPropertyAccessExpression(target) &&
            target.expression.kind === ts.SyntaxKind.ThisKeyword &&
            info.injected.has(target.name.text)
          ) {
            const other = classInfo(info.injected.get(target.name.text)!);
            const body = other?.methods.get(callee.name.text);
            if (other && body) inspectBody(other, body);
          }
        }
      }
      ts.forEachChild(child, inspect);
    };
    inspect(body);
  };

  const info = classInfo(ctor.name)!;
  const start = info.methods.get(methodName);
  if (start) inspectBody(info, start);
  if (result.found && !result.roles) {
    throw new Error(`${ctor.name}.${methodName} has a role gate whose allowed roles could not be resolved`);
  }
  const roles = result.roles;
  if (!roles) return null;
  const invalid = roles.filter((role) => !STAFF_ROLE_KEYS.includes(role as RoleKey));
  if (invalid.length > 0) throw new Error(`${ctor.name}.${methodName} asserts unknown role(s): ${invalid.join(", ")}`);
  return roles as RoleKey[];
}

function serviceCalls(controller: object, methodName: string): Array<{ ctor: NamedFunction; method: string }> {
  const fn = (Object.getPrototypeOf(controller) as Record<string, unknown>)[methodName] as NamedFunction;
  const text = fn.toString();
  const calls: Array<{ ctor: NamedFunction; method: string }> = [];
  for (const match of text.matchAll(/this\.(\w+)\.(\w+)\s*\(/g)) {
    const dependency = (controller as Record<string, unknown>)[match[1]];
    if (dependency && typeof dependency === "object") {
      calls.push({ ctor: dependency.constructor as NamedFunction, method: match[2] });
    }
  }
  return calls;
}

function roleHoldsPermission(role: RoleKey, permission: string): boolean {
  const seed = SYSTEM_ROLE_SEEDS.find((candidate) => candidate.key === role);
  if (!seed) throw new Error(`Missing system role seed: ${role}`);
  return seed.permissions.includes("*") || seed.permissions.includes(permission);
}

describe("staff RBAC two-gate conformance", () => {
  let moduleRef: TestingModule;
  const routes: RouteGate[] = [];

  beforeAll(async () => {
    indexSourceFiles(join(process.cwd(), "src"));
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const modules = moduleRef.get(ModulesContainer);

    for (const module of modules.values()) {
      for (const wrapper of module.controllers.values()) {
        const controller = wrapper.instance as object | null;
        if (!controller) continue;
        const controllerName = controller.constructor.name;
        for (const method of routeMethods(controller)) {
          const permissions = permissionsFor(controller, method);
          if (permissions.length === 0) continue;
          const calls = serviceCalls(controller, method);
          const gated = calls
            .map((call) => ({ ...call, roles: assertedRoles(call.ctor, call.method) }))
            .filter((call) => call.roles !== null);
          routes.push({
            route: `${controllerName}.${method}`,
            permissions,
            assertedRoles: gated[0]?.roles ?? null,
            serviceMethod: gated[0] ? `${gated[0].ctor.name}.${gated[0].method}` : null,
          });
        }
      }
    }
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it("I1: every enforced permission is held by at least one seeded staff role", () => {
    const orphaned = routes.flatMap((route) =>
      route.permissions
        .filter((permission) => !STAFF_ROLE_KEYS.some((role) => roleHoldsPermission(role, permission)))
        .map((permission) => `${route.route}: ${permission}`),
    );
    expect(orphaned, `orphaned permission enforcement:\n${orphaned.join("\n")}`).toEqual([]);
  });

  it("I2: every seeded-grant/service-role disagreement has one current, reasoned design exception", () => {
    const disagreements = routes.flatMap((route) => {
      if (!route.assertedRoles) return [];
      return route.permissions.flatMap((permission) =>
        STAFF_ROLE_KEYS
          .filter((role) => roleHoldsPermission(role, permission) && !route.assertedRoles!.includes(role))
          .map(
            (role) =>
              `${route.route} -> ${route.serviceMethod}: ${role} holds ${permission} but is rejected by [${route.assertedRoles!.join(", ")}]`,
          ),
      );
    });

    const documented = I2_DESIGN_EXCEPTIONS.flatMap((group) =>
      group.disagreements.map((disagreement) => ({ disagreement, group: group.name, reason: group.reason })),
    );
    const documentedSet = new Set(documented.map((entry) => entry.disagreement));
    const actualSet = new Set(disagreements);
    const duplicateExceptions = documented
      .filter((entry, index) => documented.findIndex((candidate) => candidate.disagreement === entry.disagreement) !== index)
      .map((entry) => `${entry.group}: ${entry.disagreement}`);
    const undocumented = disagreements.filter((disagreement) => !documentedSet.has(disagreement));
    const stale = documented
      .filter((entry) => !actualSet.has(entry.disagreement))
      .map((entry) => `${entry.group}: ${entry.disagreement}`);

    expect(duplicateExceptions, `I2 exceptions documented more than once:\n${duplicateExceptions.join("\n")}`).toEqual([]);
    expect(undocumented, `undocumented permission/role disagreements:\n${undocumented.join("\n")}`).toEqual([]);
    expect(stale, `stale I2 design exceptions:\n${stale.join("\n")}`).toEqual([]);
  });
});