import { Injectable } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  lagosTodayIso,
  NotFoundError,
  type AdminDashboardDto,
  type DashboardSchoolProfileDto,
  type DashboardSetupBlockerDto,
  type DashboardTermLifecycleDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { financeVisibilityFor } from "../../common/auth/finance-visibility.js";
import { MS_PER_DAY, startOfDay, toIsoDate, weekStart } from "../../common/dates/week.util.js";
import {
  buildCollectionByGroupFromAggregates,
  type CollectionGroupAggregateRow,
} from "../finance/collection-by-group.js";
import {
  BILLED_EXCLUDED_STATUSES,
  OUTSTANDING_STATUSES,
  buildFinanceTotalsFromStatusGroups,
} from "../finance/finance-totals.js";
import {
  summarizeAttendanceWeeks,
  type AttendanceWeekAggregateRow,
} from "./dashboard-aggregates.js";
import { flaggedMessagesFor, unreadMessagesFor } from "../messages/messages.shared.js";
import { computeTermHealth, promoteHref, TERM_ENDING_SOON_DAYS } from "../reports/term-health.js";
import { lowStockItemCount } from "../store/store.service.js";
import { openAccountDeletionRequestCount } from "../account-deletion/account-deletion.service";
import { dataProtectionUnconfirmed } from "../data-protection/data-protection.service";
import { isFinanceViewer, pendingClaimsHeadline } from "../bank-transfers/pending-claims.js";

const TREND_WEEKS = 8;

// Overrides Prisma's 5000ms interactive-transaction default, the same way
// BULK_SAVE_TRANSACTION_TIMEOUT_MS does for bulkUpsertScores after the
// 2026-08-04 gradebook incident — and for the same reason, which this endpoint
// should have learned from at the time and did not.
//
// This read serialises ~22 round trips on ONE connection (a transaction is one
// connection; a connection runs one statement at a time). Against production's
// Fly-Johannesburg -> Neon-Frankfurt hop, 5000ms across 22 sequential round
// trips is a budget of ~225ms each, with Neon's Free-tier autosuspend wake
// sitting on top of it. That is no headroom at all, and a P2028 body-timeout
// here surfaces as "Could not load dashboard" on the most-viewed page in the
// app.
//
// This is a safety net, not the fix — the round-trip reduction is. And it is
// only SAFE because the nested withTenant is gone: holding a connection longer
// while also waiting on a second connection is strictly worse. A longer hold
// that waits on nothing can stall; it cannot deadlock.
const DASHBOARD_TRANSACTION_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// DashboardService — the admin dashboard rebuild's aggregation layer.
//
// This is deliberately a thin composition over existing per-module queries,
// not a new source of truth: fees/outstanding are derived through
// finance-totals.ts, which is also what FinanceService.getDashboard() uses for
// its status sets and arithmetic, so there is exactly one place that knows how
// "collection rate" is defined.
//
// Every school-sized figure is a bounded aggregate, never a row load. This service used to
// fetch the selected term's ENROLLED enrollments, its billed invoices and
// eight weeks of attendance records into JS and group them here — at a big
// school that is ~200k attendance rows plus a row per student and per invoice
// on the most-viewed page in the app. The replacements are a count, a
// GROUP BY status, a COUNT(DISTINCT student_id), a join aggregate for
// collection-by-level and a per-week attendance aggregate, all inside this
// same single transaction (raw SQL carries an explicit school_id filter on
// top of RLS; the Prisma aggregates rely on RLS exactly as the row loads
// did). The response shape and every figure's definition are unchanged;
// equivalence with the row code is pinned by dashboard-aggregates.spec.ts
// (pure mappers vs the old builders) and dashboard-aggregates.service.spec.ts
// (the SQL itself, against real Postgres, with the old computation as
// oracle). The price is two extra round trips (invoice rows -> status groups
// + debtor count + collection groups), which is the right trade against
// unbounded row transfer, and the reason the timeout above stays.
//
// It used to CALL FinanceService.getDashboard() instead. That was a second
// withTenant inside this one — a second pooled connection acquired while this
// transaction still held the first — and it deadlocked production whenever
// concurrent dashboard loads reached the pool size. FinanceService is no
// longer injected here AT ALL, so the nesting cannot be reintroduced by
// accident; dashboard-transaction.spec.ts gates the invariant directly.
//
// "needsYouToday" deliberately does NOT scope by the selected termId — it
// reflects the current real-world moment regardless of which historical term
// the admin is browsing in the KPI row above it. Everything else (enrolled,
// fees, collectionByGroup, and since #627 attendanceToday/attendanceTrend
// and the profile card's studentsInvoiced) IS scoped to the selected term:
// showing another term's register or invoice ratio under the selected term's
// name is leakage, not context. When today falls outside the selected term,
// attendanceToday says so (inSelectedTerm: false, counts zeroed) instead of
// presenting a different term's percentage.
// ---------------------------------------------------------------------------
@Injectable()
export class DashboardService {
  async getAdminDashboard(authCtx: AuthContext, termId: string): Promise<AdminDashboardDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const term = await db.term.findUnique({
        where: { id: termId },
        select: { id: true, name: true, startDate: true, endDate: true, academicYearId: true },
      });
      if (!term) throw new NotFoundError("Term not found.");

