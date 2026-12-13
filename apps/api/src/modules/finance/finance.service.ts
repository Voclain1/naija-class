import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { isFinanceViewer, pendingClaimsHeadline } from "../bank-transfers/pending-claims.js";
import { Cron } from "@nestjs/schedule";

import { basePrisma, withTenant } from "@school-kit/db";
import {
  NotFoundError,
  type DebtorDto,
  type FeeRiskDto,
  type FinanceDashboardDto,
  type CollectionByLevelDto,
  type RevenueTrajectoryBucketDto,
  type RevenueTrajectoryDto,
  type SendRemindersInput,
  type SendRemindersResult,
  type ReminderSkipReason,
} from "@school-kit/types";

import { escapeHtml } from "../admissions/admissions.shared";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { MS_PER_DAY, startOfDay, toIsoDate, weekStart } from "../../common/dates/week.util.js";
import { buildCollectionByGroup } from "./collection-by-group.js";
import {
  BILLED_EXCLUDED_STATUSES,
  OUTSTANDING_STATUSES,
  collectionRatePercent,
} from "./finance-totals.js";
import { EmailService } from "../../common/email/email.service.js";
import { redactPhone } from "../../common/redact.js";
import { normalizeNigerianPhone, TermiiService } from "../../common/termii/termii.service.js";
import { NotificationPreferencesService } from "../notifications/notification-preferences.service.js";
import { NotificationDispatchService } from "../notifications/notification-dispatch.service.js";
import { smsSenderFor } from "../../common/termii/sms-sender";
import { computeFeeRisks } from "./fee-risk.js";
import { blockedAddresses } from "../announcements/announcement-email.shared.js";

// onModuleInit must never block NestFactory.create() indefinitely. Same fix
// as PartitionService (see docs/deferred.md's "recurring dev-server bootstrap
// hang" entry) — transitionOverdueInvoices() sweeps every ACTIVE school with
// no bound, and a large school count (54,106 accumulated test schools were
// found doing exactly this during Payroll CP4b's manual gate) makes this the
// slow-startup path, not PartitionService. 10s, not 5s: this sweep
// legitimately has more work per call (a school loop, not 3 fixed calls), so
// it gets more headroom before we give up and let boot continue anyway.
const ON_MODULE_INIT_TIMEOUT_MS = 10000;

const NO_SKIPS: Record<ReminderSkipReason, number> = { NO_BALANCE: 0, NO_GUARDIAN: 0, NO_CONTACT: 0, NOT_DELIVERED: 0 };

// ---------------------------------------------------------------------------
// FinanceService — cross-entity aggregation: debtor list, OVERDUE cron, email
// ---------------------------------------------------------------------------

@Injectable()
export class FinanceService implements OnModuleInit {
  private readonly logger = new Logger(FinanceService.name);

  // Phase 4 / Slice 6 — email/SMS send paths + preference enforcement moved
  // to shared services (see docs/modules/phase-4.md §8 D5). Previously this
  // field held FinanceService's own `new Resend(...)` client, constructed
  // straight from process.env; EmailService centralises that so guardian-
  // invite email (also Slice 6) shares the same tested send path.
  constructor(
    private readonly email: EmailService,
    private readonly termii: TermiiService,
    private readonly notificationPreferences: NotificationPreferencesService,
    private readonly dispatch: NotificationDispatchService,
  ) {}

