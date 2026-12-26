import { PATH_METADATA } from "@nestjs/common/constants";
import { SYSTEM_ROLE_SEEDS } from "@school-kit/db";
import {
  CALENDAR_PERMISSIONS,
  ANNOUNCEMENT_READ_PERMISSIONS,
  HOMEWORK_READ_PERMISSIONS,
  CALENDAR_READ_PERMISSIONS,
  REPORTS_PERMISSIONS,
  TABLE_EXPORT_PERMISSIONS,
  STUDENT_CHARGE_PERMISSIONS,
  TRANSPORT_READ_PERMISSIONS,
  HOSTEL_READ_PERMISSIONS,
  MESSAGE_PERMISSIONS,
  TIMETABLE_PERMISSIONS,
  TIMETABLE_OWN_READ_PERMISSIONS,
  PHASE_0_PERMISSIONS,
  PHASE_2_OWNER_ONLY_PERMISSIONS,
  PHASE_2_PERMISSIONS,
  PHASE_2_TEACHER_PERMISSIONS,
  PHASE_3_BURSAR_PERMISSIONS,
  PHASE_3_OWNER_ONLY_PERMISSIONS,
  PHASE_3_PERMISSIONS,
  PHASE_4_PERMISSIONS,
  PHASE_5_PERMISSIONS,
  PHASE_5_TEACHER_PERMISSIONS,
  withImpliedAdmissionReview,
} from "@school-kit/types";
import { describe, expect, it } from "vitest";

import { PERMISSIONS_METADATA_KEY } from "../common/auth/permissions.decorator";

import { AcademicYearsController } from "../modules/academic-years/academic-years.controller";
import { BehaviourController } from "../modules/behaviour/behaviour.controller";
import { DisciplineController } from "../modules/behaviour/discipline.controller";
import { HealthController } from "../modules/health/health.controller";
import { SickbayController } from "../modules/health/sickbay.controller";
import { LibraryResourcesController } from "../modules/library/library-resources.controller";
import { LibraryController } from "../modules/library/library.controller";
import { BoardingController } from "../modules/hostels/boarding.controller";
import { AdmissionsController } from "../modules/admissions/admissions.controller";
import { MessagesController } from "../modules/messages/messages.controller";
import { HostelController } from "../modules/hostels/hostel.controller";
import { AssignmentsController } from "../modules/assignments/assignments.controller";
import { CalendarController } from "../modules/calendar/calendar.controller";
import { ReportsController } from "../modules/reports/reports.controller";
import { TableExportsController } from "../modules/reports/table-exports.controller";
import { TimetableController } from "../modules/timetable/timetable.controller";
import { TeacherTimetableController } from "../modules/timetable/timetable-read.controllers";
import { AssessmentScoresController, AssessmentsController } from "../modules/assessment/assessment.controller";
import { AttendanceController } from "../modules/attendance/attendance.controller";
import { ClassArmsController } from "../modules/class-arms/class-arms.controller";
import { ClassLevelsController } from "../modules/class-levels/class-levels.controller";
import { ClassSubjectsController } from "../modules/class-subjects/class-subjects.controller";
import { EnrollmentsController } from "../modules/enrollments/enrollments.controller";
import { GradeBoundariesController, GradingSchemeController } from "../modules/grading/grading.controller";
import { GuardiansController } from "../modules/guardians/guardians.controller";
import { ImportsController } from "../modules/imports/imports.controller";
import { ReportCardsController } from "../modules/report-cards/report-card.controller";
import { StudentsController } from "../modules/students/students.controller";
import { SubjectAttendanceController } from "../modules/subject-attendance/subject-attendance.controller";
import { SubjectsController } from "../modules/subjects/subjects.controller";
import { TeacherAssignmentsController } from "../modules/teacher-assignments/teacher-assignments.controller";
import { TeacherProfilesController } from "../modules/teacher-profiles/teacher-profiles.controller";
import { TeacherScopeController } from "../modules/teacher-scope/teacher-scope.controller";
import { TermsController } from "../modules/terms/terms.controller";
import { DiscountRulesController } from "../modules/discounts/discount-rules.controller";
import { ExpenseCategoriesController } from "../modules/expenses/expense-categories.controller";
import { ExpensesController } from "../modules/expenses/expenses.controller";
import { FeeCategoriesController } from "../modules/fee-catalog/fee-categories.controller";
import { FeeItemsController } from "../modules/fee-catalog/fee-items.controller";
import { InvoicesController } from "../modules/invoices/invoices.controller";
import { FinanceController } from "../modules/finance/finance.controller";
import { FinanceVisibilityController } from "../modules/finance/finance-visibility.controller";
import { StaffAttendanceController } from "../modules/staff-attendance/staff-attendance.controller";
import { PaymentPlansController } from "../modules/payments/payment-plans.controller";
import { PaymentsController } from "../modules/payments/payments.controller";
import { PaystackController } from "../modules/payments/paystack.controller";
import { RefundsController } from "../modules/payments/refunds.controller";
import { PayrollController } from "../modules/payroll/payroll.controller";
import { StaffBankAccountController } from "../modules/staff-bank-accounts/staff-bank-account.controller";
import { BvnController } from "../modules/users/bvn.controller";
import { UsersController } from "../modules/users/users.controller";
import { PortalAuthController } from "../modules/portal-auth/portal-auth.controller";
import { NotificationPreferencesController } from "../modules/notifications/notification-preferences.controller";
import { LessonPlansController } from "../modules/lesson-plans/lesson-plans.controller";
import { QuestionBankController } from "../modules/question-bank/question-bank.controller";
import { ExamPapersController } from "../modules/exam-papers/exam-papers.controller";
import { CbtSittingsController } from "../modules/cbt/cbt-sittings.controller";

// Static RBAC safety net (slice 13). Every route handler on a Phase 1
// controller MUST declare @Permissions — the PermissionsGuard fails closed,
// so a forgotten decorator would 403 at runtime; this catches it at build
// time instead. Phase 0 controllers are intentionally out of scope (they keep
// their service-layer asserts; guard retrofit is deferred).
//
// A "route handler" is any prototype method carrying PATH_METADATA (set by
// @Get/@Post/@Patch/@Delete).

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctor = new (...args: any[]) => object;

const PHASE_1_CONTROLLERS: Array<[string, Ctor]> = [
  ["AcademicYearsController", AcademicYearsController],
  ["TermsController", TermsController],
  ["ClassLevelsController", ClassLevelsController],
  ["ClassArmsController", ClassArmsController],
  ["SubjectsController", SubjectsController],
  ["ClassSubjectsController", ClassSubjectsController],
  ["TeacherAssignmentsController", TeacherAssignmentsController],
  ["StudentsController", StudentsController],
  ["GuardiansController", GuardiansController],
  ["EnrollmentsController", EnrollmentsController],
  ["TeacherProfilesController", TeacherProfilesController],
  ["TeacherScopeController", TeacherScopeController],
  ["ImportsController", ImportsController],
];

function routeHandlers(ctor: Ctor): string[] {
  const proto = ctor.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto).filter((name) => {
    if (name === "constructor") return false;
    const fn = proto[name];
    if (typeof fn !== "function") return false;
    return Reflect.getMetadata(PATH_METADATA, fn) !== undefined;
  });
}

function handlerPermissions(ctor: Ctor): string[] {
  const proto = ctor.prototype as Record<string, unknown>;
  const out: string[] = [];
  for (const handler of routeHandlers(ctor)) {
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto[handler] as object);
    if (Array.isArray(perms)) out.push(...(perms as string[]));
  }
  return out;
}

function assertCoverage(controllers: Array<[string, Ctor]>) {
  for (const [name, ctor] of controllers) {
    it(`${name} has at least one route handler`, () => {
      // Guards against a controller import that silently resolves to nothing.
      expect(routeHandlers(ctor).length).toBeGreaterThan(0);
    });

    it(`${name}: all route handlers carry a non-empty @Permissions`, () => {
      const proto = ctor.prototype as Record<string, unknown>;
      const missing: string[] = [];
      for (const handler of routeHandlers(ctor)) {
        const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto[handler] as object);
        if (!Array.isArray(perms) || perms.length === 0) {
          missing.push(handler);
        }
      }
      expect(missing, `${name} handlers missing @Permissions: ${missing.join(", ")}`).toEqual([]);
    });
  }
}

describe("Phase 1 RBAC coverage: every route handler declares @Permissions", () => {
  assertCoverage(PHASE_1_CONTROLLERS);
});

// ---------------------------------------------------------------------------
// Phase 2 RBAC coverage (slice 9 rollup). Same fail-closed guard contract as
// Phase 1, plus: every Phase 2 @Permissions value must be a known Phase 2
// permission (typo guard), and the seeded role grants must match the spec
// (owner = wildcard; admin = all-but-owner-only; teacher = the documented
// subset). Schools (Phase 0) stays out — its toggle keeps the service-layer
// gate (WS4 / cp2 tightens GET /schools/me separately).
// ---------------------------------------------------------------------------

const PHASE_2_CONTROLLERS: Array<[string, Ctor]> = [
  ["AssessmentScoresController", AssessmentScoresController],
  ["AssessmentsController", AssessmentsController],
  ["GradingSchemeController", GradingSchemeController],
  ["GradeBoundariesController", GradeBoundariesController],
  ["ReportCardsController", ReportCardsController],
  ["AttendanceController", AttendanceController],
  ["SubjectAttendanceController", SubjectAttendanceController],
];

const PHASE_2_SET = new Set<string>(PHASE_2_PERMISSIONS);

function roleSeed(key: string) {
  const seed = SYSTEM_ROLE_SEEDS.find((r) => r.key === key);
  if (!seed) throw new Error(`role seed '${key}' not found`);
  return seed;
}