      const now = new Date();
      const today = startOfDay(now);

      // Who is looking decides what leaves the server (Sprint 3, M7):
      // oversight/deputy viewers (Principal/Head/Vice/Assistant) get the
      // school picture, but owner/admin work — pending staff invitations,
      // account-deletion requests, data-protection confirmation, low
      // stock — and the finance debtors alert are filtered HERE, not
      // hidden by the page. Fetched first so the counts below are not even
      // queried for those viewers.
      //
      // Finance visibility (2026-12-19, Voclain): fees/outstanding/
      // collection figures are owner/admin/bursar only by default.
      // Principal/Head/deputies get them only when an admin enabled
      // dashboard figures for their role or them; SUMMARY level gets
      // paid/debtor counts with no amounts; OFF gets neither. Resolved in
      // this same transaction — no second withTenant.
      const viewerRoles = await db.userRole.findMany({
        where: { userId: authCtx.userId },
        select: { role: { select: { key: true } } },
      });
      const viewerRoleKeys = viewerRoles.map((r) => r.role.key);
      const financeVisibility = await financeVisibilityFor(db, {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        roleKeys: viewerRoleKeys,
      });
      const showFinanceFigures = financeVisibility.dashboardFigures;
      const showFinanceCounts = financeVisibility.summaryCounts;
      const isOwnerAdmin = viewerRoleKeys.includes("owner") || viewerRoleKeys.includes("admin");
      const canSeeFlagged = viewerRoleKeys.some((k) => ["owner", "admin", "principal", "head_teacher"].includes(k));
      const trendWindowStart = weekStart(
        new Date(today.getTime() - (TREND_WEEKS - 1) * 7 * MS_PER_DAY),
      );