  // On startup: catch any invoices that went overdue while the API was down.
  // Deliberately non-fatal, same reasoning as PartitionService: the daily
  // @Cron below (5 0 * * *) is the durable path; onModuleInit is only a
  // best-effort cold-start convenience on top of it. A slow/huge sweep here
  // logs a warning and lets NestJS finish starting rather than hanging or
  // crashing boot.
  async onModuleInit() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.transitionOverdueInvoices(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`timed out after ${ON_MODULE_INIT_TIMEOUT_MS}ms`)),
            ON_MODULE_INIT_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`FinanceService.onModuleInit failed (non-fatal): ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // ─── Debtor list ──────────────────────────────────────────────────────────

  async listDebtors(authCtx: AuthContext, termId: string): Promise<DebtorDto[]> {
    return withTenant(authCtx.schoolId, async (db) => {
      // Step 1: load outstanding invoices for the term.
      const invoices = await db.invoice.findMany({
        where: {
          termId,
          status: { in: ["ISSUED", "PARTIALLY_PAID", "OVERDUE"] },
        },
        select: {
          id: true,
          studentId: true,
          totalDue: true,
          totalPaid: true,
          status: true,
          dueDate: true,
          sequence: true,
        },
      });

      if (invoices.length === 0) return [];

      // Step 2: batch-load student details + enrollment for the class arm name.
      // Invoice uses a plain-FK (no Prisma relation to Student), so we batch
      // a separate query keyed by the student IDs collected above.
      const studentIds = [...new Set(invoices.map((inv) => inv.studentId))];
      const students = await db.student.findMany({
        where: { id: { in: studentIds } },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          admissionNumber: true,
          enrollments: {
            where: { termId },
            select: { classArm: { select: { id: true, name: true, classLevel: { select: { name: true } } } } },
            take: 1,
          },
        },
      });
      const studentMap = new Map(students.map((s) => [s.id, s]));

      // Step 3: check which invoices have a payment plan — one batch query.
      const invoiceIds = invoices.map((inv) => inv.id);
      const plans = await db.paymentPlan.findMany({
        where: { invoiceId: { in: invoiceIds } },
        select: { invoiceId: true },
      });
      const planSet = new Set(plans.map((p) => p.invoiceId));

      // Phase 9 / CP10.2 — each child's fee-default risk, from their own
      // invoices (fee-risk.ts). Same permission as the list itself.
      const risks = await computeFeeRisks(db, authCtx.schoolId, termId, studentIds);
      const TOO_NEW: FeeRiskDto = { level: "TOO_NEW", reasons: [{ kind: "TOO_NEW" }] };

      const STATUS_ORDER: Record<string, number> = {
        OVERDUE: 0,
        PARTIALLY_PAID: 1,
        ISSUED: 2,
      };

      const debtors: DebtorDto[] = invoices.map((inv) => {
        const student = studentMap.get(inv.studentId);
        const arm = student?.enrollments[0]?.classArm;
        const classArm = arm?.name ?? "—";
        const dueDateStr = inv.dueDate
          ? (inv.dueDate instanceof Date ? inv.dueDate.toISOString() : String(inv.dueDate)).slice(0, 10)
          : null;

        return {
          invoiceId: inv.id,
          studentId: inv.studentId,
          studentName: student ? `${student.firstName} ${student.lastName}` : "—",
          admissionNumber: student?.admissionNumber ?? "—",
          classArm,
          classArmId: arm?.id ?? null,
          classLevel: arm?.classLevel.name ?? null,
          totalDue: inv.totalDue,
          totalPaid: inv.totalPaid,
          balance: inv.totalDue - inv.totalPaid,
          status: inv.status as "ISSUED" | "PARTIALLY_PAID" | "OVERDUE",
          dueDate: dueDateStr,
          hasPaymentPlan: planSet.has(inv.id),
          supplementary: inv.sequence > 0,
          risk: risks.get(inv.studentId) ?? TOO_NEW,
        };
      });

      // Sort: OVERDUE → PARTIALLY_PAID → ISSUED; within group by balance desc.
      debtors.sort((a, b) => {
        const orderDiff = (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
        if (orderDiff !== 0) return orderDiff;
        return b.balance - a.balance;
      });

      return debtors;
    });
  }

  // ─── One child's fee-default risk ─────────────────────────────────────────
  //
  // Phase 9 / CP10.2 — the student page's line. The current term unless one
  // is named; null when the school has no current term or the child is not
  // this school's.
  async getStudentFeeRisk(authCtx: AuthContext, studentId: string, termId?: string): Promise<FeeRiskDto | null> {
    return withTenant(authCtx.schoolId, async (db) => {
      const student = await db.student.findFirst({ where: { id: studentId, schoolId: authCtx.schoolId }, select: { id: true } });
      if (!student) throw new NotFoundError("Student not found.");
      const term = termId
        ? await db.term.findFirst({ where: { id: termId, schoolId: authCtx.schoolId }, select: { id: true } })
        : await db.term.findFirst({ where: { schoolId: authCtx.schoolId, isCurrent: true }, select: { id: true } });
      if (!term) return null;
      const risks = await computeFeeRisks(db, authCtx.schoolId, term.id, [studentId]);
      return risks.get(studentId) ?? null;
    });
  }

  // ─── Finance dashboard ─────────────────────────────────────────────────────
  //
  // Phase 3 / Slice 14. Read-only aggregation — no audit log (same precedent
  // as listDebtors: reads aren't audited in this codebase, only mutations).
  //
  // "Collections vs target": target = totalDue on invoices that were actually
  // issued (excludes DRAFT — never issued, no frozen snapshot — and CANCELLED
  // — voided, no longer expected). REFUNDED IS included in totalInvoiced (it
  // was legitimately invoiced and collected at some point) but its totalPaid
  // is already zeroed by slice 11's reversal recompute, so it correctly nets
  // to zero on the "collected" side without special-casing here.
  //
  // Debtor set (ISSUED/PARTIALLY_PAID/OVERDUE only) is a separate, LEANER
  // aggregate than listDebtors() — the dashboard only needs two numbers
  // (outstandingBalance, debtorCount), not the per-invoice student/class-arm/
  // payment-plan joins listDebtors does for its UI list. debtorCount is the
  // number of distinct STUDENTS owing: since Phase 9 / CP5.1 a student can
  // hold a supplementary invoice beside the term one, so it is a groupBy on
  // studentId, not the row count.
  //
  // Expense has no termId (only a bare incurredAt date), so "expenses for
  // this term" is resolved via the Term row's own date range rather than a
  // direct FK filter.
  async getDashboard(authCtx: AuthContext, termId: string): Promise<FinanceDashboardDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const term = await db.term.findUnique({
        where: { id: termId },
        select: { id: true, name: true, startDate: true, endDate: true },
      });
      if (!term) throw new NotFoundError("Term not found.");

      // Status sets come from finance-totals.ts so this endpoint and the admin
      // dashboard cannot drift apart on what counts as billed or outstanding.
      // The AGGREGATION stays here on the DB side deliberately — see that
      // module's header, and D5 of docs/modules/revenue-trajectory.md.
      const [invoicedAgg, debtorAgg, debtorStudents, expenseAgg] = await Promise.all([
        db.invoice.aggregate({
          where: { termId, status: { notIn: [...BILLED_EXCLUDED_STATUSES] } },
          _sum: { totalDue: true, totalPaid: true },
        }),
        db.invoice.aggregate({
          where: { termId, status: { in: [...OUTSTANDING_STATUSES] } },
          _sum: { totalDue: true, totalPaid: true },
        }),
        db.invoice.groupBy({
          by: ["studentId"],
          where: { termId, status: { in: [...OUTSTANDING_STATUSES] } },
        }),
        db.expense.aggregate({
          where: { incurredAt: { gte: term.startDate, lte: term.endDate } },
          _sum: { amount: true },
        }),
      ]);

      const totalInvoiced = invoicedAgg._sum.totalDue ?? 0;
      const totalCollected = invoicedAgg._sum.totalPaid ?? 0;

      const outstandingBalance =
        (debtorAgg._sum.totalDue ?? 0) - (debtorAgg._sum.totalPaid ?? 0);
      const debtorCount = debtorStudents.length;

      const totalExpenses = expenseAgg._sum.amount ?? 0;
      const netPosition = totalCollected - totalExpenses;

      // v1.2: bank-transfer claims waiting for finance (whole school; not part of the canonical term totals).
      const viewerRoles = await db.userRole.findMany({
        where: { userId: authCtx.userId },
        select: { role: { select: { key: true } } },
      });
      const pendingBankTransfers = isFinanceViewer(viewerRoles.map((r) => r.role.key))
        ? await pendingClaimsHeadline(db, authCtx.schoolId)
        : null;

      return {
        termId: term.id,
        termName: term.name,
        totalInvoiced,
        totalCollected,
        collectionRatePercent: collectionRatePercent(totalInvoiced, totalCollected),
        outstandingBalance,
        debtorCount,
        totalExpenses,
        netPosition,
        pendingBankTransfers,
      };
    });
  }

  // ─── Collection by class level ────────────────────────────────────────────
  //
  // A SEPARATE endpoint rather than a wider FinanceDashboardDto, for a reason
  // a contract test made concrete: finance.mobile-cp3.spec.ts pins that DTO's
  // exact key set because STAFF MOBILE consumes it, and its stated purpose is
  // that "the phone must not become the surface where a new field quietly
  // reaches a staffroom". Adding a web-only breakdown there would ship
  // per-class fee data to a screen that never asked for it.
  //
  // Same division D5 of docs/modules/revenue-trajectory.md already settled:
  // the KPI read should not pay for a scan it never renders, and the two are
  // independently changeable.
  //
  // Reuses finance.dashboard.read — no new permission.
  async getCollectionByLevel(
    authCtx: AuthContext,
    termId: string,
  ): Promise<CollectionByLevelDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const term = await db.term.findUnique({
        where: { id: termId },
        select: { id: true, name: true },
      });
      if (!term) throw new NotFoundError("Term not found.");

      const [enrollments, invoices, totalsAgg] = await Promise.all([
        db.enrollment.findMany({
          where: { termId, status: "ENROLLED" },
          select: {
            studentId: true,
            classArm: { select: { classLevel: { select: { id: true, name: true, orderIndex: true } } } },
          },
        }),
        db.invoice.findMany({
          where: { termId, status: { notIn: [...BILLED_EXCLUDED_STATUSES] } },
          select: { studentId: true, totalDue: true, totalPaid: true },
        }),
        // Returned alongside the rows so the caller can show the breakdown
        // against the same totals the KPI tiles use, and so the spec has
        // something to assert the rows SUM to.
        db.invoice.aggregate({
          where: { termId, status: { notIn: [...BILLED_EXCLUDED_STATUSES] } },
          _sum: { totalDue: true, totalPaid: true },
        }),
      ]);

      return {
        termId: term.id,
        termName: term.name,
        groups: buildCollectionByGroup(enrollments, invoices),
        totalInvoiced: totalsAgg._sum.totalDue ?? 0,
        totalCollected: totalsAgg._sum.totalPaid ?? 0,
      };
    });
  }

  // ─── Revenue trajectory ───────────────────────────────────────────────────
  //
  // The term's collections story over time: two cumulative curves (invoiced
  // vs collected) bucketed into the term's own weeks. Plan-first:
  // docs/modules/revenue-trajectory.md.
  //
  // TIMEZONE: UTC, decided explicitly in D1 of that doc, NOT inherited from a
  // nearby helper. The bursar dashboard's Africa/Lagos choice is the other
  // side of the same test (school-day boundary vs accounting boundary) and is
  // deliberately not followed here: this is an accounting artifact keyed to
  // terms and invoices, its endpoint reconciles against term accounting
  // totals, and its bucket boundaries derive from `@db.Date` columns that
  // carry no zone at all. See week.util.ts.
  //
  // Week COUNT is derived from the term's real stored dates — never assumed
  // to be a fixed number. Terms are not a uniform length.
  async getRevenueTrajectory(authCtx: AuthContext, termId: string): Promise<RevenueTrajectoryDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const term = await db.term.findUnique({
        where: { id: termId },
        select: { id: true, name: true, startDate: true, endDate: true },
      });
      if (!term) throw new NotFoundError("Term not found.");

      const now = new Date();
      const today = startOfDay(now);

      const [invoices, payments, totalsAgg] = await Promise.all([
        db.invoice.findMany({
          where: { termId, status: { notIn: [...BILLED_EXCLUDED_STATUSES] } },
          select: { totalDue: true, issuedAt: true, createdAt: true },
        }),
        // SUCCESS only — a refund sets the payment REVERSED and recomputes
        // Invoice.totalPaid from the remaining SUCCESS rows (refunds.service).
        // Dropping that filter would count money the KPI card does not, and
        // would break the reconciliation this endpoint promises, silently.
        // The invoice-status filter mirrors the totals aggregate below.
        db.payment.findMany({
          where: {
            status: "SUCCESS",
            invoice: { termId },
          },
          select: { amount: true, allocatedKobo: true, paidAt: true, createdAt: true, invoice: { select: { status: true } } },
        }),
        // Deliberately the SAME source getDashboard() uses (invoice-level
        // sums), not a sum of the rows above. If the payment-level series ever
        // drifts from the invoice-level totals, the spec's reconciliation
        // assertion must FAIL rather than compare a number against itself.
        db.invoice.aggregate({
          where: { termId, status: { notIn: [...BILLED_EXCLUDED_STATUSES] } },
          _sum: { totalDue: true, totalPaid: true },
        }),
      ]);

      const totalInvoiced = totalsAgg._sum.totalDue ?? 0;
      const totalCollected = totalsAgg._sum.totalPaid ?? 0;

      const grossCashCollected = payments.reduce((total, payment) => total + payment.amount, 0);
      const unappliedCashCollected = payments.reduce((total, payment) =>
        total + payment.amount - (payment.allocatedKobo ?? payment.amount), 0);

      // In-term weeks, snapped to Mondays, derived from the stored dates.
      // A term starting mid-week has its first bucket begin on the Monday
      // BEFORE startDate — deliberate, so the finance weeks line up with the
      // attendance trend's weeks rather than sitting on a private calendar.
      const firstWeek = weekStart(term.startDate);
      const lastWeek = weekStart(term.endDate);
      const weeks: Date[] = [];
      for (let t = firstWeek.getTime(); t <= lastWeek.getTime(); t += 7 * MS_PER_DAY) {
        weeks.push(new Date(t));
      }
      const afterTermFrom = new Date(lastWeek.getTime() + 7 * MS_PER_DAY);

      const invoicedDelta = new Array<number>(weeks.length).fill(0);
      const collectedDelta = new Array<number>(weeks.length).fill(0);
      let invoicedBefore = 0;
      let collectedBefore = 0;
      let invoicedAfter = 0;
      let collectedAfter = 0;

      const place = (
        when: Date,
        amount: number,
        deltas: number[],
        onBefore: (n: number) => void,
        onAfter: (n: number) => void,
      ) => {
        const bucketStart = weekStart(when);
        if (bucketStart.getTime() < firstWeek.getTime()) return onBefore(amount);
        if (bucketStart.getTime() >= afterTermFrom.getTime()) return onAfter(amount);
        const idx = Math.round((bucketStart.getTime() - firstWeek.getTime()) / (7 * MS_PER_DAY));
        deltas[idx] = (deltas[idx] ?? 0) + amount;
      };

      for (const inv of invoices) {
        // issuedAt is nullable; older rows have it unset. Same fallback
        // invoice-arm-backfill.ts uses — without it those invoices vanish
        // from the curve while remaining in totalInvoiced.
        place(
          inv.issuedAt ?? inv.createdAt,
          inv.totalDue,
          invoicedDelta,
          (n) => {
            invoicedBefore += n;
          },
          (n) => {
            invoicedAfter += n;
          },
        );
      }
      for (const pay of payments) {
        if (BILLED_EXCLUDED_STATUSES.some((status) => status === pay.invoice.status)) continue;
        place(
          pay.paidAt ?? pay.createdAt,
          pay.allocatedKobo ?? pay.amount,
          collectedDelta,
          (n) => {
            collectedBefore += n;
          },
          (n) => {
            collectedAfter += n;
          },
        );
      }

      const hasBefore = invoicedBefore > 0 || collectedBefore > 0;
      const hasAfter = invoicedAfter > 0 || collectedAfter > 0;

      // Trailing future weeks: the contiguous run at the END of the term whose
      // week starts after today AND which hold no rows. Only this run is
      // nulled, so the cumulative series never develops a hole in the middle.
      // Suppressed entirely when an AFTER_TERM bucket exists — rows dated past
      // the term mean the series continues, so nothing before them is "not yet".
      const futureFrom = (() => {
        if (hasAfter) return weeks.length;
        let i = weeks.length;
        while (i > 0) {
          const w = weeks[i - 1]!;
          const empty = (invoicedDelta[i - 1] ?? 0) === 0 && (collectedDelta[i - 1] ?? 0) === 0;
          if (w.getTime() > today.getTime() && empty) i -= 1;
          else break;
        }
        return i;
      })();

      const buckets: RevenueTrajectoryBucketDto[] = [];
      let cumInvoiced = 0;
      let cumCollected = 0;

      if (hasBefore) {
        cumInvoiced += invoicedBefore;
        cumCollected += collectedBefore;
        buckets.push({
          weekStart: toIsoDate(term.startDate),
          kind: "BEFORE_TERM",
          label: "Before term",
          invoiced: cumInvoiced,
          collected: cumCollected,
          isFuture: false,
        });
      }

      for (let i = 0; i < weeks.length; i++) {
        const isFuture = i >= futureFrom;
        if (!isFuture) {
          cumInvoiced += invoicedDelta[i] ?? 0;
          cumCollected += collectedDelta[i] ?? 0;
        }
        buckets.push({
          weekStart: toIsoDate(weeks[i]!),
          kind: "IN_TERM",
          label: "Week " + String(i + 1),
          // null, NOT 0 — a week that has not happened yet has no data. A 0
          // here would draw a flat line along the axis that reads as a
          // collections collapse. See the DTO comment.
          invoiced: isFuture ? null : cumInvoiced,
          collected: isFuture ? null : cumCollected,
          isFuture,
        });
      }

      if (hasAfter) {
        cumInvoiced += invoicedAfter;
        cumCollected += collectedAfter;
        buckets.push({
          weekStart: toIsoDate(afterTermFrom),
          kind: "AFTER_TERM",
          label: "After term",
          invoiced: cumInvoiced,
          collected: cumCollected,
          isFuture: false,
        });
      }

      return {
        termId: term.id,
        termName: term.name,
        termStartDate: toIsoDate(term.startDate),
        termEndDate: toIsoDate(term.endDate),
        asOf: now.toISOString(),
        buckets,
        totalInvoiced,
        totalCollected,
        grossCashCollected,
        unappliedCashCollected,
      };
    });
  }

  // ─── Send reminders (email + SMS) ──────────────────────────────────────────
  //
  // Phase 4 / Slice 6 extends this Phase 3 Slice 10 cron/admin-triggered
  // action two ways (docs/modules/phase-4.md §8 D2): (1) both channels are
  // now gated by the school's NotificationPreference — the acceptance
  // criterion this whole slice hinges on ("a school with SMS disabled sends
  // no Termii messages regardless of event type") applies here as much as
  // to guardian invites; (2) SMS is a real second channel, not just email.
  //
  // A student counts as "sent" if AT LEAST ONE enabled channel reached the
  // guardian; "skipped" covers no-invoice, no-contact-info-on-the-enabled-
  // channels, and every-attempted-channel-failed. SendRemindersResult's
  // {sent, skipped} shape is unchanged — deliberately coarse, matching its
  // pre-existing per-student (not per-channel) granularity.
  async sendReminders(
    authCtx: AuthContext,
    dto: SendRemindersInput,
  ): Promise<SendRemindersResult> {
    const channels = await this.notificationPreferences.getEnabledChannels(authCtx.schoolId);
    const emailAttemptable = channels.email && this.email.isConfigured;
    const smsAttemptable = channels.sms && (await this.termii.legacyReadiness(authCtx.schoolId, "FEE_REMINDER")).ready;
    // Phase 6 / Slice 5. Push needs no configuration check of its own: Expo
    // requires no API key (possession of a token is the authorization), so
    // unlike email and SMS there is no "configured" state that can be false.
    const pushAttemptable = channels.push;

    // Push is part of this test as of slice 5. Without it, a school that
    // turned SMS OFF and push ON — the exact configuration the push work
    // exists to make attractive, since it replaces messages they pay for —
    // would return {sent: 0} here and reach nobody, while the settings page
    // showed a channel enabled. The failure would be silent to the school.
    if (!emailAttemptable && !smsAttemptable && !pushAttemptable) {
      this.logger.warn(
        `Reminders skipped for school ${authCtx.schoolId} — no enabled/configured channel ` +
          `(emailEnabled=${channels.email}, emailConfigured=${this.email.isConfigured}, ` +
          `smsEnabled=${channels.sms}, smsReady=${smsAttemptable}, ` +
          `pushEnabled=${channels.push})`,
      );
      return { sent: 0, skipped: dto.studentIds.length, skippedBy: { ...NO_SKIPS }, noChannel: true };
    }

    return withTenant(authCtx.schoolId, async (db) => {
      const school = await db.school.findUniqueOrThrow({
        where: { id: authCtx.schoolId },
        select: { name: true, smsSenderId: true, smsSenderStatus: true },
      });
      // The school's own approved sender name, else SchoolKit's
      // (docs/modules/school-identity.md slice 2).
      const smsSender = smsSenderFor(school);

      let sent = 0;
      let skipped = 0;
      const skippedBy = { ...NO_SKIPS };
      const skip = (reason: ReminderSkipReason) => {
        skipped++;
        skippedBy[reason]++;
      };

      for (const studentId of dto.studentIds) {
        // Load the outstanding invoices for this student in the specified
        // term. Phase 9 / CP5.1: a student can hold a supplementary invoice
        // beside the term one, so the reminder quotes the balance across all
        // of them, and the earliest due date set on any.
        const outstanding = await db.invoice.findMany({
          where: {
            studentId,
            termId: dto.termId,
            status: { in: ["ISSUED", "PARTIALLY_PAID", "OVERDUE"] },
          },
          select: { totalDue: true, totalPaid: true, dueDate: true },
          orderBy: { sequence: "asc" },
        });
        if (outstanding.length === 0) {
          skip("NO_BALANCE");
          continue;
        }
        const dueDates = outstanding.flatMap((i) => (i.dueDate ? [i.dueDate] : []));
        const invoice = {
          totalDue: outstanding.reduce((sum, i) => sum + i.totalDue, 0),
          totalPaid: outstanding.reduce((sum, i) => sum + i.totalPaid, 0),
          dueDate: dueDates.length ? new Date(Math.min(...dueDates.map((d) => d.getTime()))) : null,
        };

        // Load the student name for the message body.
        const student = await db.student.findUnique({
          where: { id: studentId },
          select: { firstName: true, lastName: true },
        });

        // Every guardian linked to the child, primary first (2026-10-19).
        // This read only the PRIMARY guardian, and a guardian added from the
        // student's Guardians tab or the guardians import is not primary
        // unless someone ticks the box — so most children with a guardian
        // and an email got no reminder, reported as "no guardian email".
        //   * Email goes to every linked guardian with an address that has
        //     not bounced or been reported as spam (a fee reminder is the
        //     school's own business, so an announcements unsubscribe does not
        //     stop it).
        //   * Push and SMS go to one guardian only — the first with a phone,
        //     else the first — so the school pays for one text, not three.
        const links = await db.studentGuardian.findMany({
          where: { studentId },
          orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
          select: {
            guardian: { select: { id: true, email: true, phone: true, firstName: true } },
          },
        });
        if (links.length === 0) {
          skip("NO_GUARDIAN");
          continue;
        }
        const guardians = links.map((l) => l.guardian);
        const lead = guardians.find((g) => g.phone) ?? guardians[0]!;
        const addressed = guardians.flatMap((g) => {
          const email = g.email?.trim().toLowerCase();
          return email ? [{ email, firstName: g.firstName }] : [];
        });
        const blocked = emailAttemptable
          ? await blockedAddresses(db, authCtx.schoolId, addressed.map((a) => a.email))
          : new Map<string, string>();
        const emailTo = [...new Map(addressed.filter((a) => blocked.get(a.email) !== "SUPPRESSED").map((a) => [a.email, a])).values()];
        const guardianPhone = lead.phone;
        const guardianId = lead.id;
        // Push is reachable whenever a guardian exists — it needs no contact
        // detail on the row, because the address is a device token the parent
        // registered themselves. That is why it is not part of the
        // "no usable contact info" test below.
        const pushReachable = pushAttemptable && !!guardianId;

        if (
          (!emailAttemptable || emailTo.length === 0) &&
          (!smsAttemptable || !guardianPhone) &&
          !pushReachable
        ) {
          this.logger.warn(
            `No usable guardian contact info on an enabled channel for student ${studentId} — skipping`,
          );
          skip("NO_CONTACT");
          continue;
        }

        const balance = invoice.totalDue - invoice.totalPaid;
        const dueDateStr = invoice.dueDate
          ? (invoice.dueDate instanceof Date
              ? invoice.dueDate.toISOString()
              : String(invoice.dueDate)
            ).slice(0, 10)
          : null;

        const studentName = student
          ? `${student.firstName} ${student.lastName}`
          : "your child";
        let sentAny = false;

        for (const to of emailAttemptable ? emailTo : []) {
          try {
            await this.email.send({
              to: to.email,
              subject: `Fee reminder from ${school.name}`,
              schoolName: school.name,
              html: buildReminderHtml({
                guardianFirstName: to.firstName ?? "Parent/Guardian",
                studentName,
                schoolName: school.name,
                balance,
                dueDate: dueDateStr,
              }),
            });
            sentAny = true;
          } catch (err) {
            this.logger.error(`Failed to email a fee reminder for student ${studentId}: ${String(err)}`);
          }
        }

        // D37 — decide the mobile channel ONCE, before either is attempted.
        // Email is untouched and still runs in parallel above: it is free and
        // it is a different medium. The exclusivity being bought here is
        // between push and SMS, because SMS is the one that costs money per
        // message.
        //
        // The dispatch service answers with a channel rather than sending,
        // so the Termii call below remains the single place an SMS is sent.
        const channel = pushReachable
          ? await this.dispatch.notifyGuardian({
              schoolId: authCtx.schoolId,
              guardianId: guardianId as string,
              title: school.name,
              // D36 — lockscreen-safe. NOT the student's name, NOT the
              // balance, NOT the due date, all of which the SMS below does
              // carry. A fee reminder on a locked screen would otherwise
              // publish a family's debt to anyone holding the phone.
              body: "You have a new fee reminder.",
              data: { kind: "fee-reminder" },
              smsAvailable: smsAttemptable && !!guardianPhone,
            })
          : "SMS";

        if (channel === "PUSH") {
          sentAny = true;
        }

        // Reached only when push was unavailable — either the school has it
        // off, or this guardian has no live device. Behaviour when push is
        // off is byte-for-byte what it was before slice 5.
        if (channel === "SMS" && smsAttemptable && guardianPhone) {
          const normalized = normalizeNigerianPhone(guardianPhone);
          if (!normalized) {
            this.logger.warn(
              `Reminder SMS skipped — unrecognized phone format (${redactPhone(guardianPhone)})`,
            );
          } else {
            try {
              await this.termii.sendSms(
                normalized,
                buildReminderSms({ studentName, schoolName: school.name, balance, dueDate: dueDateStr }),
                smsSender,
                { schoolId: authCtx.schoolId, eventType: "FEE_REMINDER", eventId: studentId },
              );
              sentAny = true;
            } catch (err) {
              this.logger.error(`Failed to SMS reminder to ${redactPhone(guardianPhone)}: ${String(err)}`);
            }
          }
        }

        if (sentAny) sent++;
        else skip("NOT_DELIVERED");
      }

      this.logger.log(`Reminders: sent=${sent} skipped=${skipped} school=${authCtx.schoolId}`);
      return { sent, skipped, skippedBy, noChannel: false };
    });
  }

  // ─── OVERDUE transition cron ──────────────────────────────────────────────
  //
  // Runs daily at 00:05 UTC. Also called at onModuleInit to catch invoices that
  // went overdue while the server was down.
  //
  // Iterates over ACTIVE schools using withTenant so each update runs within
  // the correct RLS context (app.current_school_id set). This avoids needing a
  // 6th SECURITY DEFINER function before the slice-12 SD inventory refactor.

  // schoolIds is an optional allow-list used by tests to scope the sweep to
  // one school and avoid iterating thousands of accumulated test-DB schools.
  // The production @Cron call passes nothing → all ACTIVE schools are swept.
  @Cron("5 0 * * *")
  async transitionOverdueInvoices(schoolIds?: string[]): Promise<void> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let schools: Array<{ id: string }>;
    try {
      schools = await basePrisma.school.findMany({
        where: {
          status: "ACTIVE",
          ...(schoolIds?.length ? { id: { in: schoolIds } } : {}),
        },
        select: { id: true },
      });
    } catch (err) {
      this.logger.error(`OVERDUE cron: failed to list schools: ${String(err)}`);
      return;
    }

    let totalUpdated = 0;

    for (const school of schools) {
      try {
        // ISSUED → totalPaid = 0 < totalDue (always). PARTIALLY_PAID → 0 <
        // totalPaid < totalDue (always). Status filter is sufficient — no
        // column-to-column comparison needed.
        const result = await withTenant(school.id, (db) =>
          db.invoice.updateMany({
            where: {
              status: { in: ["ISSUED", "PARTIALLY_PAID"] },
              dueDate: { not: null, lt: today },
            },
            data: { status: "OVERDUE" },
          }),
        );
        totalUpdated += result.count;
      } catch (err) {
        this.logger.error(`OVERDUE cron: school ${school.id} failed: ${String(err)}`);
      }
    }

    if (totalUpdated > 0) {
      this.logger.log(
        `OVERDUE transition: ${totalUpdated} invoice(s) marked across ${schools.length} school(s)`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Email template helper
// ---------------------------------------------------------------------------

function formatKoboForEmail(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
}

export function buildReminderHtml(opts: {
  guardianFirstName: string;
  studentName: string;
  schoolName: string;
  balance: number;
  dueDate: string | null;
  /** A server-validated hosted payment link for this balance. */
  paymentUrl?: string;
}): string {
  const dueLine = opts.dueDate
    ? `<p>Due date: <strong>${escapeHtml(opts.dueDate)}</strong></p>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Fee Reminder</title></head>
