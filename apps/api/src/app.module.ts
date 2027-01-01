import { Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { SupportScopeInterceptor } from "./common/auth/support-scope.interceptor";
import { ConfigModule } from "@nestjs/config";
import { ThrottlerModule } from "@nestjs/throttler";

import { EmailModule } from "./common/email/email.module.js";
import { EmbeddingsModule } from "./common/embeddings/embeddings.module.js";
import { PaystackModule } from "./common/paystack/paystack.module.js";
import { scheduledJobsModules } from "./common/schedule/scheduled-jobs.js";
import { TermiiModule } from "./common/termii/termii.module.js";
import { RedisAuthModule } from "./common/auth/redis-auth.module";
import { RedisThrottlerStorage } from "./common/auth/redis-throttler-storage";
import { ClientIpThrottlerGuard, schoolKitThrottlers } from "./common/auth/client-ip-throttler.guard";
import { HealthController } from "./health/health.controller";
import { HttpExceptionFilter } from "./common/http-exception.filter";
import { QueueModule } from "./common/queue";
import { StorageModule } from "./common/storage";
import { AcademicCalendarModule } from "./modules/academic-calendar/academic-calendar.module";
import { AcademicYearsModule } from "./modules/academic-years/academic-years.module";
import { AcademicChangesModule } from "./modules/academic-changes/academic-changes.module";
import { AssessmentModule } from "./modules/assessment/assessment.module";
import { AttendanceModule } from "./modules/attendance/attendance.module";
import { AuthModule } from "./modules/auth/auth.module";
import { ClassArmsModule } from "./modules/class-arms/class-arms.module";
import { ClassLevelsModule } from "./modules/class-levels/class-levels.module";
import { ClassSubjectsModule } from "./modules/class-subjects/class-subjects.module";
import { DashboardModule } from "./modules/dashboard/dashboard.module";
import { DebugModule } from "./modules/debug/debug.module";
import { DiscountsModule } from "./modules/discounts/discounts.module";
import { FeeCatalogModule } from "./modules/fee-catalog/fee-catalog.module";
import { FinanceModule } from "./modules/finance/finance.module";
import { InvoicesModule } from "./modules/invoices/invoices.module";
import { PaymentsModule } from "./modules/payments/payments.module";
import { EnrollmentsModule } from "./modules/enrollments/enrollments.module";
import { PromotionsModule } from "./modules/promotions/promotions.module";
import { ExpensesModule } from "./modules/expenses/expenses.module";
import { GradingModule } from "./modules/grading/grading.module";
import { GuardiansModule } from "./modules/guardians/guardians.module";
import { CurriculumModule } from "./modules/curriculum/curriculum.module";
import { CalendarModule } from "./modules/calendar/calendar.module";
import { EventRsvpModule } from "./modules/calendar/event-rsvp.module";
import { ReportsModule } from "./modules/reports/reports.module";
import { TimetableModule } from "./modules/timetable/timetable.module";
import { ImportsModule } from "./modules/imports/imports.module";
import { StudentScanModule } from "./modules/student-scan/student-scan.module";
import { InvitationsModule } from "./modules/invitations/invitations.module";
import { AnnouncementsModule } from "./modules/announcements/announcements.module";
import { BehaviourModule } from "./modules/behaviour/behaviour.module";
import { HealthModule } from "./modules/health/health.module";
import { StaffAttendanceModule } from "./modules/staff-attendance/staff-attendance.module";
import { PhotosModule } from "./modules/photos/photos.module";
import { IdCardsModule } from "./modules/id-cards/id-cards.module";
import { SmartAttendanceModule } from "./modules/smart-attendance/smart-attendance.module";
import { StoreModule } from "./modules/store/store.module";
import { SchoolWebsiteModule } from "./modules/school-website/school-website.module";
import { AccountDeletionModule } from "./modules/account-deletion/account-deletion.module";
import { DataProtectionModule } from "./modules/data-protection/data-protection.module";
import { OnboardingCallModule } from "./modules/onboarding-call/onboarding-call.module";
import { ActivationModule } from "./modules/activation/activation.module.js";
import { PlansModule } from "./modules/plans/plans.module.js";
import { SubjectHidesModule } from "./modules/subject-hides/subject-hides.module.js";
import { TransportModule } from "./modules/transport/transport.module";
import { LibraryModule } from "./modules/library/library.module";
import { HostelModule } from "./modules/hostels/hostel.module";
import { HrModule } from "./modules/hr/hr.module";
import { AdmissionsModule } from "./modules/admissions/admissions.module";
import { MessagesModule } from "./modules/messages/messages.module";
import { AssignmentsModule } from "./modules/assignments/assignments.module";
import { HomeworkModule } from "./modules/homework/homework.module";
import { SchoolContactModule } from "./modules/school-contact/school-contact.module";
import { NotificationsModule } from "./modules/notifications/notifications.module";
import { LessonPlansModule } from "./modules/lesson-plans/lesson-plans.module";
import { InsightsModule } from "./modules/insights/insights.module";
import { AiUsageModule } from "./modules/ai-usage/ai-usage.module";
import { ParentSummariesModule } from "./modules/parent-summaries/parent-summaries.module";
import { ReportCommentsModule } from "./modules/report-comments/report-comments.module";
import { AiQueueModule } from "./common/ai/ai-queue.module";
import { PayrollModule } from "./modules/payroll/payroll.module";
import { PlatformAdminModule } from "./modules/platform-admin/platform-admin.module";
import { PortalAuthModule } from "./modules/portal-auth/portal-auth.module";
import { PortalFinanceModule } from "./modules/portal-finance/portal-finance.module";
import { PortalPaymentsModule } from "./modules/portal-payments/portal-payments.module";
import { BankTransfersModule } from "./modules/bank-transfers/bank-transfers.module";
import { PortalStudentsModule } from "./modules/portal-students/portal-students.module";
import { ParentCompletionModule } from "./modules/parent-completion/parent-completion.module";
import { StaffJoinModule } from "./modules/staff-join/staff-join.module";
import { ParentJoinModule } from "./modules/parent-join/parent-join.module";
import { StudentPortalModule } from "./modules/student-portal/student-portal.module";
import { DevicesModule } from "./modules/devices/devices.module";
import { ReportCardsModule } from "./modules/report-cards/report-cards.module";
import { ResultCheckerModule } from "./modules/result-checker/result-checker.module";
import { QuestionBankModule } from "./modules/question-bank/question-bank.module";
import { ExamPapersModule } from "./modules/exam-papers/exam-papers.module";
import { CbtModule } from "./modules/cbt/cbt.module";
import { CbtDeliveryModule } from "./modules/cbt-delivery/cbt-delivery.module";
import { SchoolsModule } from "./modules/schools/schools.module";
import { SetupStateModule } from "./modules/setup-state/setup-state.module";
import { StaffBankAccountModule } from "./modules/staff-bank-accounts/staff-bank-account.module";
import { SystemModule } from "./modules/system/system.module";
import { StudentsModule } from "./modules/students/students.module";
import { StudentIntakeModule } from "./modules/student-intake/student-intake.module";
import { WorkflowModule } from "./common/workflow/workflow.module";
import { AssistantWorkspaceModule } from "./modules/assistant-workspace/assistant-workspace.module";
import { AssistantVoiceModule } from "./modules/assistant-voice/assistant-voice.module";
import { AiTermsModule } from "./modules/ai-terms/ai-terms.module";
import { ReminderCampaignsModule } from "./modules/reminder-campaigns/reminder-campaigns.module";
import { StudentCorrectionsModule } from "./modules/student-corrections/student-corrections.module";
import { SubjectAttendanceModule } from "./modules/subject-attendance/subject-attendance.module";
import { SubjectsModule } from "./modules/subjects/subjects.module";
import { TeacherAssignmentsModule } from "./modules/teacher-assignments/teacher-assignments.module";
import { StaffModule } from "./modules/staff/staff.module";
import { TeacherProfilesModule } from "./modules/teacher-profiles/teacher-profiles.module";
import { TeacherScopeModule } from "./modules/teacher-scope/teacher-scope.module";
import { TermsModule } from "./modules/terms/terms.module";
import { UsersModule } from "./modules/users/users.module";

// DebugModule exposes /api/v1/debug/sentry-test for verifying Sentry wiring.
// Gated at import time so production builds do not include the route. This
// is the canonical "dev-only" pattern: not a runtime guard inside the
// controller, but absence at module composition.
const isProd = process.env.NODE_ENV === "production";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ["../../.env"],
    }),
    // RedisAuthModule must come before ThrottlerModule — ThrottlerModule's
    // useClass factory resolves RedisThrottlerStorage from the DI context,
    // which RedisAuthModule exports. Global modules register before feature
    // modules that consume them.
    RedisAuthModule,
    // Two throttlers (client-ip-throttler.guard.ts): `default` 200/min keyed
    // per verified identity / address+account / address, and `ip`, a high
    // per-address ceiling for a whole school behind one NAT. Shared with
    // cbt-delivery-app.module.ts via schoolKitThrottlers so they cannot drift.
    ThrottlerModule.forRootAsync({
      inject: [RedisThrottlerStorage],
      useFactory: (storage: RedisThrottlerStorage) => schoolKitThrottlers(storage),
    }),
    // Globals first: QueueModule wires BullMQ to Redis; StorageModule
    // picks the storage driver; PaystackModule wraps the Paystack API and
    // provides PaystackService to PaymentsModule. EmailModule/TermiiModule
    // (Phase 4 / Slice 6) provide EmailService/TermiiService to
    // GuardiansModule, FinanceModule, and NotificationsModule. All must be
    // imported before the feature modules that consume them.
    // SCHEDULED_JOBS=off runs no @Cron job (rehearsals on a copy of production).
    ...scheduledJobsModules(),
    QueueModule,
    StorageModule,
    PaystackModule,
    EmailModule,
    TermiiModule,
    // Phase 7 / CP1. Registered now, before any feature consumes it, so the
    // fail-soft warning for a missing VOYAGE_API_KEY fires at boot rather than
    // at a teacher's first upload — the same reason AiModule's equivalent does.
    EmbeddingsModule,
    SystemModule,
    AuthModule,
    SchoolsModule,
    UsersModule,
    InvitationsModule,
    AcademicCalendarModule,
    AcademicYearsModule,
    TermsModule,
    ClassLevelsModule,
    ClassArmsModule,
    SubjectsModule,
    ClassSubjectsModule,
    StudentsModule,
    StudentIntakeModule,
    WorkflowModule,
    AssistantWorkspaceModule,
    AssistantVoiceModule,
    AiTermsModule,
    ReminderCampaignsModule,
    StudentCorrectionsModule,
    NotificationsModule,
    AnnouncementsModule,
    HomeworkModule,
    BehaviourModule,
    HealthModule,
    StaffAttendanceModule,
    PhotosModule,
    IdCardsModule,
    SmartAttendanceModule,
    StoreModule,
    SchoolWebsiteModule,
    AccountDeletionModule,
    DataProtectionModule,
    OnboardingCallModule,
    ActivationModule,
    PlansModule,
    SubjectHidesModule,
    TransportModule,
    LibraryModule,
    HostelModule,
    HrModule,
    AdmissionsModule,
    MessagesModule,
    AssignmentsModule,
    SchoolContactModule,
    // Phase 5 / Slice 2 — lesson plan generator (first AI feature).
    LessonPlansModule,
    ReportCommentsModule,
    ParentSummariesModule,
    // The AI queue's one worker; each AI feature registers its job handler.
    AiQueueModule,
    AiUsageModule,
    InsightsModule,
    GuardiansModule,
    EnrollmentsModule,
    PromotionsModule,
    StaffModule,
    TeacherProfilesModule,
    TeacherAssignmentsModule,
    TeacherScopeModule,
    ImportsModule,
    CurriculumModule,
    // Phase 8 / CP1 — Event Calendar (docs/modules/phase-8.md §15).
    CalendarModule,
    EventRsvpModule,
    // Phase 8 / CP2 — Recording Completeness (docs/modules/phase-8.md §16).
    ReportsModule,
    TimetableModule,
    StudentScanModule,
    GradingModule,
    AssessmentModule,
    AcademicChangesModule,
    AttendanceModule,
    SubjectAttendanceModule,
    ReportCardsModule,
    ResultCheckerModule,
    QuestionBankModule,
    ExamPapersModule,
    CbtModule,
    CbtDeliveryModule,
    FeeCatalogModule,
    DiscountsModule,
    InvoicesModule,
    PaymentsModule,
    FinanceModule,
    DashboardModule,
    SetupStateModule,
    ExpensesModule,
    PayrollModule,
    StaffBankAccountModule,
    PortalAuthModule,
    PortalStudentsModule,
    ParentCompletionModule,
    StaffJoinModule,
    ParentJoinModule,
    StudentPortalModule,
    DevicesModule,
    PortalFinanceModule,
    PortalPaymentsModule,
    BankTransfersModule,
    PlatformAdminModule,
    ...(isProd ? [] : [DebugModule]),
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_FILTER,
      useClass: HttpExceptionFilter,
    },
    // Global rate limit, keyed per verified identity where there is one and
    // per client address (Fly-Client-IP / CLIENT_IP_HEADER, never the
    // proxy's own) otherwise, under a high per-address ceiling — see
    // client-ip-throttler.guard.ts. Per-endpoint overrides use
    // @Throttle({ default: { ttl, limit } }); exempt routes must skip BOTH
    // throttlers: @SkipThrottle({ default: true, ip: true }).
    {
      provide: APP_GUARD,
      useClass: ClientIpThrottlerGuard,
    },
    { provide: APP_INTERCEPTOR, useClass: SupportScopeInterceptor },
  ],
})
export class AppModule {}