      const [
        previousTerm,
        enrolledCount,
        invoiceStatusGroups,
        debtorRows,
        collectionGroupRows,
        currentTerm,
        pendingReportCardCount,
        pendingInvitationCount,
        attendanceWeekRows,
        staffCount,
        activeClassCount,
        lastAttendanceAgg,
        lastPaymentAgg,
        academicYearCount,
        termHealthSignals,
      ] = await Promise.all([
        db.term.findFirst({
          where: { startDate: { lt: term.startDate } },
          orderBy: { startDate: "desc" },
          select: { id: true },
        }),
        // Enrolled headcount for the selected term. The enrollment ROWS were
        // only ever counted here and joined in JS for collection-by-level;
        // the count is this, and the join is the aggregate below.
        db.enrollment.count({ where: { termId, status: "ENROLLED" } }),
        // Fees/outstanding KPIs from one GROUP BY status over the billed set
        // — the predicate is BILLED_EXCLUDED_STATUSES, exactly what
        // buildFinanceTotalsFromStatusGroups requires as input and exactly
        // what FinanceService aggregates over. At most one row per status.
        db.invoice.groupBy({
          by: ["status"],
          where: { termId, status: { notIn: [...BILLED_EXCLUDED_STATUSES] } },
          _count: { _all: true },
          _sum: { totalDue: true, totalPaid: true },
        }),
        // Distinct students owing — not derivable from status groups, and a
        // groupBy on studentId would ship one row per debtor. One row.
        // Status set is finance-totals' OUTSTANDING_STATUSES, passed as a
        // parameter so the definition cannot drift from the Prisma paths.
        db.$queryRaw<Array<{ debtor_count: number }>>`
          SELECT count(DISTINCT student_id)::int AS debtor_count
            FROM invoices
           WHERE school_id = ${authCtx.schoolId}
             AND term_id = ${termId}
             AND status::text = ANY(${[...OUTSTANDING_STATUSES]}::text[])`,
        // Collection by class level as a join aggregate: billed invoices
        // LEFT JOINed to the student's ENROLLED enrollment for this term and
        // that arm's level, grouped by level. No enrollment (or a withdrawn
        // one) lands in the null-level bucket, which the mapper renders as
        // "Unassigned" — the same bucket buildCollectionByGroup synthesised,
        // so these rows still sum to the fees KPI. Every join also matches
        // school_id: under RLS a cross-school arm/level id could not be read
        // by the old relation fetch either, and here it falls to Unassigned
        // instead of attributing money to another tenant's level. The
        // enrollment join cannot duplicate an invoice:
        // @@unique([schoolId, studentId, termId]) allows one row per student
        // per term. One row per level holding a billed invoice, plus at most
        // one Unassigned row.
        db.$queryRaw<CollectionGroupAggregateRow[]>`
          SELECT cl.id AS "groupId",
                 cl.name AS label,
                 cl.order_index AS "orderIndex",
                 sum(i.total_due)::bigint AS billed,
                 sum(i.total_paid)::bigint AS collected
            FROM invoices i
            LEFT JOIN enrollments e
              ON e.school_id = i.school_id
             AND e.student_id = i.student_id
             AND e.term_id = i.term_id
             AND e.status = 'ENROLLED'
            LEFT JOIN class_arms ca
              ON ca.id = e.class_arm_id
             AND ca.school_id = i.school_id
            LEFT JOIN class_levels cl
              ON cl.id = ca.class_level_id
             AND cl.school_id = i.school_id
           WHERE i.school_id = ${authCtx.schoolId}
             AND i.term_id = ${termId}
             AND i.status::text <> ALL(${[...BILLED_EXCLUDED_STATUSES]}::text[])
           GROUP BY cl.id, cl.name, cl.order_index
           ORDER BY (cl.id IS NULL), cl.order_index, cl.name, cl.id`,
        db.term.findFirst({
          where: { isCurrent: true },
          select: {
            id: true,
            name: true,
            startDate: true,
            endDate: true,
            academicYear: { select: { id: true, label: true, isCurrent: true } },
          },
        }),
        db.reportCard.count({ where: { status: "FORM_REVIEWED" } }),
        isOwnerAdmin ? db.invitation.count({ where: { acceptedAt: null, expiresAt: { gt: now } } }) : Promise.resolve(0),
        // The 8-week trend as one grouped aggregate: a row per ISO week in
        // the window, with today's present/absent/total and distinct-arms
        // figures as FILTER aggregates on the same rows — the window
        // INCLUDES today, so this one read still answers the trend and both
        // of today's aggregates. Dates are passed as ISO text cast to date,
        // never as Date parameters: a timestamptz cast to date would resolve
        // in the session timezone and could shift the boundary a day.
        // #627: bounded to the selected term as well as the trend window —
        // records filed against a finished term after its end date must not
        // reappear as this term's attendance, and browsing a past term must
        // not borrow today's register from the live term. Uses the
        // (school_id, date) index; returns at most a row per week present.
        db.$queryRaw<AttendanceWeekAggregateRow[]>`
          SELECT date_trunc('week', date)::date::text AS week_start,
                 count(*)::int AS total_marked,
                 count(*) FILTER (WHERE status = 'PRESENT')::int AS present_count,
                 count(*) FILTER (WHERE date = ${toIsoDate(today)}::date AND status = 'PRESENT')::int AS today_present,
                 count(*) FILTER (WHERE date = ${toIsoDate(today)}::date AND status = 'ABSENT')::int AS today_absent,
                 count(*) FILTER (WHERE date = ${toIsoDate(today)}::date)::int AS today_total,
                 count(DISTINCT class_arm_id) FILTER (WHERE date = ${toIsoDate(today)}::date)::int AS arms_marked_today
            FROM attendance_records
           WHERE school_id = ${authCtx.schoolId}
             AND date >= ${toIsoDate(trendWindowStart)}::date
             AND date >= ${toIsoDate(term.startDate)}::date
             AND date <= ${toIsoDate(term.endDate)}::date
           GROUP BY 1`,
        // ─── School profile card ────────────────────────────────────────────
        db.user.count({ where: { isActive: true } }),
        db.classArm.count({ where: { isActive: true } }),
        db.attendanceRecord.aggregate({ _max: { markedAt: true } }),
        db.payment.aggregate({ where: { status: "SUCCESS" }, _max: { paidAt: true } }),
        db.academicYear.count(),
        // Phase 8 / CP2 (§16 Q33) — the term-health alert. ONE round trip, on
        // this same connection (never a second withTenant — see the header),
        // computed by the same helper the /reports page uses so the alert and
        // the report can never disagree. Resolves the current term itself, so
        // it needs nothing from this stage and belongs in it.
        computeTermHealth(db, authCtx.schoolId, null, lagosTodayIso()),
      ]);