<body style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
  <h2 style="color:#1a1a1a">${escapeHtml(opts.schoolName)}</h2>
  <p>Dear ${escapeHtml(opts.guardianFirstName)},</p>
  <p>This is a reminder that the following outstanding school fees are due for <strong>${escapeHtml(opts.studentName)}</strong>:</p>
  <table style="border-collapse:collapse;width:100%">
    <tr>
      <td style="padding:8px;border:1px solid #e5e7eb">Outstanding balance</td>
      <td style="padding:8px;border:1px solid #e5e7eb;font-weight:600">${formatKoboForEmail(opts.balance)}</td>
    </tr>
  </table>
  ${dueLine}
  ${opts.paymentUrl ? `<p><a href="${escapeHtml(opts.paymentUrl)}">Pay this invoice on SchoolKit</a></p>` : "<p>Please contact the school to arrange payment.</p>"}
  <p style="color:#6b7280;font-size:13px">This message was sent by ${escapeHtml(opts.schoolName)} via School Kit.</p>
</body>
</html>`;
}

// SMS body — plain text, kept short (Termii bills per 160-character page,
// special characters drop that to 70 — see docs/modules/phase-4.md §8 D6).
// No greeting/sign-off flourish the email version has room for.
//
// Says "the school", NOT "the bursar" (changed 2026-09-11): plenty of small
// Nigerian private schools have no bursar at all, and naming a role the
// reader's school does not staff makes the instruction unfollowable. "The
// school" is true everywhere and is also one character shorter, which this
// builder cares about.
export function buildReminderSms(opts: {
  studentName: string;
  schoolName: string;
  balance: number;
  dueDate: string | null;
}): string {
  const dueClause = opts.dueDate ? ` Due ${opts.dueDate}.` : "";
  return `${opts.schoolName}: ${formatKoboForEmail(opts.balance)} outstanding for ${opts.studentName}.${dueClause} Contact the school to pay.`;
}