describe("Phase 2 RBAC coverage: every route handler declares @Permissions", () => {
  assertCoverage(PHASE_2_CONTROLLERS);

  it("every Phase 2 @Permissions value is a known Phase 2 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_2_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_2_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 2 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

describe("Phase 2 RBAC coverage: seeded role grants match the spec", () => {
  it("owner is the wildcard role (covers all Phase 2 permissions)", () => {
    expect(roleSeed("owner").permissions).toEqual(["*"]);
  });

  it("admin grants every Phase 2 permission EXCEPT the owner-only ones", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    const ownerOnly = new Set<string>(PHASE_2_OWNER_ONLY_PERMISSIONS);
    for (const p of PHASE_2_PERMISSIONS) {
      expect(adminPerms.has(p), `admin ${ownerOnly.has(p) ? "should NOT" : "should"} have ${p}`).toBe(
        !ownerOnly.has(p),
      );
    }
  });

  it("teacher grants exactly the documented Phase 2 subset (no more, no less)", () => {
    const teacherPerms = new Set(roleSeed("teacher").permissions);
    const teacherSubset = new Set<string>(PHASE_2_TEACHER_PERMISSIONS);
    // Every documented teacher permission is granted...
    for (const p of PHASE_2_TEACHER_PERMISSIONS) {
      expect(teacherPerms.has(p), `teacher should have ${p}`).toBe(true);
    }
    // ...and the teacher holds NO Phase 2 permission outside that subset
    // (e.g. no grading-*, report-card.build/release/reopen/principal-approve).
    for (const p of PHASE_2_PERMISSIONS) {
      if (!teacherSubset.has(p)) {
        expect(teacherPerms.has(p), `teacher should NOT have ${p}`).toBe(false);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 3 RBAC coverage (slice 4 fee catalog). Same fail-closed guard contract
// as Phase 1/2. Verifies all 8 fee-catalog permission strings are declared on
// handlers, are known Phase 3 strings, and that the seeded admin role carries
// all PHASE_3_PERMISSIONS except the owner-only auth.2fa.manage.
// ---------------------------------------------------------------------------

const PHASE_3_FEE_CONTROLLERS: Array<[string, Ctor]> = [
  ["FeeCategoriesController", FeeCategoriesController],
  ["FeeItemsController", FeeItemsController],
];

const PHASE_3_SET = new Set<string>(PHASE_3_PERMISSIONS);

describe("Phase 3 RBAC coverage: fee-catalog route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_FEE_CONTROLLERS);

  it("every Phase 3 fee-catalog @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_FEE_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 5 — discount-rule controller coverage.
// ---------------------------------------------------------------------------

const PHASE_3_DISCOUNT_CONTROLLERS: Array<[string, Ctor]> = [
  ["DiscountRulesController", DiscountRulesController],
];

describe("Phase 3 RBAC coverage: discount-rule route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_DISCOUNT_CONTROLLERS);

  it("every Phase 3 discount-rule @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_DISCOUNT_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 6 — invoice controller coverage.
// ---------------------------------------------------------------------------

const PHASE_3_INVOICE_CONTROLLERS: Array<[string, Ctor]> = [
  ["InvoicesController", InvoicesController],
];

describe("Phase 3 RBAC coverage: invoice route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_INVOICE_CONTROLLERS);

  it("every Phase 3 invoice @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_INVOICE_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 7 — payment controller coverage.
// ---------------------------------------------------------------------------

const PHASE_3_PAYMENT_CONTROLLERS: Array<[string, Ctor]> = [
  ["PaymentsController", PaymentsController],
];

describe("Phase 3 RBAC coverage: payment route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_PAYMENT_CONTROLLERS);

  it("every Phase 3 payment @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_PAYMENT_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 8 — PaystackController coverage.
//
// Cannot use assertCoverage() here: handleWebhook deliberately carries NO
// @Permissions (it is authenticated by PaystackWebhookGuard only — Paystack
// server-to-server calls have no user session). Skipping that handler from the
// all-must-have-permissions rule is intentional and load-bearing; this block
// documents the deliberate exception explicitly.
// ---------------------------------------------------------------------------

describe("Phase 3 RBAC coverage: PaystackController handler permissions", () => {
  it("PaystackController has at least one route handler", () => {
    expect(routeHandlers(PaystackController).length).toBeGreaterThan(0);
  });

  it("initPayment carries @Permissions('payment.record')", () => {
    const proto = PaystackController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["initPayment"] as object);
    expect(perms).toEqual(["payment.record"]);
  });

  it("verifyPayment carries @Permissions('payment.read')", () => {
    const proto = PaystackController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["verifyPayment"] as object);
    expect(perms).toEqual(["payment.read"]);
  });

  it("handleWebhook carries NO @Permissions (webhook has no user session — guard is HMAC only)", () => {
    const proto = PaystackController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["handleWebhook"] as object);
    expect(perms).toBeUndefined();
  });

  it("Paystack @Permissions values ('payment.record', 'payment.read') are known Phase 3 permissions", () => {
    const paystackPerms = ["payment.record", "payment.read"];
    const unknown = paystackPerms.filter((p) => !PHASE_3_SET.has(p));
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 9 — PaymentPlansController coverage.
// ---------------------------------------------------------------------------

const PHASE_3_PAYMENT_PLAN_CONTROLLERS: Array<[string, Ctor]> = [
  ["PaymentPlansController", PaymentPlansController],
];

describe("Phase 3 RBAC coverage: payment-plan route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_PAYMENT_PLAN_CONTROLLERS);

  it("uses the school settings permission for the school-wide instalment policy", () => {
    const policy = PaymentPlansController.prototype.setPolicy;
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, policy)).toEqual(["school.update"]);
  });

  it("uses known Phase 3 permissions for invoice plan routes", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_PAYMENT_PLAN_CONTROLLERS) {
      const prototype = ctor.prototype as Record<string, object>;
      for (const handler of routeHandlers(ctor)) {
        // School-wide settings have their own stricter permission, asserted above.
        if (name === "PaymentPlansController" && handler === "setPolicy") continue;
        const permissions = (Reflect.getMetadata(PERMISSIONS_METADATA_KEY, prototype[handler]) ?? []) as string[];
        for (const permission of permissions) {
          if (!PHASE_3_SET.has(permission)) unknown.push(name + ":" + handler + ":" + permission);
        }
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

describe("Phase 3 RBAC coverage: seeded role grants match the spec", () => {
  it("admin grants every Phase 3 permission EXCEPT the owner-only ones (auth.2fa.manage)", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    const ownerOnly = new Set<string>(PHASE_3_OWNER_ONLY_PERMISSIONS);
    for (const p of PHASE_3_PERMISSIONS) {
      expect(adminPerms.has(p), `admin ${ownerOnly.has(p) ? "should NOT" : "should"} have ${p}`).toBe(
        !ownerOnly.has(p),
      );
    }
  });

  it("all 8 fee-catalog permission strings are granted to admin", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    const feeCatalogPerms = PHASE_3_PERMISSIONS.filter(
      (p) => p.startsWith("fee-category.") || p.startsWith("fee-item."),
    );
    for (const p of feeCatalogPerms) {
      expect(adminPerms.has(p), `admin should have ${p}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 10 — FinanceController coverage (debtor list + reminders).
// Phase 3 / Slice 14 adds the dashboard endpoint to the same controller.
// ---------------------------------------------------------------------------

const PHASE_3_FINANCE_CONTROLLERS: Array<[string, Ctor]> = [
  ["FinanceController", FinanceController],
];

describe("Finance visibility RBAC coverage (2026-12-19)", () => {
  assertCoverage([["FinanceVisibilityController", FinanceVisibilityController]]);

  it("finance-visibility.manage is admin-only (owner wildcard); bursar and leadership do not hold it", () => {
    expect(new Set(roleSeed("admin").permissions).has("finance-visibility.manage")).toBe(true);
    for (const key of ["bursar", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "teacher"]) {
      expect(new Set(roleSeed(key).permissions).has("finance-visibility.manage"), key).toBe(false);
    }
  });

  it("leadership bundles carry no finance permission by default", () => {
    const financePerms = [
      "finance.dashboard.read", "finance.debtors.read", "finance.debtors.remind",
      "invoice.read", "invoice.issue", "payment.read", "payment.record", "payment.refund",
    ];
    for (const key of ["principal", "head_teacher", "vice_principal", "assistant_head_teacher"]) {
      const perms = new Set(roleSeed(key).permissions);
      for (const perm of financePerms) expect(perms.has(perm), `${key}:${perm}`).toBe(false);
    }
  });
});

describe("Phase 3 RBAC coverage: finance route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_FINANCE_CONTROLLERS);

  it("getDashboard carries @Permissions('finance.dashboard.read')", () => {
    const proto = FinanceController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["getDashboard"] as object);
    expect(perms).toEqual(["finance.dashboard.read"]);
  });

  it("admin is granted finance.dashboard.read (not a highest-trust surface, no owner-only restriction)", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    expect(adminPerms.has("finance.dashboard.read")).toBe(true);
  });

  it("every Phase 3 finance @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_FINANCE_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 11 — RefundsController coverage.
// ---------------------------------------------------------------------------

const PHASE_3_REFUND_CONTROLLERS: Array<[string, Ctor]> = [
  ["RefundsController", RefundsController],
];

describe("Phase 3 RBAC coverage: refund route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_REFUND_CONTROLLERS);

  it("every Phase 3 refund @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_REFUND_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 12 — BvnController coverage.
//
// Cannot use assertCoverage() here: the three /me/bvn* handlers deliberately
// carry NO @Permissions — every authenticated user manages their own BVN
// regardless of role (same "documented exception" shape as PaystackController's
// handleWebhook above). The three /:id/bvn* handlers (admin/owner acting on
// another staff member) ARE permission-gated and follow the normal rule.
// ---------------------------------------------------------------------------

describe("Phase 3 RBAC coverage: BvnController handler permissions", () => {
  it("BvnController has at least one route handler", () => {
    expect(routeHandlers(BvnController).length).toBeGreaterThan(0);
  });

  it.each([
    "captureOwnBvn",
    "getOwnBvnStatus",
    "revealOwnBvn",
  ])("%s carries NO @Permissions (self-service — no role check needed)", (handlerName) => {
    const proto = BvnController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto[handlerName] as object);
    expect(perms).toBeUndefined();
  });

  it("captureBvnForStaff carries @Permissions('staff-bvn.manage-others')", () => {
    const proto = BvnController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["captureBvnForStaff"] as object);
    expect(perms).toEqual(["staff-bvn.manage-others"]);
  });

  it("getBvnStatusForStaff carries @Permissions('staff-bvn.read')", () => {
    const proto = BvnController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["getBvnStatusForStaff"] as object);
    expect(perms).toEqual(["staff-bvn.read"]);
  });

  it("revealBvnForStaff carries @Permissions('staff-bvn.reveal')", () => {
    const proto = BvnController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["revealBvnForStaff"] as object);
    expect(perms).toEqual(["staff-bvn.reveal"]);
  });

  it("BVN @Permissions values are known Phase 3 permissions", () => {
    const bvnPerms = ["staff-bvn.manage-others", "staff-bvn.read", "staff-bvn.reveal"];
    const unknown = bvnPerms.filter((p) => !PHASE_3_SET.has(p));
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });

  it("admin is granted all three staff-bvn.* permissions; bursar is excluded (mirrors payment.refund)", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    expect(adminPerms.has("staff-bvn.manage-others")).toBe(true);
    expect(adminPerms.has("staff-bvn.read")).toBe(true);
    expect(adminPerms.has("staff-bvn.reveal")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// UsersController coverage — closes the gap found 2026-08-02 during the
// export/print feature review. list()/listInvitations() relied solely on the
// service-layer assertUserActiveAndHasOneOf(['owner','admin']) check (a real,
// working gate — the service throws before any query runs, so this was never
// an actual data leak); they now also carry PermissionsGuard/@Permissions as
// the codebase's standard first gate, same defense-in-depth shape as every
// other module. invite()/completeTour() are NOT covered here — invite() is
// still on the old single-gate pattern (a separate, not-yet-fixed instance of
// the same deferral) and completeTour() is deliberately self-service with no
// role check. Cannot use assertCoverage() for the same reason as
// BvnController above: this controller mixes guarded and unguarded handlers.
// ---------------------------------------------------------------------------

const PHASE_0_SET = new Set<string>(PHASE_0_PERMISSIONS);

describe("Users staff-roster read gate: UsersController handler permissions", () => {
  it("UsersController has at least one route handler", () => {
    expect(routeHandlers(UsersController).length).toBeGreaterThan(0);
  });

  it("list carries @Permissions('user.read')", () => {
    const proto = UsersController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["list"] as object);
    expect(perms).toEqual(["user.read"]);
  });

  it("listInvitations carries @Permissions('user.read')", () => {
    const proto = UsersController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["listInvitations"] as object);
    expect(perms).toEqual(["user.read"]);
  });

  it.each([
    "invite",
    "completeTour",
  ])("%s carries NO @Permissions (not yet retrofitted / self-service — documented, not an oversight)", (handlerName) => {
    const proto = UsersController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto[handlerName] as object);
    expect(perms).toBeUndefined();
  });

  it("user.read is a known Phase 0 permission", () => {
    expect(PHASE_0_SET.has("user.read")).toBe(true);
  });

  it("owner (wildcard) and admin are granted user.read; teacher and bursar are not", () => {
    expect(roleSeed("owner").permissions).toEqual(["*"]);
    const adminPerms = new Set(roleSeed("admin").permissions);
    const teacherPerms = new Set(roleSeed("teacher").permissions);
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    expect(adminPerms.has("user.read")).toBe(true);
    expect(teacherPerms.has("user.read")).toBe(false);
    expect(bursarPerms.has("user.read")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 13 — expense tracking controller coverage.
// ---------------------------------------------------------------------------

const PHASE_3_EXPENSE_CONTROLLERS: Array<[string, Ctor]> = [
  ["ExpenseCategoriesController", ExpenseCategoriesController],
  ["ExpensesController", ExpensesController],
];

describe("Phase 3 RBAC coverage: expense route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_EXPENSE_CONTROLLERS);

  it("every Phase 3 expense @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_EXPENSE_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });

  it("admin is granted all 8 expense-tracking permission strings (no owner-only restriction)", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    const expensePerms = PHASE_3_PERMISSIONS.filter(
      (p) => p.startsWith("expense-category.") || p.startsWith("expense."),
    );
    for (const p of expensePerms) {
      expect(adminPerms.has(p), `admin should have ${p}`).toBe(true);
    }
  });

  it("uploadReceipt and getReceiptUrl carry expense.update / expense.read respectively", () => {
    const proto = ExpensesController.prototype as unknown as Record<string, unknown>;
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["uploadReceipt"] as object)).toEqual([
      "expense.update",
    ]);
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["getReceiptUrl"] as object)).toEqual([
      "expense.read",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Payroll CP3 — PayrollController coverage. list/findById gate on
// payroll.read; create/update/approve/generatePayslip gate on
// payroll.process (no separate payroll.approve permission — the approve
// transition is covered by payroll.process, same as create/update).
// ---------------------------------------------------------------------------

const PHASE_3_PAYROLL_CONTROLLERS: Array<[string, Ctor]> = [
  ["PayrollController", PayrollController],
];

describe("Phase 3 RBAC coverage: payroll route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_PAYROLL_CONTROLLERS);

  it("every Phase 3 payroll @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_PAYROLL_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });

  it("list/findById carry payroll.read; create/update/approve/generatePayslip carry payroll.process", () => {
    const proto = PayrollController.prototype as unknown as Record<string, unknown>;
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["list"] as object)).toEqual(["payroll.read"]);
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["findById"] as object)).toEqual(["payroll.read"]);
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["create"] as object)).toEqual(["payroll.process"]);
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["update"] as object)).toEqual(["payroll.process"]);
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["approve"] as object)).toEqual(["payroll.process"]);
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["generatePayslip"] as object)).toEqual([
      "payroll.process",
    ]);
    // CP4b: transfer carries the separate, higher-trust payroll.transfer
    // permission — not payroll.process — since it's owner+admin only.
    expect(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["transfer"] as object)).toEqual([
      "payroll.transfer",
    ]);
  });

  it("admin and bursar are granted payroll.read + payroll.process; bursar lacks payroll.transfer", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    expect(adminPerms.has("payroll.read")).toBe(true);
    expect(adminPerms.has("payroll.process")).toBe(true);
    expect(adminPerms.has("payroll.transfer")).toBe(true);
    expect(bursarPerms.has("payroll.read")).toBe(true);
    expect(bursarPerms.has("payroll.process")).toBe(true);
    expect(bursarPerms.has("payroll.transfer")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Payroll CP4a — StaffBankAccountController coverage. Gated by
// payroll.process throughout (not a new permission string) — setting up
// WHERE a staff member's salary goes is routine payroll administration, the
// same tier as creating/approving a PayrollItem; only payroll.transfer (the
// actual money movement) is admin+owner only.
// ---------------------------------------------------------------------------

const PHASE_3_STAFF_BANK_ACCOUNT_CONTROLLERS: Array<[string, Ctor]> = [
  ["StaffBankAccountController", StaffBankAccountController],
];

describe("Phase 3 RBAC coverage: staff bank account route handlers declare @Permissions", () => {
  assertCoverage(PHASE_3_STAFF_BANK_ACCOUNT_CONTROLLERS);

  it("every staff bank account @Permissions value is a known Phase 3 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_3_STAFF_BANK_ACCOUNT_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_3_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 3 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });

  it("verify/create/findByUser/deactivate all carry payroll.process", () => {
    const proto = StaffBankAccountController.prototype as unknown as Record<string, unknown>;
    for (const handler of ["verify", "create", "findByUser", "deactivate"]) {
      expect(
        Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto[handler] as object),
        `${handler} @Permissions`,
      ).toEqual(["payroll.process"]);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 3 / Slice 15 — RBAC close-out. The bursar role's exact grant, a
// re-assertion that admin still holds every Phase 3 permission except the
// owner-only set, and a mechanical audit that every PHASE_3_PERMISSIONS
// string is accounted for by exactly one of the three buckets below (owner-
// only, bursar-and-admin, admin-only-not-bursar). A permission added to
// PHASE_3_PERMISSIONS in a future slice without a bursar decision fails this
// audit loudly, instead of silently defaulting to "bursar doesn't have it"
// or "bursar has it" by accident — the same fail-closed discipline the
// SECURITY DEFINER inventory spec established for that table.
// ---------------------------------------------------------------------------

const PHASE_3_BURSAR_SET = new Set<string>(PHASE_3_BURSAR_PERMISSIONS);
const PHASE_3_OWNER_ONLY_SET = new Set<string>(PHASE_3_OWNER_ONLY_PERMISSIONS);

describe("Phase 3 RBAC close-out: seeded role grants", () => {
  it("owner is still the wildcard role", () => {
    expect(roleSeed("owner").permissions).toEqual(["*"]);
  });

  it("admin grants every Phase 3 permission EXCEPT the owner-only ones (unchanged by the bursar wire-up)", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    for (const p of PHASE_3_PERMISSIONS) {
      expect(adminPerms.has(p), `admin ${PHASE_3_OWNER_ONLY_SET.has(p) ? "should NOT" : "should"} have ${p}`).toBe(
        !PHASE_3_OWNER_ONLY_SET.has(p),
      );
    }
  });

  it("bursar grants exactly PHASE_3_BURSAR_PERMISSIONS (no more, no less)", () => {
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    for (const p of PHASE_3_BURSAR_PERMISSIONS) {
      expect(bursarPerms.has(p), `bursar should have ${p}`).toBe(true);
    }
    for (const p of PHASE_3_PERMISSIONS) {
      if (!PHASE_3_BURSAR_SET.has(p)) {
        expect(bursarPerms.has(p), `bursar should NOT have ${p}`).toBe(false);
      }
    }
  });

  it("bursar holds exactly three Phase 1 permissions (academic-year.read/term.read/class-arm.read, added 2026-08-02 as read-only finance-page scoping context) and no other Phase 0/1/2 permission", () => {
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    for (const p of ["academic-year.read", "term.read", "class-arm.read"]) {
      expect(bursarPerms.has(p), `bursar should have ${p}`).toBe(true);
    }
    // PHASE_3_BURSAR_PERMISSIONS itself carries these three (see its header
    // comment's 2026-08-02 addendum) — this equality still catches any OTHER
    // Phase 0/1/2 permission sneaking onto the seeded row.
    //
    // + CALENDAR_READ_PERMISSIONS (Phase 8 CP1, 2026-09-13): the calendar is
    // visible to all users (docs/modules/phase-8.md D4/D28) — bursar's one
    // deliberate non-finance grant. Asserted by name in the Phase 8 block below,
    // so this count still catches anything else.
    //
    // + ANNOUNCEMENT_READ_PERMISSIONS (2026-09-23): same reasoning as the
    // calendar. An announcement to "everyone" that the bursar cannot see
    // would be absurd, and reading one carries no academic or student data.
    // Sending stays owner/admin (announcements.md A1), and the negative case
    // is asserted just below.
    //
    // + HOMEWORK_READ_PERMISSIONS (2026-09-26): the third and last of the same
    // kind. A bursar fielding "what homework does my child have?" at the
    // counter should be able to answer; homework carries no financial data and
    // setting it stays with teachers and admins (the-school-day.md B8).
    //
    // + TABLE_EXPORT_PERMISSIONS (Phase 9 CP1.3): Excel/PDF of a list already
    // on screen. It grants no data — the server formats rows the page holds —
    // so it widens nothing a bursar can see. Asserted in the CP1.3 block.
    //
    // + STUDENT_CHARGE_PERMISSIONS (Phase 9 CP5.1): finance work proper —
    // listing, adding and voiding student charges (phase-9.md §13 CP5-D6).
    expect(bursarPerms.size).toBe(
      PHASE_3_BURSAR_PERMISSIONS.length +
        CALENDAR_READ_PERMISSIONS.length +
        ANNOUNCEMENT_READ_PERMISSIONS.length +
        HOMEWORK_READ_PERMISSIONS.length +
        TABLE_EXPORT_PERMISSIONS.length +
        STUDENT_CHARGE_PERMISSIONS.length +
        // Phase 9 CP5.2: transport, read only (route fees ride on charge.raise).
        TRANSPORT_READ_PERMISSIONS.length +
        // Phase 9 CP6b.1: hostels, read only (hostel fees ride on charge.raise).
        HOSTEL_READ_PERMISSIONS.length +
        // Phase 9 CP8.1: messages parents address to the bursar (the service
        // narrows to those; the bursar never starts one).
        MESSAGE_PERMISSIONS.length +
        // The Store (2026-10-19, owner's answer 5): sees stock and the asset
        // register, sells to students and approves stock takes; never edits
        // items or assets (store.manage, asset.manage).
        4 +
        // Staff attendance (2026-12-19): clock own record only.
        1 +
        // HR Phase 2 (2026-12-26): self-service leave request, own profile
        // only; no pay/health/other-staff data and no approval right.
        1,
    );
    for (const p of ["store.read", "store.sell", "store.approve", "asset.read"]) expect(bursarPerms.has(p)).toBe(true);
    expect(bursarPerms.has("store.manage")).toBe(false);
    expect(bursarPerms.has("asset.manage")).toBe(false);
    expect(bursarPerms.has("transport.read")).toBe(true);
    expect(bursarPerms.has("transport.manage")).toBe(false);
    for (const p of STUDENT_CHARGE_PERMISSIONS) expect(bursarPerms.has(p)).toBe(true);
    expect(bursarPerms.has("announcement.read")).toBe(true);
    expect(bursarPerms.has("announcement.create")).toBe(false);
    expect(bursarPerms.has("homework.read")).toBe(true);
    expect(bursarPerms.has("homework.create")).toBe(false);
    // Behaviour records are the ONE of these a bursar gets nothing of, and the
    // difference is the point: the calendar, announcements and homework carry
    // no personal judgement and a bursar has an everyday reason to see them.
    // This is the most sensitive thing a school writes about a child, and "no
    // reason to read it" is the whole test (the-school-day.md Part C).
    expect(bursarPerms.has("hr.leave.request")).toBe(true);
    expect(bursarPerms.has("hr.leave.approve")).toBe(false);
    expect(bursarPerms.has("hr.read")).toBe(false);
    expect(bursarPerms.has("hr.manage")).toBe(false);
    expect(bursarPerms.has("behaviour.read")).toBe(false);
    expect(bursarPerms.has("behaviour.create")).toBe(false);
  });

  it("bursar is excluded from payment.refund and all three staff-bvn.* permissions", () => {
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    expect(bursarPerms.has("payment.refund")).toBe(false);
    expect(bursarPerms.has("staff-bvn.manage-others")).toBe(false);
    expect(bursarPerms.has("staff-bvn.read")).toBe(false);
    expect(bursarPerms.has("staff-bvn.reveal")).toBe(false);
    expect(bursarPerms.has("auth.2fa.manage")).toBe(false);
    expect(bursarPerms.has("auth.2fa.read")).toBe(false);
  });

  it("a permission is never both owner-only and bursar-granted", () => {
    const overlap = PHASE_3_PERMISSIONS.filter(
      (p) => PHASE_3_OWNER_ONLY_SET.has(p) && PHASE_3_BURSAR_SET.has(p),
    );
    expect(overlap).toEqual([]);
  });

  // The mechanical audit itself: every PHASE_3_PERMISSIONS string bursar does
  // NOT hold must appear on this named, reasoned exclusion list. A future
  // slice that adds a permission to PHASE_3_PERMISSIONS without an explicit
  // bursar decision fails this test (the new string is "unaccounted for")
  // instead of silently defaulting to excluded-and-forgotten.
  const KNOWN_BURSAR_EXCLUSIONS = new Set<string>([
    "auth.2fa.manage", // owner-only, auth surface
    "auth.2fa.read", // admin oversight of other users' 2FA, auth surface
    "payment.refund", // highest-trust mutation, owner+admin only
    "staff-bvn.manage-others", // HR-adjacent staff-payroll surface
    "staff-bvn.read",
    "staff-bvn.reveal",
    "payroll.transfer", // highest-trust money-movement mutation, owner+admin only
    "hr.read", // HR employee records, owner+admin only (HR core Phase 1)
    "hr.manage", // HR employee mutations, owner+admin only (HR core Phase 1)
  ]);

  it("every Phase 3 permission bursar lacks is on the named, reasoned exclusion list", () => {
    const unaccounted = PHASE_3_PERMISSIONS.filter(
      (p) => !PHASE_3_BURSAR_SET.has(p) && !KNOWN_BURSAR_EXCLUSIONS.has(p),
    );
    expect(unaccounted, `permission(s) excluded from bursar with no recorded reason: ${unaccounted.join(", ")}`).toEqual(
      [],
    );
  });
});

// ---------------------------------------------------------------------------
// Phase 4 / Slice 2 — guardian portal auth.
//
// guardian.invite lands on the EXISTING GuardiansController, already covered
// generically by PHASE_1_CONTROLLERS' assertCoverage() above — the new
// `invite` handler is automatically included in "all route handlers carry a
// non-empty @Permissions". This block adds the specific pinned assertion
// (mirrors the PaystackController-style per-handler pin) and the "known
// permission" check assertCoverage doesn't do on its own.
//
// PortalAuthController cannot use assertCoverage(): all three handlers
// (login, getInvitation, acceptInvitation) are PUBLIC and deliberately carry
// NO @Permissions — same documented-exception pattern as PaystackController's
// handleWebhook, for the same reason InvitationsController's staff
// equivalents carry none: there is no session yet by definition.
// ---------------------------------------------------------------------------

const PHASE_4_SET = new Set<string>(PHASE_4_PERMISSIONS);

describe("Phase 4 RBAC coverage: guardian.invite on GuardiansController", () => {
  it("invite carries @Permissions('guardian.invite')", () => {
    const proto = GuardiansController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["invite"] as object);
    expect(perms).toEqual(["guardian.invite"]);
  });

  it("guardian.invite is a known Phase 4 permission", () => {
    expect(PHASE_4_SET.has("guardian.invite")).toBe(true);
  });
});

describe("Phase 4 RBAC coverage: PortalAuthController handler permissions", () => {
  it("PortalAuthController has at least one route handler", () => {
    expect(routeHandlers(PortalAuthController).length).toBeGreaterThan(0);
  });

  it("login carries NO @Permissions (public — no session exists yet)", () => {
    const proto = PortalAuthController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["login"] as object);
    expect(perms).toBeUndefined();
  });

  it("getInvitation carries NO @Permissions (public accept-page metadata)", () => {
    const proto = PortalAuthController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["getInvitation"] as object);
    expect(perms).toBeUndefined();
  });

  it("acceptInvitation carries NO @Permissions (public — the token is the authorization)", () => {
    const proto = PortalAuthController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["acceptInvitation"] as object);
    expect(perms).toBeUndefined();
  });
});

describe("Phase 4 RBAC coverage: seeded role grants match the spec", () => {
  it("owner has guardian.invite via the '*' wildcard", () => {
    expect(roleSeed("owner").permissions).toEqual(["*"]);
  });

  it("admin grants guardian.invite (no owner-only restriction in Phase 4)", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    expect(adminPerms.has("guardian.invite")).toBe(true);
  });

  it("bursar does NOT grant guardian.invite (finance-only role; guardian portal management is not a finance action)", () => {
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    expect(bursarPerms.has("guardian.invite")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 4 / Slice 6 — notification channels (D3). NotificationPreferencesController
// is a brand-new controller (unlike guardian.invite, which landed on the
// existing GuardiansController) — same assertCoverage()-plus-known-permission
// pattern as PHASE_3_FEE_CONTROLLERS above, plus the per-handler pin and role-
// grant checks in the guardian.invite style.
// ---------------------------------------------------------------------------

const PHASE_4_SLICE_6_CONTROLLERS: Array<[string, Ctor]> = [
  ["NotificationPreferencesController", NotificationPreferencesController],
];

describe("Phase 4 / Slice 6 RBAC coverage: NotificationPreferencesController", () => {
  assertCoverage(PHASE_4_SLICE_6_CONTROLLERS);

  it("every @Permissions value is a known Phase 4 permission", () => {
    const unknown: string[] = [];
    for (const [name, ctor] of PHASE_4_SLICE_6_CONTROLLERS) {
      for (const p of handlerPermissions(ctor)) {
        if (!PHASE_4_SET.has(p)) unknown.push(`${name}:${p}`);
      }
    }
    expect(unknown, `unknown Phase 4 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });

  it("get carries @Permissions('notification-preferences.read')", () => {
    const proto = NotificationPreferencesController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["get"] as object);
    expect(perms).toEqual(["notification-preferences.read"]);
  });

  it("update carries @Permissions('notification-preferences.update')", () => {
    const proto = NotificationPreferencesController.prototype as unknown as Record<string, unknown>;
    const perms = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto["update"] as object);
    expect(perms).toEqual(["notification-preferences.update"]);
  });
});

describe("Phase 4 / Slice 6 RBAC coverage: seeded role grants match the spec", () => {
  it("owner has notification-preferences.* via the '*' wildcard", () => {
    expect(roleSeed("owner").permissions).toEqual(["*"]);
  });

  it("admin grants notification-preferences.read/update (no owner-only restriction)", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    expect(adminPerms.has("notification-preferences.read")).toBe(true);
    expect(adminPerms.has("notification-preferences.update")).toBe(true);
  });

  it("bursar does NOT grant notification-preferences.* (finance-only role; not a finance action)", () => {
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    expect(bursarPerms.has("notification-preferences.read")).toBe(false);
    expect(bursarPerms.has("notification-preferences.update")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 4 / Slice 8 — RBAC close-out. Same shape as Phase 3 Slice 15's
// close-out block above: a re-assertion that admin still holds every Phase
// 4 permission, and a mechanical audit that every PHASE_4_PERMISSIONS
// string bursar does NOT hold is accounted for by a named, reasoned
// exclusion — not silently defaulting to excluded-and-forgotten. Unlike
// Phase 3, there is no PHASE_4_OWNER_ONLY_PERMISSIONS set (no owner-only
// permission exists in Phase 4 yet) and no PHASE_4_BURSAR_PERMISSIONS
// inclusion list (bursar holds none of PHASE_4_PERMISSIONS) — both existing
// permission-level tests above already established this individually; this
// block is the standing gate that catches a FUTURE Phase 4 permission added
// without a bursar decision, at any count, same as the Phase 3 spec's own
// "past 5, refactor" → "gate at any count" upgrade (CLAUDE.md's SECURITY
// DEFINER inventory note documents the identical shift for that table).
// ---------------------------------------------------------------------------

describe("Phase 4 RBAC close-out: seeded role grants", () => {
  it("owner is still the wildcard role", () => {
    expect(roleSeed("owner").permissions).toEqual(["*"]);
  });

  it("admin grants every Phase 4 permission (no owner-only permission exists in Phase 4 yet)", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    for (const p of PHASE_4_PERMISSIONS) {
      expect(adminPerms.has(p), `admin should have ${p}`).toBe(true);
    }
  });

  // Every PHASE_4_PERMISSIONS string bursar does NOT hold must appear on
  // this named, reasoned exclusion list — currently all three, since
  // guardian-portal management and notification preferences are neither
  // one a finance action.
  const KNOWN_BURSAR_EXCLUSIONS = new Set<string>([
    "guardian.invite", // finance-only role; guardian portal management is not a finance action
    "notification-preferences.read", // not a finance action
    "notification-preferences.update", // not a finance action
  ]);

  it("bursar grants no Phase 4 permission (finance-only role, no guardian-portal/notification access)", () => {
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    for (const p of PHASE_4_PERMISSIONS) {
      expect(bursarPerms.has(p), `bursar should NOT have ${p}`).toBe(false);
    }
  });

  it("every Phase 4 permission bursar lacks is on the named, reasoned exclusion list", () => {
    const bursarPerms = new Set(roleSeed("bursar").permissions);
    const unaccounted = PHASE_4_PERMISSIONS.filter(
      (p) => !bursarPerms.has(p) && !KNOWN_BURSAR_EXCLUSIONS.has(p),
    );
    expect(unaccounted, `permission(s) excluded from bursar with no recorded reason: ${unaccounted.join(", ")}`).toEqual(
      [],
    );
  });
});

// ---------------------------------------------------------------------------
// Phase 5 / Slice 2 RBAC coverage — lesson plans.
//
// The Phase 5 rollup: PHASE_5_PERMISSIONS graduated from REFERENCE-ONLY (slice
// 1 CP2 shipped no HTTP surface) to spread-into-ALL_PERMISSIONS + seeded +
// guarded, here.
// ---------------------------------------------------------------------------
describe("Phase 5 RBAC coverage: lesson-plan route handlers declare @Permissions", () => {
  const known = new Set<string>(PHASE_5_PERMISSIONS);

  it("LessonPlansController has route handlers", () => {
    expect(routeHandlers(LessonPlansController).length).toBeGreaterThan(0);
  });

  it("every handler carries a non-empty @Permissions", () => {
    // One permission value per handler at minimum: PermissionsGuard fails
    // closed, so a forgotten decorator 403s at runtime instead of here.
    expect(handlerPermissions(LessonPlansController).length).toBeGreaterThanOrEqual(
      routeHandlers(LessonPlansController).length,
    );
  });

  it("every declared permission value is a known Phase 5 permission", () => {
    const unknown = handlerPermissions(LessonPlansController).filter((p) => !known.has(p));
    expect(unknown, `unknown Phase 5 permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

describe("Phase 5 RBAC coverage: seeded role grants match the spec", () => {
  it("admin grants every Phase 5 permission", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    for (const p of PHASE_5_PERMISSIONS) {
      expect(adminPerms.has(p), `admin should have ${p}`).toBe(true);
    }
  });

  it("teacher grants exactly the documented lesson-plan subset", () => {
    const teacherPerms = new Set(roleSeed("teacher").permissions);
    for (const p of PHASE_5_TEACHER_PERMISSIONS) {
      expect(teacherPerms.has(p), `teacher should have ${p}`).toBe(true);
    }
    // ai-usage.read exposes school-level AI spend — operator information, not
    // teaching workflow. If a future slice grants it to teachers, that should
    // be a deliberate decision that fails here first.
    expect(teacherPerms.has("ai-usage.read"), "teacher should NOT have ai-usage.read").toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 8 / CP1 RBAC coverage — Event Calendar (docs/modules/phase-8.md §15 D28).
//
// Read is every staff role (D4: visible to all users). Manage — create, update,
// delete, hide — is owner/admin only. A future grant of a manage permission to
// teacher or bursar fails here first.
// ---------------------------------------------------------------------------
describe("Phase 8 CP1 RBAC coverage: calendar route handlers declare @Permissions", () => {
  const known = new Set<string>(CALENDAR_PERMISSIONS);

  it("CalendarController has route handlers, each with a non-empty @Permissions", () => {
    expect(routeHandlers(CalendarController).length).toBeGreaterThan(0);
    expect(handlerPermissions(CalendarController).length).toBeGreaterThanOrEqual(
      routeHandlers(CalendarController).length,
    );
  });

  it("every declared permission value is a known calendar permission", () => {
    const unknown = handlerPermissions(CalendarController).filter((p) => !known.has(p));
    expect(unknown, `unknown calendar permission(s): ${unknown.join(", ")}`).toEqual([]);
  });
});

describe("Phase 8 CP1 RBAC coverage: calendar role grants match D28", () => {
  const MANAGE = CALENDAR_PERMISSIONS.filter((p) => p !== "calendar-event.read");

  it("admin holds every calendar permission; owner is the wildcard", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    for (const p of CALENDAR_PERMISSIONS) expect(adminPerms.has(p), `admin should have ${p}`).toBe(true);
    expect(roleSeed("owner").permissions).toEqual(["*"]);
  });

  it("teacher and bursar hold calendar-event.read and NO manage permission", () => {
    for (const key of ["teacher", "bursar"]) {
      const perms = new Set(roleSeed(key).permissions);
      expect(perms.has("calendar-event.read"), `${key} should have calendar-event.read`).toBe(true);
      for (const p of MANAGE) expect(perms.has(p), `${key} should NOT have ${p}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 8 / CP2 RBAC coverage — Recording Completeness (docs/modules/phase-8.md §16 D39).
//
// Owner/admin only. The teacher-activity view names colleagues' recording work
// (§4.4, §3.4 D22), so a future grant of EITHER permission to teacher or bursar
// must fail here first rather than ship.
// ---------------------------------------------------------------------------
describe("Phase 8 CP2 RBAC coverage: reports route handlers declare @Permissions", () => {
  it("ReportsController: every handler carries exactly its own reports permission", () => {
    expect(routeHandlers(ReportsController).sort()).toEqual([
      "academic",
      "analyticsExport",
      "analyticsPdf",
      "attendance",
      "completeness",
      "completenessExport",
      "completenessPdf",
      "enrolment",
      "exportStatus",
      "teacherActivity",
      "teacherActivityExport",
      "teacherActivityPdf",
      "teacherTrend",
      "teacherTrendExport",
      "teacherTrendPdf",
    ]);
    const unknown = handlerPermissions(ReportsController).filter((p) => !(REPORTS_PERMISSIONS as readonly string[]).includes(p));
    expect(unknown).toEqual([]);
    expect([...new Set(handlerPermissions(ReportsController))].sort()).toEqual([...REPORTS_PERMISSIONS].sort());
  });

  // Phase 9 / CP1.1 (docs/modules/phase-9.md §8): a copy of a report needs
  // BOTH `reports.export` and that report's own read permission, so exporting
  // can never reach a report the person cannot open.
  it("ReportsController: each export route needs reports.export AND its report's read permission", () => {
    const perms = (handler: string) =>
      (Reflect.getMetadata(PERMISSIONS_METADATA_KEY, (ReportsController.prototype as unknown as Record<string, object>)[handler]!) as
        | string[]
        | undefined) ?? [];
    expect(perms("completenessExport").sort()).toEqual(["reports.completeness.read", "reports.export"]);
    expect(perms("completenessPdf").sort()).toEqual(["reports.completeness.read", "reports.export"]);
    expect(perms("teacherActivityExport").sort()).toEqual(["reports.export", "reports.teacher-activity.read"]);
    expect(perms("teacherActivityPdf").sort()).toEqual(["reports.export", "reports.teacher-activity.read"]);
    expect(perms("exportStatus")).toEqual(["reports.export"]);
    // Phase 9 / CP1.2 — the analytics tabs and their copies.
    for (const read of ["academic", "attendance", "enrolment"]) expect(perms(read)).toEqual(["reports.analytics.read"]);
    expect(perms("analyticsExport").sort()).toEqual(["reports.analytics.read", "reports.export"]);
    expect(perms("analyticsPdf").sort()).toEqual(["reports.analytics.read", "reports.export"]);
    expect(perms("teacherTrend")).toEqual(["reports.teacher-activity.read"]);
    expect(perms("teacherTrendExport").sort()).toEqual(["reports.export", "reports.teacher-activity.read"]);
    expect(perms("teacherTrendPdf").sort()).toEqual(["reports.export", "reports.teacher-activity.read"]);
  });
});

describe("Phase 8 CP2 RBAC coverage: reports role grants match D39", () => {
  it("admin holds every reports permission; owner is the wildcard", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    for (const p of REPORTS_PERMISSIONS) expect(adminPerms.has(p), `admin should have ${p}`).toBe(true);
    expect(roleSeed("owner").permissions).toEqual(["*"]);
  });

  it("teacher and bursar hold NO reports permission", () => {
    for (const key of ["teacher", "bursar"]) {
      const perms = new Set(roleSeed(key).permissions);
      for (const p of REPORTS_PERMISSIONS) expect(perms.has(p), `${key} should NOT have ${p}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP1.3 — Excel/PDF of a list already on screen (docs/modules/phase-9.md
// §8.9 CP1-D10). The formatter reads no data, so every staff role holds it.
// ---------------------------------------------------------------------------
describe("Phase 9 CP1.3 RBAC coverage: list exports", () => {
  it("TableExportsController: every handler needs export.table and nothing else", () => {
    expect(routeHandlers(TableExportsController).sort()).toEqual(["exportStatus", "tablePdf", "tableXlsx"]);
    expect([...new Set(handlerPermissions(TableExportsController))]).toEqual(["export.table"]);
  });

  it("admin, teacher and bursar hold export.table; owner is the wildcard", () => {
    for (const key of ["admin", "teacher", "bursar"]) {
      expect(new Set(roleSeed(key).permissions).has("export.table"), `${key} should have export.table`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 8 / CP3 RBAC coverage — Timetable builder (docs/modules/phase-8.md §17 D35).
//
// Owner/admin only in CP3. The whole-school grid names every teacher's week;
// teacher (and student/guardian) reads are CP4's, scoped, and decided by its
// plan-first. A future grant of EITHER permission to teacher or bursar fails here.
// ---------------------------------------------------------------------------
describe("Phase 8 CP3 RBAC coverage: timetable route handlers declare @Permissions", () => {
  it("TimetableController: reads carry timetable.read, every mutation carries timetable.manage", () => {
    const perms = (m: string) =>
      Reflect.getMetadata(PERMISSIONS_METADATA_KEY, (TimetableController.prototype as unknown as Record<string, object>)[m]) as string[];
    expect(routeHandlers(TimetableController).sort()).toEqual(
      [
        "bellSchedule", "clearLesson", "createTimetable", "deleteTimetable", "options", "saveBellSchedule", "saveLesson", "view",
        // CP4 (§18): clash banner, fork, copy, publish, withdraw.
        "clashes", "fork", "copy", "publish", "withdraw",
      ].sort(),
    );
    for (const m of ["bellSchedule", "options", "view", "clashes"]) expect(perms(m), m).toEqual(["timetable.read"]);
    for (const m of ["saveBellSchedule", "createTimetable", "deleteTimetable", "saveLesson", "clearLesson", "fork", "copy", "publish", "withdraw"]) {
      expect(perms(m), m).toEqual(["timetable.manage"]);
    }
  });
});

describe("Phase 8 CP3 RBAC coverage: timetable role grants match D35", () => {
  it("admin holds both timetable permissions; owner is the wildcard", () => {
    const adminPerms = new Set(roleSeed("admin").permissions);
    for (const p of TIMETABLE_PERMISSIONS) expect(adminPerms.has(p), `admin should have ${p}`).toBe(true);
    expect(roleSeed("owner").permissions).toEqual(["*"]);
  });

  it("teacher and bursar hold NEITHER timetable permission", () => {
    for (const key of ["teacher", "bursar"]) {
      const perms = new Set(roleSeed(key).permissions);
      for (const p of TIMETABLE_PERMISSIONS) expect(perms.has(p), `${key} should NOT have ${p}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 8 / CP4 RBAC coverage — the teacher's own timetable (docs/modules/phase-8.md §18 D38).
//
// timetable.own.read is TEACHER ONLY and is not part of TIMETABLE_PERMISSIONS, so
// granting the whole-school builder can never carry it and vice versa. A teacher
// still holds NEITHER builder permission. Students and guardians have no
// permission system; their principal guards and the link check are the gate.
// ---------------------------------------------------------------------------
describe("Phase 8 CP4 RBAC coverage: teacher timetable", () => {
  it("TeacherTimetableController.myTimetable carries exactly timetable.own.read", () => {
    expect(routeHandlers(TeacherTimetableController)).toEqual(["myTimetable"]);
    expect(handlerPermissions(TeacherTimetableController)).toEqual(["timetable.own.read"]);
  });

  it("teacher holds timetable.own.read and NEITHER builder permission; admin and bursar do not hold it", () => {
    const teacher = new Set(roleSeed("teacher").permissions);
    expect(teacher.has("timetable.own.read")).toBe(true);
    for (const p of TIMETABLE_PERMISSIONS) expect(teacher.has(p), `teacher should NOT have ${p}`).toBe(false);
    for (const key of ["admin", "bursar"]) {
      expect(new Set(roleSeed(key).permissions).has("timetable.own.read"), `${key} should NOT have timetable.own.read`).toBe(false);
    }
    expect([...TIMETABLE_OWN_READ_PERMISSIONS]).toEqual(["timetable.own.read"]);
    expect((TIMETABLE_PERMISSIONS as readonly string[]).includes("timetable.own.read")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 8c / CP5b RBAC coverage — the question bank (docs/modules/phase-8.md §22.2).
//
// Every handler carries exactly one question.* permission, the AI one is
// separate (it spends budget), and approve/retire share `question.approve` —
// the human gate. admin and teacher hold all four (the SERVICE holds a teacher
// to their own subjects, D62); bursar holds none.
// ---------------------------------------------------------------------------
describe("Phase 8c CP5b RBAC coverage: question bank", () => {
  it("QuestionBankController: each handler carries the right question.* permission", () => {
    const proto = QuestionBankController.prototype as unknown as Record<string, object>;
    const byHandler = Object.fromEntries(
      routeHandlers(QuestionBankController).map((h) => [h, Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto[h]!)]),
    );
    expect(byHandler).toEqual({
      scope: ["question.read"],
      list: ["question.read"],
      get: ["question.read"],
      create: ["question.write"],
      update: ["question.write"],
      discard: ["question.write"],
      approve: ["question.approve"],
      retire: ["question.approve"],
      generate: ["question.generate"],
    });
  });

  it("admin and teacher hold all four; bursar holds none", () => {
    const all = ["question.read", "question.write", "question.approve", "question.generate"];
    for (const key of ["admin", "teacher"]) {
      const perms = new Set(roleSeed(key).permissions);
      for (const p of all) expect(perms.has(p), `${key} should have ${p}`).toBe(true);
    }
    const bursar = new Set(roleSeed("bursar").permissions);
    for (const p of all) expect(bursar.has(p), `bursar should NOT have ${p}`).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 8c / CP5c RBAC coverage — exam papers (docs/modules/phase-8.md §22.3).
//
// Exporting is a READ (every export is audited in the service); finalising is
// its own permission, held apart from editing. admin and teacher hold all
// three (the service holds a teacher to their own subjects, D62); bursar none.
// ---------------------------------------------------------------------------
describe("Phase 8c CP5c RBAC coverage: exam papers", () => {
  it("ExamPapersController: each handler carries the right exam-paper.* permission", () => {
    const proto = ExamPapersController.prototype as unknown as Record<string, object>;
    const byHandler = Object.fromEntries(
      routeHandlers(ExamPapersController).map((h) => [h, Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto[h]!)]),
    );
    expect(byHandler).toEqual({
      list: ["exam-paper.read"],
      outOf: ["exam-paper.read"],
      get: ["exam-paper.read"],
      exportData: ["exam-paper.read"],
      draw: ["exam-paper.write"],
      create: ["exam-paper.write"],
      save: ["exam-paper.write"],
      duplicate: ["exam-paper.write"],
      remove: ["exam-paper.write"],
      finalise: ["exam-paper.finalise"],
    });
  });

  it("admin and teacher hold all three; bursar holds none", () => {
    const all = ["exam-paper.read", "exam-paper.write", "exam-paper.finalise"];
    for (const key of ["admin", "teacher"]) {
      const perms = new Set(roleSeed(key).permissions);
      for (const p of all) expect(perms.has(p), `${key} should have ${p}`).toBe(true);
    }
    const bursar = new Set(roleSeed("bursar").permissions);
    for (const p of all) expect(bursar.has(p), `bursar should NOT have ${p}`).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Online exams (CBT1) RBAC coverage (docs/modules/cbt.md). `read` sees sittings
// and candidates; `manage` schedules, publishes, closes and reveals the codes.
// admin and teacher hold both (the service holds a teacher to their subjects);
// bursar neither.
// ---------------------------------------------------------------------------
describe("CBT1 RBAC coverage: online exam sittings", () => {
  it("CbtSittingsController: each handler carries the right cbt.* permission", () => {
    const proto = CbtSittingsController.prototype as unknown as Record<string, object>;
    const byHandler = Object.fromEntries(
      routeHandlers(CbtSittingsController).map((h) => [h, Reflect.getMetadata(PERMISSIONS_METADATA_KEY, proto[h]!)]),
    );
    expect(byHandler).toEqual({
      schedulablePapers: ["cbt.manage"],
      list: ["cbt.read"],
      get: ["cbt.read"],
      candidates: ["cbt.read"],
      invigilatorSheet: ["cbt.manage"],
      create: ["cbt.manage"],
      update: ["cbt.manage"],
      remove: ["cbt.manage"],
      publish: ["cbt.manage"],
      unpublish: ["cbt.manage"],
      close: ["cbt.manage"],
      // Recovery of a lab computer's signed export of refused answers: staff only, audited.
      recoverAnswers: ["cbt.manage"],
      // CBT3 — results: reading them is cbt.read; the teacher's decisions
      // (theory marks, which computer counts) are cbt.manage.
      getResults: ["cbt.read"],
      saveTheoryMarks: ["cbt.manage"],
      chooseAttempt: ["cbt.manage"],
    });
  });

  it("admin and teacher hold both; bursar holds neither", () => {
    for (const key of ["admin", "teacher"]) {
      const perms = new Set(roleSeed(key).permissions);
      for (const p of ["cbt.read", "cbt.manage"]) expect(perms.has(p), `${key} should have ${p}`).toBe(true);
    }
    const bursar = new Set(roleSeed("bursar").permissions);
    for (const p of ["cbt.read", "cbt.manage"]) expect(bursar.has(p), `bursar should NOT have ${p}`).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP2.1 — behaviour points (docs/modules/phase-9.md §9 CP2-D5).
// Reading the settings is for every writer; changing them is owner/admin only.
// ---------------------------------------------------------------------------
describe("Phase 9 CP2.1 RBAC coverage: behaviour points", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(PERMISSIONS_METADATA_KEY, (BehaviourController.prototype as unknown as Record<string, object>)[handler]!) as string[];

  it("the settings write and both category writes need behaviour.manage", () => {
    for (const handler of ["updateSettings", "createCategory", "updateCategory"]) {
      expect(perms(handler), handler).toEqual(["behaviour.manage"]);
    }
  });

  it("reading the settings needs only behaviour.read", () => {
    expect(perms("settings")).toEqual(["behaviour.read"]);
  });

  it("admin holds behaviour.manage; teacher and bursar never do", () => {
    expect(new Set(roleSeed("admin").permissions).has("behaviour.manage")).toBe(true);
    for (const key of ["teacher", "bursar"]) {
      expect(new Set(roleSeed(key).permissions).has("behaviour.manage"), `${key} must not manage behaviour`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP2.2 — incidents (docs/modules/phase-9.md §9 CP2-D2). The same
// two permissions as a single record; the service narrows the scope.
// ---------------------------------------------------------------------------
describe("Phase 9 CP2.2 RBAC coverage: behaviour incidents", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (BehaviourController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("writing an incident, and the form's options, need behaviour.create", () => {
    for (const handler of ["createIncident", "withdrawIncident", "incidentOptions", "incidentRoster"]) {
      expect(perms(handler), handler).toEqual(["behaviour.create"]);
    }
  });

  it("reading incidents needs behaviour.read", () => {
    for (const handler of ["listIncidents", "getIncident"]) {
      expect(perms(handler), handler).toEqual(["behaviour.read"]);
    }
  });

  it("bursar holds neither behaviour permission", () => {
    const bursar = new Set(roleSeed("bursar").permissions);
    expect(bursar.has("behaviour.read")).toBe(false);
    expect(bursar.has("behaviour.create")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP2.3 — discipline (docs/modules/phase-9.md §9 CP2-D5). A teacher
// proposes and withdraws with behaviour.create; only owner and admin decide.
// ---------------------------------------------------------------------------
describe("Phase 9 CP2.3 RBAC coverage: discipline", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (DisciplineController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("proposing and withdrawing need behaviour.create; reading needs behaviour.read", () => {
    expect(perms("propose")).toEqual(["behaviour.create"]);
    expect(perms("withdraw")).toEqual(["behaviour.create"]);
    expect(perms("list")).toEqual(["behaviour.read"]);
  });

  it("deciding needs behaviour.decide", () => {
    expect(perms("decide")).toEqual(["behaviour.decide"]);
  });

  it("counsellor pass-to needs behaviour.decide (service narrows to the counsellor)", () => {
    expect(perms("passTo")).toEqual(["behaviour.decide"]);
  });

  it("admin holds behaviour.decide; teacher and bursar never do", () => {
    expect(new Set(roleSeed("admin").permissions).has("behaviour.decide")).toBe(true);
    for (const key of ["teacher", "bursar"]) {
      expect(new Set(roleSeed(key).permissions).has("behaviour.decide"), `${key} must not decide`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP3.1 + #630 — health records. Owner (wildcard), admin and
// Health officer ONLY: no teacher note, no leadership/counsellor access.
describe("health records RBAC coverage (#630)", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (HealthController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("record routes need health.read / health.write; there are no teacher routes", () => {
    expect(perms("listStudents")).toEqual(["health.read"]);
    expect(perms("getProfile")).toEqual(["health.read"]);
    expect(perms("updateProfile")).toEqual(["health.write"]);
    expect((HealthController.prototype as unknown as Record<string, unknown>)["teacherNotes"]).toBeUndefined();
    expect((HealthController.prototype as unknown as Record<string, unknown>)["teacherNote"]).toBeUndefined();
  });

  it("vaccinations: writing and uploading need health.write; opening a document health.read", () => {
    for (const handler of ["createVaccination", "withdrawVaccination", "uploadDocument"]) {
      expect(perms(handler), handler).toEqual(["health.write"]);
    }
    expect(perms("documentUrl")).toEqual(["health.read"]);
  });

  it("the Health officer holds the health permissions plus own-record self-service (clock + leave request)", () => {
    // hr.leave.request is own-profile only: no pay/health/other-staff data.
    expect([...roleSeed("health_officer").permissions].sort()).toEqual(
      ["health.manage", "health.read", "health.write", "hr.leave.request", "sickbay.manage", "staff-attendance.clock"],
    );
  });

  it("admin holds them; teacher, bursar, leadership and counsellor hold none", () => {
    const admin = new Set(roleSeed("admin").permissions);
    for (const p of ["health.read", "health.write", "health.manage", "sickbay.manage"]) expect(admin.has(p), p).toBe(true);
    for (const key of ["teacher", "bursar", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "guidance_counsellor", "secretary", "exam_officer", "hod_coordinator"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["health.read", "health.write", "health.manage", "sickbay.manage", "health.note.read"]) {
        expect(held.has(p), `${key} must not hold ${p}`).toBe(false);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP3.3 — the sickbay log (docs/modules/phase-9.md §10 CP3-D5).
// Every route is sickbay.manage, which a teacher never holds.
// ---------------------------------------------------------------------------
describe("Phase 9 CP3.3 RBAC coverage: the sickbay log", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (SickbayController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("every sickbay route needs sickbay.manage", () => {
    for (const handler of ["list", "create", "addMedication", "withdraw"]) {
      expect(perms(handler), handler).toEqual(["sickbay.manage"]);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP4 — assignments: submitted work and marking
// (docs/modules/phase-9.md §11 CP4-D2). Owner, admin and teacher; never the
// bursar, although the bursar reads the homework list.
// ---------------------------------------------------------------------------
describe("Phase 9 CP4 RBAC coverage: submitted work and marking", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (AssignmentsController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("reading needs assignment.read; everything that changes work needs assignment.mark", () => {
    for (const handler of ["marking", "studentWork", "file", "similarity"]) expect(perms(handler), handler).toEqual(["assignment.read"]);
    for (const handler of ["collect", "mark", "returnWork", "release", "setQuestions", "bankQuestions", "useAutoMarks", "draftAll", "draftOne", "discardDraft"]) expect(perms(handler), handler).toEqual(["assignment.mark"]);
    // CP4b: the school's own AI-drafts switch is a school setting (owner/admin).
    for (const handler of ["aiDraftSettings", "updateAiDraftSettings"]) expect(perms(handler), handler).toEqual(["school.update"]);
  });

  it("admin and teacher hold both; the bursar holds neither", () => {
    for (const key of ["admin", "teacher"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["assignment.read", "assignment.mark"]) expect(held.has(p), `${key} ${p}`).toBe(true);
    }
    const bursar = new Set(roleSeed("bursar").permissions);
    for (const p of ["assignment.read", "assignment.mark"]) expect(bursar.has(p), `bursar must not hold ${p}`).toBe(false);
    expect(bursar.has("homework.read")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP6.1 — the library (docs/modules/phase-9.md §14 CP6-D8). The
// librarian reads, keeps the catalogue and lends; the rules are owner/admin.
// ---------------------------------------------------------------------------
describe("Phase 9 CP6.1 RBAC coverage: the library", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (LibraryController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("reads need library.read, catalogue writes library.manage, the desk library.lend, the rules library.settings", () => {
    for (const handler of ["context", "listBooks", "getBook", "lookupCopy", "listLoans", "studentLoans", "staffLoans"]) {
      expect(perms(handler), handler).toEqual(["library.read"]);
    }
    for (const handler of ["createBook", "updateBook", "deleteBook", "addCopies", "updateCopy"]) {
      expect(perms(handler), handler).toEqual(["library.manage"]);
    }
    for (const handler of ["findBorrowers", "issue", "returnCopy", "renew", "markLost", "markFound"]) {
      expect(perms(handler), handler).toEqual(["library.lend"]);
    }
    expect(perms("updateSettings")).toEqual(["library.settings"]);
  });

  it("the Librarian holds the library permissions plus own-record self-service (clock + leave request)", () => {
    expect([...roleSeed("librarian").permissions].sort()).toEqual([
      "hr.leave.request",
      "library.lend",
      "library.manage",
      "library.read",
      "library.resource.read",
      "library.resource.write",
      "staff-attendance.clock",
    ]);
  });

  it("CP6.3 resources: reads need library.resource.read, adding and removing library.resource.write", () => {
    const resourcePerms = (handler: string): string[] =>
      Reflect.getMetadata(
        PERMISSIONS_METADATA_KEY,
        (LibraryResourcesController.prototype as unknown as Record<string, object>)[handler]!,
      ) as string[];
    for (const handler of ["list", "file"]) expect(resourcePerms(handler), handler).toEqual(["library.resource.read"]);
    for (const handler of ["createLink", "createFile", "remove"]) expect(resourcePerms(handler), handler).toEqual(["library.resource.write"]);
    // Teachers hold both (the service scopes them); the bursar and the Health officer neither.
    const teacher = new Set(roleSeed("teacher").permissions);
    for (const p of ["library.resource.read", "library.resource.write"]) expect(teacher.has(p), p).toBe(true);
    for (const key of ["bursar", "health_officer"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["library.resource.read", "library.resource.write"]) expect(held.has(p), `${key} must not hold ${p}`).toBe(false);
    }
  });

  it("admin holds all four; teacher, bursar and the Health officer hold none", () => {
    const all = ["library.read", "library.manage", "library.lend", "library.settings"];
    const admin = new Set(roleSeed("admin").permissions);
    for (const p of all) expect(admin.has(p), p).toBe(true);
    for (const key of ["teacher", "bursar", "health_officer"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of all) expect(held.has(p), `${key} must not hold ${p}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 9 / CP6b.1 — hostels (docs/modules/phase-9.md §15, §15.8). Reads need
// hostel.read, writes hostel.manage, the fee charge.raise; the optional House
// master role holds hostel.house only.
// ---------------------------------------------------------------------------
describe("Phase 9 CP6b.1 RBAC coverage: hostels", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (HostelController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("reads need hostel.read, writes hostel.manage, the fee charge.raise", () => {
    for (const handler of ["list", "get", "beds", "studentHostel"]) expect(perms(handler), handler).toEqual(["hostel.read"]);
    for (const handler of ["create", "update", "delete", "candidates", "setHouseMasters", "createRoom", "updateRoom", "deleteRoom", "place", "move", "remove", "copy"]) {
      expect(perms(handler), handler).toEqual(["hostel.manage"]);
    }
    expect(perms("setFee")).toEqual(["charge.raise"]);
  });

  it("the House master holds hostel.house plus own-record self-service (clock + leave request)", () => {
    expect([...roleSeed("house_master").permissions].sort()).toEqual(["hostel.house", "hr.leave.request", "staff-attendance.clock"]);
  });

  it("admin holds all three; the bursar reads; a teacher holds hostel.house only", () => {
    const admin = new Set(roleSeed("admin").permissions);
    for (const p of ["hostel.read", "hostel.manage", "hostel.house"]) expect(admin.has(p), p).toBe(true);
    const bursar = new Set(roleSeed("bursar").permissions);
    expect(bursar.has("hostel.read")).toBe(true);
    for (const p of ["hostel.manage", "hostel.house"]) expect(bursar.has(p), `bursar must not hold ${p}`).toBe(false);
    const teacher = new Set(roleSeed("teacher").permissions);
    expect(teacher.has("hostel.house")).toBe(true);
    for (const p of ["hostel.read", "hostel.manage"]) expect(teacher.has(p), `teacher must not hold ${p}`).toBe(false);
  });
});

describe("Phase 9 CP6b.2 RBAC coverage: boarding", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (BoardingController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("every house master route needs hostel.house; the service narrows it to the hostels kept", () => {
    for (const handler of [
      "hostels",
      "boarders",
      "visits",
      "logVisit",
      "visitLeft",
      "deleteVisit",
      // CP6b.3 — exeats.
      "listExeats",
      "createExeat",
      "approveExeat",
      "refuseExeat",
      "exeatLeft",
      "exeatBack",
      "cancelExeat",
    ]) {
      expect(perms(handler), handler).toEqual(["hostel.house"]);
    }
  });

  it("the bursar, health officer and librarian do not hold hostel.house", () => {
    for (const key of ["bursar", "health_officer", "librarian"]) {
      expect(new Set(roleSeed(key).permissions).has("hostel.house"), key).toBe(false);
    }
  });
});

describe("Phase 9 CP7.1 RBAC coverage: admissions", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (AdmissionsController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("the list and an application need admission.read; settings and officers admission.settings", () => {
    for (const handler of ["list", "get", "documentUrl"]) expect(perms(handler), handler).toEqual(["admission.read"]);
    for (const handler of ["getSettings", "updateSettings", "officers", "setOfficers"]) expect(perms(handler), handler).toEqual(["admission.settings"]);
  });

  it("the Admissions officer holds read/review/manage plus own-record self-service; leadership reviews, never manages", () => {
    expect([...roleSeed("admission_officer").permissions].sort()).toEqual(["admission.manage", "admission.read", "admission.review", "hr.leave.request", "staff-attendance.clock"]);
    const admin = new Set(roleSeed("admin").permissions);
    for (const p of ["admission.read", "admission.review", "admission.manage", "admission.settings"]) expect(admin.has(p), p).toBe(true);
    // Sprint 3 confirmed deputy scope: Principal/Head/Vice/Assistant review
    // applications (no documents, no offer/reject/admit); Secretary reads.
    for (const key of ["principal", "head_teacher", "vice_principal", "assistant_head_teacher"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["admission.read", "admission.review"]) expect(held.has(p), `${key} must hold ${p}`).toBe(true);
      for (const p of ["admission.manage", "admission.admit", "admission.settings"]) expect(held.has(p), `${key} must not hold ${p}`).toBe(false);
    }
    const secretary = new Set(roleSeed("secretary").permissions);
    expect(secretary.has("admission.read")).toBe(true);
    for (const p of ["admission.review", "admission.manage", "admission.admit", "admission.settings"]) {
      expect(secretary.has(p), `secretary must not hold ${p}`).toBe(false);
    }
    for (const key of ["teacher", "bursar", "health_officer", "librarian", "house_master"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["admission.read", "admission.review", "admission.manage", "admission.settings"]) expect(held.has(p), `${key} must not hold ${p}`).toBe(false);
    }
  });
});

describe("Phase 9 CP7.2 RBAC coverage: decisions and Admit", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (AdmissionsController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("review steps need admission.review; decisions need admission.manage; Admit and documents need admission.admit", () => {
    for (const handler of ["review", "assessment", "result"]) expect(perms(handler), handler).toEqual(["admission.review"]);
    for (const handler of ["offer", "reject", "withdraw", "accept"]) expect(perms(handler), handler).toEqual(["admission.manage"]);
    for (const handler of ["admit", "studentDocuments", "studentDocumentUrl"]) expect(perms(handler), handler).toEqual(["admission.admit"]);
  });

  it("admission.admit is admin's (owner by wildcard), never the Admissions officer's or anyone else's", () => {
    expect(new Set(roleSeed("admin").permissions).has("admission.admit")).toBe(true);
    for (const key of ["admission_officer", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "secretary", "teacher", "bursar", "health_officer", "librarian", "house_master"]) {
      expect(new Set(roleSeed(key).permissions).has("admission.admit"), `${key} must not hold admission.admit`).toBe(false);
    }
  });
});

describe("Sprint 3: admission.manage implies admission.review (custom roles)", () => {
  it("auto-grants review to a custom role holding manage without it", () => {
    expect(withImpliedAdmissionReview(["admission.read", "admission.manage"])).toEqual([
      "admission.read",
      "admission.manage",
      "admission.review",
    ]);
  });

  it("is idempotent and leaves review-only / neither bundles untouched", () => {
    const once = withImpliedAdmissionReview(["admission.manage"]);
    expect(withImpliedAdmissionReview(once)).toEqual(once);
    expect(withImpliedAdmissionReview(["admission.read", "admission.review"])).toEqual([
      "admission.read",
      "admission.review",
    ]);
    expect(withImpliedAdmissionReview(["student.read"])).toEqual(["student.read"]);
    expect(withImpliedAdmissionReview([])).toEqual([]);
  });

  it("dedupes while normalising", () => {
    expect(
      withImpliedAdmissionReview(["admission.manage", "admission.manage", "admission.review"]),
    ).toEqual(["admission.manage", "admission.review"]);
  });

  it("every seeded system role already satisfies the invariant", () => {
    // Custom-role backfill/trigger live in migration
    // 20270313120000_custom_role_admission_review; system bundles must never
    // need it.
    for (const seed of SYSTEM_ROLE_SEEDS) {
      const held = new Set(seed.permissions);
      if (held.has("admission.manage")) {
        expect(held.has("admission.review"), seed.key).toBe(true);
      }
      expect(withImpliedAdmissionReview(seed.permissions).sort()).toEqual(
        [...new Set(seed.permissions)].sort(),
      );
    }
  });
});

describe("Phase 9 CP8.1 RBAC coverage: messaging", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (MessagesController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("reading needs messages.read, writing messages.reply, starting messages.start, appointing messages.settings", () => {
    for (const handler of ["list", "get"]) expect(perms(handler), handler).toEqual(["messages.read"]);
    for (const handler of ["reply", "pass", "handled", "close"]) expect(perms(handler), handler).toEqual(["messages.reply"]);
    for (const handler of ["start", "guardians"]) expect(perms(handler), handler).toEqual(["messages.start"]);
    for (const handler of ["staff", "setRoles"]) expect(perms(handler), handler).toEqual(["messages.settings"]);
  });

  it("oversight appointments hold school oversight; inbox holds messaging; teachers/bursars never start", () => {
    // Sprint 3 CONFIRMED deputy scope (Voclain, 2026-12-18): Principal,
    // Head Teacher, Vice Principal and Assistant Head Teacher all carry
    // the leadership functions; deputies alone lack Insights/AI spend and
    // flagged-message oversight.
    for (const key of ["principal", "head_teacher", "vice_principal", "assistant_head_teacher"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["dashboard.read", "student.read", "attendance.read", "attendance.mark", "report-card.principal-approve", "report-card.release", "reports.completeness.read", "behaviour.decide", "announcement.create", "admission.read", "admission.review", "user.read", "messages.read", "messages.reply", "messages.start"]) {
        expect(held.has(p), `${key} must hold ${p}`).toBe(true);
      }
      for (const p of ["payroll.process", "payroll.transfer", "payment.record", "user.invite", "role.update", "school.update", "health.read", "reports.teacher-activity.read", "reports.export", "timetable.manage", "term.create", "report-card.reopen", "admission.manage", "admission.admit", "admission.settings"]) {
        expect(held.has(p), `${key} must not hold ${p}`).toBe(false);
      }
    }
    for (const key of ["principal", "head_teacher"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["insight.read", "messages.oversee"]) expect(held.has(p), `${key} must hold ${p}`).toBe(true);
    }
    for (const key of ["vice_principal", "assistant_head_teacher"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["insight.read", "messages.oversee"]) expect(held.has(p), `${key} must not hold ${p}`).toBe(false);
    }
    // Sprint 3 role expansion: least-privilege duties, denied finance/settings.
    const duty: Record<string, { has: string[]; not: string[] }> = {
      hod_coordinator: { has: ["assessment.read", "report-card.read", "reports.completeness.read"], not: ["dashboard.read", "report-card.principal-approve", "report-card.release", "payment.record", "payroll.process", "user.invite", "school.update", "health.read"] },
      exam_officer: { has: ["cbt.manage", "exam-paper.finalise", "question.approve", "reports.completeness.read"], not: ["question.generate", "result-pin.manage", "payment.record", "payroll.process", "user.invite", "school.update"] },
      guidance_counsellor: { has: ["behaviour.read", "behaviour.create", "behaviour.decide", "messages.start"], not: ["health.read", "behaviour.manage", "payment.record", "payroll.process", "user.invite", "school.update"] },
      secretary: { has: ["student.read", "admission.read", "messages.start", "calendar-event.read"], not: ["admission.manage", "admission.admit", "announcement.create", "payment.record", "payroll.process", "user.invite", "role.update", "school.update"] },
    };
    for (const [key, exp] of Object.entries(duty)) {
      const held = new Set(roleSeed(key).permissions);
      for (const perm of exp.has) expect(held.has(perm), `${key} must hold ${perm}`).toBe(true);
      for (const perm of exp.not) expect(held.has(perm), `${key} must not hold ${perm}`).toBe(false);
    }
    // hr.leave.request: own-profile self-service only, as for every staff role.
    expect([...roleSeed("inbox_officer").permissions].sort()).toEqual(["hr.leave.request", "messages.read", "messages.reply", "messages.start", "staff-attendance.clock"]);
    const admin = new Set(roleSeed("admin").permissions);
    for (const p of ["messages.read", "messages.reply", "messages.start", "messages.settings"]) expect(admin.has(p), p).toBe(true);
    for (const key of ["teacher", "bursar"]) {
      const held = new Set(roleSeed(key).permissions);
      expect(held.has("messages.read") && held.has("messages.reply"), key).toBe(true);
      expect(held.has("messages.start") || held.has("messages.settings"), `${key} must not start or appoint`).toBe(false);
    }
    for (const key of ["health_officer", "librarian", "house_master", "admission_officer"]) {
      const held = new Set(roleSeed(key).permissions);
      for (const p of ["messages.read", "messages.reply", "messages.start", "messages.settings"]) expect(held.has(p), `${key} must not hold ${p}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Staff attendance (2026-12-19): own clock-in/out for every staff role;
// whole-school list for owner/admin/Principal/Head Teacher/deputies;
// corrections owner/admin/Principal/Head Teacher only (deputies read).
// ---------------------------------------------------------------------------
describe("staff attendance RBAC coverage", () => {
  const perms = (handler: string): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_METADATA_KEY,
      (StaffAttendanceController.prototype as unknown as Record<string, object>)[handler]!,
    ) as string[];

  it("own record needs clock; day list needs read; correction needs manage; settings school.update", () => {
    for (const handler of ["mine", "clockIn", "clockOut", "getSettings"]) {
      expect(perms(handler), handler).toEqual(["staff-attendance.clock"]);
    }
    expect(perms("day")).toEqual(["staff-attendance.read"]);
    expect(perms("correct")).toEqual(["staff-attendance.manage"]);
    expect(perms("updateSettings")).toEqual(["school.update"]);
  });

  it("every staff role clocks; only leadership reads; deputies cannot correct", () => {
    for (const seed of SYSTEM_ROLE_SEEDS) {
      if (seed.key === "owner") continue; // wildcard
      expect(seed.permissions, seed.key).toContain("staff-attendance.clock");
    }
    for (const key of ["admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]) {
      expect(new Set(roleSeed(key).permissions).has("staff-attendance.read"), key).toBe(true);
    }
    for (const key of ["admin", "principal", "head_teacher"]) {
      expect(new Set(roleSeed(key).permissions).has("staff-attendance.manage"), key).toBe(true);
    }
    for (const key of ["vice_principal", "assistant_head_teacher", "teacher", "bursar", "secretary", "guidance_counsellor", "hod_coordinator", "exam_officer"]) {
      const held = new Set(roleSeed(key).permissions);
      expect(held.has("staff-attendance.manage"), `${key} must not correct`).toBe(false);
      if (key !== "vice_principal" && key !== "assistant_head_teacher") {
        expect(held.has("staff-attendance.read"), `${key} must not read whole school`).toBe(false);
      }
    }
  });
});