      // ─── Second (and ONLY second) query stage ────────────────────────────
      //
      // Everything here depends on a row resolved by the Promise.all above
      // (previousTerm, currentTerm), so it cannot join that batch.
      //
      // NOTE ON "PARALLEL": Promise.all inside an interactive transaction is
      // cosmetic. A transaction is ONE connection and a connection runs one
      // statement at a time, so every query here serialises no matter how it
      // is grouped. Only the COUNT matters. That is why the work here is to
      // REMOVE queries rather than to rearrange them.
      //
      // The common case is an admin looking at the CURRENT term — what the
      // topbar selects by default. When that holds, all three current-term
      // counts below are already answerable from the aggregates stage 1
      // fetched, so
      // they are skipped. Browsing a different term pays for them again, and
      // is the rarer path.
      const viewingCurrentTerm = currentTerm !== null && currentTerm.id === termId;

      const [previousTermCount, overdueCountQueried, nextTerm, activeFeeItemCount] = await Promise.all([
        previousTerm
          ? db.enrollment.count({ where: { termId: previousTerm.id, status: "ENROLLED" } })
          : Promise.resolve(null),
        // Scoped to the current term so this count agrees with the page it
        // links to. No current term flagged yields 0 rather than a cross-term
        // total nothing on screen can account for.
        currentTerm && !viewingCurrentTerm
          ? db.invoice.count({ where: { status: "OVERDUE", termId: currentTerm.id } })
          : Promise.resolve(null),
        // #627: the first term starting after the current term ends — the
        // rollover target the lifecycle banner links to.
        currentTerm
          ? db.term.findFirst({
              where: { startDate: { gt: currentTerm.endDate } },
              orderBy: { startDate: "asc" },
              select: { id: true, name: true, startDate: true, endDate: true, academicYearId: true },
            })
          : Promise.resolve(null),
        // The fee-structure blocker. termId null means "applies to every
        // term", which is how a school with one global fee structure is
        // modelled — so it counts.
        currentTerm
          ? db.feeItem.count({
              where: { active: true, OR: [{ termId: null }, { termId: currentTerm.id }] },
            })
          : Promise.resolve(0),
      ]);

      // The status groups are already the selected term filtered to
      // BILLED_EXCLUDED_STATUSES — the same predicate the skipped counts
      // used — so when the selected term IS the current term, the profile
      // card's invoiced figure and the overdue alert are read off them
      // instead of re-queried. NOTE the invoiced figure counts invoice
      // ROWS, supplementary invoices included, so it can exceed the
      // enrolled denominator: that is what the row-length derivation did
      // before (its comment claimed a student/term uniqueness the sequence
      // column had already retired), and this slice preserves the figure
      // rather than silently redefining it. Flagged for the maintainer;
      // changing it is a product call, not an aggregate refactor.
      const selectedTermInvoiceCount = invoiceStatusGroups.reduce(
        (total, group) => total + group._count._all,
        0,
      );
      // #627: studentsInvoiced describes the SELECTED term, like every
      // other KPI — no current-term leakage when browsing another term.
      const invoicedStudentCount = selectedTermInvoiceCount;
      const selectedTermEnrolledCount = enrolledCount;
      const overdueCount = viewingCurrentTerm
        ? (invoiceStatusGroups.find((group) => group.status === "OVERDUE")?._count._all ?? 0)
        : (overdueCountQueried ?? 0);

      // Today's register and the trend, from the per-week aggregate. The
      // today FILTERs are date-exact against the @db.Date column, the same
      // comparison the old exact-match filter over trend rows performed.
      const todayInSelectedTerm =
        today.getTime() >= startOfDay(term.startDate).getTime() &&
        today.getTime() <= startOfDay(term.endDate).getTime();
      const attendance = summarizeAttendanceWeeks(attendanceWeekRows, today, TREND_WEEKS);
      const { presentCount, absentCount, totalMarked, percentPresent, armsMarkedTodayCount } =
        attendance;

      const collectionByGroup = buildCollectionByGroupFromAggregates(collectionGroupRows);

      // Same five figures FinanceService.getDashboard() computes with DB-side
      // aggregates, from the status groups and debtor count above — still
      // zero extra transactions, which is the invariant that matters.
      const financeTotals = buildFinanceTotalsFromStatusGroups(
        invoiceStatusGroups.map((group) => ({
          status: group.status,
          invoiceCount: group._count._all,
          totalDue: group._sum.totalDue ?? 0,
          totalPaid: group._sum.totalPaid ?? 0,
        })),
        debtorRows[0]?.debtor_count ?? 0,
      );

      // Phase 9 / CP7.1 — new admission applications, waiting to be looked at.
      const newAdmissionCount = await db.admissionApplication.count({ where: { status: "SUBMITTED" } });
      // Phase 9 / CP8.1 — parents' messages this person has not read, among
      // the conversations addressed or passed to them (only theirs, §17.8).
      const unreadMessageCount = await unreadMessagesFor(db, authCtx.schoolId, authCtx.userId);
      // CP8.2 — flagged conversations, for the owner and admins only.
      const flaggedMessageCount = await flaggedMessagesFor(db, authCtx.schoolId, authCtx.userId);
      // Owner/admin-only counts: not queried at all for oversight viewers.
      // 2026-10-19 — store items at or below their reorder level.
      const lowStockCount = isOwnerAdmin ? await lowStockItemCount(db) : 0;
      // 2026-10-24 — people who asked, from the app, for their account to be deleted.
      const deletionRequestCount = isOwnerAdmin ? await openAccountDeletionRequestCount(db) : 0;
      // 2026-10-25 — the owner has not confirmed the current data protection
      // wording (docs/modules/data-protection.md). 1 or 0.
      const dataProtectionPending = isOwnerAdmin ? await dataProtectionUnconfirmed(db, authCtx.schoolId) : 0;

      // Filtered by viewer, server-side: viewers without the debtors
      // option get no debtors alert (its page 403s for them), deputies get no flagged
      // item, and owner/admin work items never reach oversight payloads.
      const needsYouToday = [
        ...(isOwnerAdmin || financeVisibility.explicitOptions.includes("debtors")
          ? [{ type: "overdue_fees" as const, count: overdueCount, href: "/finance/debtors" }]
          : []),
        {
          type: "pending_report_card_approval" as const,
          count: pendingReportCardCount,
          href: "/report-cards",
        },
        ...(isOwnerAdmin
          ? [
              {
                type: "pending_staff_invitations" as const,
                count: pendingInvitationCount,
                href: "/staff",
              },
            ]
          : []),
        { type: "new_admission_applications" as const, count: newAdmissionCount, href: "/admissions" },
        { type: "unread_messages" as const, count: unreadMessageCount, href: "/messages" },
        ...(canSeeFlagged
          ? [{ type: "flagged_messages" as const, count: flaggedMessageCount, href: "/messages?box=FLAGGED" }]
          : []),
        ...(isOwnerAdmin
          ? [
              { type: "low_stock_items" as const, count: lowStockCount, href: "/store?low=true" },
              { type: "account_deletion_requests" as const, count: deletionRequestCount, href: "/settings/account-deletion-requests" },
              { type: "data_protection_unconfirmed" as const, count: dataProtectionPending, href: "/settings/data-protection" },
            ]
          : []),
        {
          type: "term_health" as const,
          count: termHealthSignals.length,
          href: "/reports",
        },
      ];

      // v1.2 (docs/direct-bank-transfer-api.md §16): bank-transfer claims waiting for finance. Visible only to
      // owner/admin/bursar, decided from the viewer's roles in THIS transaction (no extra connection).
      const bankTransfers = isFinanceViewer(viewerRoleKeys)
        ? await pendingClaimsHeadline(db, authCtx.schoolId)
        : null;

      const attendanceTrend = attendance.trend;

      const schoolProfile = buildSchoolProfile({
        currentTerm,
        academicYearCount,
        staffCount,
        activeClassCount,
        armsMarkedTodayCount,
        invoicedStudentCount: showFinanceCounts ? invoicedStudentCount : null,
        selectedTermEnrolledCount,
        selectedTermName: term.name,
        activeFeeItemCount: showFinanceFigures ? activeFeeItemCount : null,
        lastAttendanceMarkedAt: lastAttendanceAgg._max.markedAt ?? null,
        lastPaymentRecordedAt:
          showFinanceFigures || financeVisibility.explicitOptions.includes("payments")
            ? (lastPaymentAgg._max.paidAt ?? null)
            : null,
      });

      const termLifecycle = buildTermLifecycle({
        currentTerm,
        nextTerm,
        todayIso: lagosTodayIso(),
        signals: termHealthSignals,
      });

      return {
        termId: term.id,
        termName: term.name,
        asOf: now.toISOString(),
        enrolled: { count: enrolledCount, previousTermCount },
        fees: showFinanceFigures
          ? {
              collected: financeTotals.totalCollected,
              billed: financeTotals.totalInvoiced,
              percent: financeTotals.collectionRatePercent,
            }
          : null,
        financeSummary: showFinanceCounts
          ? {
              paidCount:
                invoiceStatusGroups.find((group) => group.status === "PAID")?._count._all ?? 0,
              debtorCount: financeTotals.debtorCount,
            }
          : null,
        attendanceToday: {
          date: today.toISOString().slice(0, 10),
          presentCount,
          absentCount,
          totalMarked,
          percentPresent,
          inSelectedTerm: todayInSelectedTerm,
          selectedTermName: term.name,
        },
        outstanding: showFinanceFigures
          ? {
              amount: financeTotals.outstandingBalance,
              debtorCount: financeTotals.debtorCount,
            }
          : null,
        collectionByGroup: showFinanceFigures ? collectionByGroup : [],
        needsYouToday,
        bankTransfers,
        attendanceTrend,
        schoolProfile,
        termLifecycle,
      };
      },
      { timeoutMs: DASHBOARD_TRANSACTION_TIMEOUT_MS, label: "dashboard.getAdminDashboard" },
    );
  }
}

function buildSchoolProfile(input: {
  currentTerm: {
    id: string;
    name: string;
    startDate: Date;
    endDate: Date;
    academicYear: { id: string; label: string; isCurrent: boolean };
  } | null;
  academicYearCount: number;
  staffCount: number;
  activeClassCount: number;
  armsMarkedTodayCount: number;
  invoicedStudentCount: number | null;
  selectedTermEnrolledCount: number;
  selectedTermName: string;
  activeFeeItemCount: number | null;
  lastAttendanceMarkedAt: Date | null;
  lastPaymentRecordedAt: Date | null;
}): DashboardSchoolProfileDto {
  const { currentTerm } = input;

  // Ordered most-fundamental-first, matching the finance dashboard's existing
  // notice ladder: no year at all, then none flagged current, then no current
  // term, then no fees. Each names the real blocker rather than a symptom.
  const setupBlockers: DashboardSetupBlockerDto[] = [];
  if (input.academicYearCount === 0) {
    setupBlockers.push({ type: "no_academic_year", href: "/settings/academic" });
  } else if (!currentTerm) {
    // No term carries isCurrent. Whether a YEAR is flagged current is a
    // separate question and worth saying separately, because the fix differs.
    setupBlockers.push({ type: "no_current_term", href: "/settings/academic" });
  } else if (!currentTerm.academicYear.isCurrent) {
    setupBlockers.push({ type: "no_current_academic_year", href: "/settings/academic" });
  }
  if (currentTerm && input.activeFeeItemCount === 0) {
    // activeFeeItemCount is null for viewers who may not see finance: the
    // fee-structure blocker (and its /finance/fees link) is not theirs.
    setupBlockers.push({ type: "no_fee_structure", href: "/finance/fees" });
  }

  return {
    academicYear: currentTerm
      ? { id: currentTerm.academicYear.id, label: currentTerm.academicYear.label }
      : null,
    term: currentTerm
      ? {
          id: currentTerm.id,
          name: currentTerm.name,
          startDate: currentTerm.startDate.toISOString().slice(0, 10),
          endDate: currentTerm.endDate.toISOString().slice(0, 10),
        }
      : null,
    staffCount: input.staffCount,
    activeClassCount: input.activeClassCount,
    completeness: {
      attendanceToday: { done: input.armsMarkedTodayCount, total: input.activeClassCount },
      studentsInvoiced:
        input.invoicedStudentCount === null
          ? null
          : {
              done: input.invoicedStudentCount,
              total: input.selectedTermEnrolledCount,
              termName: input.selectedTermName,
            },
    },
    lastActivity: {
      attendanceMarkedAt: input.lastAttendanceMarkedAt?.toISOString() ?? null,
      paymentRecordedAt: input.lastPaymentRecordedAt?.toISOString() ?? null,
    },
    setupBlockers,
  };
}

function buildTermLifecycle(input: {
  currentTerm: {
    id: string;
    name: string;
    startDate: Date;
    endDate: Date;
    academicYearId?: string;
    academicYear: { id: string; label: string; isCurrent: boolean };
  } | null;
  nextTerm: { id: string; name: string; startDate: Date; endDate: Date; academicYearId: string } | null;
  todayIso: string;
  signals: DashboardTermLifecycleDto["signals"];
}): DashboardTermLifecycleDto {
  const ref = (t: { id: string; name: string; startDate: Date; endDate: Date; academicYearId: string }) => ({
    id: t.id,
    name: t.name,
    startDate: t.startDate.toISOString().slice(0, 10),
    endDate: t.endDate.toISOString().slice(0, 10),
    academicYearId: t.academicYearId,
  });
  const current = input.currentTerm
    ? ref({ ...input.currentTerm, academicYearId: input.currentTerm.academicYear.id })
    : null;
  const next = input.nextTerm ? ref(input.nextTerm) : null;
  // Whole days from Lagos today to the end date, on UTC calendar dates.
  const daysUntilEnd = current
    ? Math.round(
        (Date.parse(`${current.endDate}T00:00:00.000Z`) - Date.parse(`${input.todayIso}T00:00:00.000Z`)) / MS_PER_DAY,
      )
    : null;
  const state: DashboardTermLifecycleDto["state"] = !current
    ? "NO_CURRENT_TERM"
    : daysUntilEnd !== null && daysUntilEnd < 0
      ? "CURRENT_TERM_ENDED"
      : daysUntilEnd !== null && daysUntilEnd <= TERM_ENDING_SOON_DAYS && current.startDate <= input.todayIso
        ? "CURRENT_TERM_ENDING_SOON"
        : "CURRENT_TERM_ACTIVE";
  return {
    state,
    currentTerm: current,
    nextTerm: next,
    daysUntilEnd: daysUntilEnd !== null && daysUntilEnd >= 0 ? daysUntilEnd : null,
    daysSinceEnd: daysUntilEnd !== null && daysUntilEnd < 0 ? -daysUntilEnd : null,
    signals: input.signals,
    promoteHref: current && next ? promoteHref(current.id, next.id) : null,
    settingsHref: "/settings/academic",
  };
}

