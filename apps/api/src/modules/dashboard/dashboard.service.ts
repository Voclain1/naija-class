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
import { MS_PER_DAY, startOfDay, weekStart } from "../../common/dates/week.util.js";
import { buildCollectionByGroup } from "../finance/collection-by-group.js";
import {
  BILLED_EXCLUDED_STATUSES,
  buildFinanceTotalsFromRows,
} from "../finance/finance-totals.js";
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
// This read serialises ~20 round trips on ONE connection (a transaction is one
// connection; a connection runs one statement at a time). Against production's
// Fly-Johannesburg -> Neon-Frankfurt hop, 5000ms across 20 sequential round
// trips is a budget of 250ms each, with Neon's Free-tier autosuspend wake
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

      const [
        previousTerm,
        enrollmentsForGroups,
        invoicesForGroups,
        currentTerm,
        pendingReportCardCount,
        pendingInvitationCount,
        attendanceForTrend,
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
        db.enrollment.findMany({
          where: { termId, status: "ENROLLED" },
          select: {
            studentId: true,
            classArm: { select: { classLevel: { select: { id: true, name: true, orderIndex: true } } } },
          },
        }),
        // `status` is selected so buildFinanceTotalsFromRows can derive the
        // fees/outstanding KPIs from these same rows. The predicate is
        // BILLED_EXCLUDED_STATUSES, which is exactly what that function
        // requires as input, and exactly what FinanceService aggregates over.
        db.invoice.findMany({
          where: { termId, status: { notIn: [...BILLED_EXCLUDED_STATUSES] } },
          select: { studentId: true, status: true, totalDue: true, totalPaid: true },
        }),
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
        db.invitation.count({ where: { acceptedAt: null, expiresAt: { gt: now } } }),
        // The 8-week trend window INCLUDES today, so this one read also
        // answers both of today's aggregates — the present/absent split and
        // the set of arms with a register — which used to be two separate
        // groupBy round trips. `classArmId` is selected for the second of
        // those. Cheaper on a cross-continent hop to carry one extra column
        // on rows already in flight than to ask twice more.
        db.attendanceRecord.findMany({
          where: { date: { gte: weekStart(new Date(today.getTime() - (TREND_WEEKS - 1) * 7 * MS_PER_DAY)) } },
          select: { date: true, status: true, classArmId: true },
        }),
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
      // counts below are already answerable from rows stage 1 fetched, so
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
        // rollover target the lifecycle banner links to. Depends on
        // currentTerm, so it belongs in this stage.
        currentTerm
          ? db.term.findFirst({
              where: { startDate: { gt: currentTerm.endDate } },
              orderBy: { startDate: "asc" },
              select: { id: true, name: true, startDate: true, endDate: true, academicYearId: true },
            })
          : Promise.resolve(null),
        // The fee-structure blocker. With no current term there is nothing
        // to be complete OR incomplete about, and the blocker list says so
        // instead. termId null means "applies to every term", which is how a
        // school with one global fee structure is modelled — so it counts.
        currentTerm
          ? db.feeItem.count({
              where: { active: true, OR: [{ termId: null }, { termId: currentTerm.id }] },
            })
          : Promise.resolve(0),
      ]);

      // #627: studentsInvoiced describes the SELECTED term, like every other
      // KPI on the page. invoicesForGroups is already the selected term's
      // rows filtered to BILLED_EXCLUDED_STATUSES, and Invoice carries
      // @@unique([schoolId, studentId, termId]), so its length IS that term's
      // invoiced-student count — no extra query, and no current-term leakage
      // when browsing another term.
      const invoicedStudentCount = invoicesForGroups.length;
      const selectedTermEnrolledCount = enrollmentsForGroups.length;
      const overdueCount = viewingCurrentTerm
        ? invoicesForGroups.filter((i) => i.status === "OVERDUE").length
        : (overdueCountQueried ?? 0);

      // Same predicate as the enrollment.count this replaces, over rows already
      // fetched for the collection-by-level breakdown.
      const enrolledCount = enrollmentsForGroups.length;

      // Today's register, derived from the trend rows rather than re-queried.
      // AttendanceRecord.date is @db.Date and `today` is startOfDay, so an
      // exact match is the same comparison the dropped `where: { date: today }`
      // performed — not a date-range approximation.
      // #627: only records dated inside the selected term belong to it.
      // Records filed against a finished term after its end date (the exact
      // stale-current-term failure) must not reappear as this term's
      // attendance, and browsing a past term must not borrow today's
      // register from the live term.
      const selectedTermRecords = attendanceForTrend.filter(
        (r) => r.date.getTime() >= term.startDate.getTime() && r.date.getTime() <= term.endDate.getTime(),
      );
      const todayInSelectedTerm =
        today.getTime() >= term.startDate.getTime() && today.getTime() <= term.endDate.getTime();
      const todayTime = today.getTime();
      const todayRecords = todayInSelectedTerm
        ? selectedTermRecords.filter((r) => r.date.getTime() === todayTime)
        : [];
      const presentCount = todayRecords.filter((r) => r.status === "PRESENT").length;
      const absentCount = todayRecords.filter((r) => r.status === "ABSENT").length;
      const totalMarked = todayRecords.length;
      const percentPresent = totalMarked > 0 ? Math.round((presentCount / totalMarked) * 100) : 0;
      // Distinct arms with a register today — what the dropped groupBy counted.
      const armsMarkedTodayCount = new Set(todayRecords.map((r) => r.classArmId)).size;

      const collectionByGroup = buildCollectionByGroup(enrollmentsForGroups, invoicesForGroups);

      // Same five figures FinanceService.getDashboard() computes with DB-side
      // aggregates, from rows this request already had in hand. Costs zero
      // extra queries and, more to the point, zero extra transactions.
      const financeTotals = buildFinanceTotalsFromRows(invoicesForGroups);

      // Phase 9 / CP7.1 — new admission applications, waiting to be looked at.
      const newAdmissionCount = await db.admissionApplication.count({ where: { status: "SUBMITTED" } });
      // Phase 9 / CP8.1 — parents' messages this person has not read, among
      // the conversations addressed or passed to them (only theirs, §17.8).
      const unreadMessageCount = await unreadMessagesFor(db, authCtx.schoolId, authCtx.userId);
      // CP8.2 — flagged conversations, for the owner and admins only.
      const flaggedMessageCount = await flaggedMessagesFor(db, authCtx.schoolId, authCtx.userId);
      // 2026-10-19 — store items at or below their reorder level.
      const lowStockCount = await lowStockItemCount(db);
      // 2026-10-24 — people who asked, from the app, for their account to be deleted.
      const deletionRequestCount = await openAccountDeletionRequestCount(db);
      // 2026-10-25 — the owner has not confirmed the current data protection
      // wording (docs/modules/data-protection.md). 1 or 0.
      const dataProtectionPending = await dataProtectionUnconfirmed(db, authCtx.schoolId);

      const needsYouToday = [
        { type: "overdue_fees" as const, count: overdueCount, href: "/finance/debtors" },
        {
          type: "pending_report_card_approval" as const,
          count: pendingReportCardCount,
          href: "/report-cards",
        },
        {
          type: "pending_staff_invitations" as const,
          count: pendingInvitationCount,
          href: "/staff",
        },
        { type: "new_admission_applications" as const, count: newAdmissionCount, href: "/admissions" },
        { type: "unread_messages" as const, count: unreadMessageCount, href: "/messages" },
        { type: "flagged_messages" as const, count: flaggedMessageCount, href: "/messages?box=FLAGGED" },
        { type: "low_stock_items" as const, count: lowStockCount, href: "/store?low=true" },
        { type: "account_deletion_requests" as const, count: deletionRequestCount, href: "/settings/account-deletion-requests" },
        { type: "data_protection_unconfirmed" as const, count: dataProtectionPending, href: "/settings/data-protection" },
        {
          type: "term_health" as const,
          count: termHealthSignals.length,
          href: "/reports",
        },
      ];

      // v1.2 (docs/direct-bank-transfer-api.md §16): bank-transfer claims waiting for finance. Visible only to
      // owner/admin/bursar, decided from the viewer's roles in THIS transaction (no extra connection).
      const viewerRoles = await db.userRole.findMany({
        where: { userId: authCtx.userId },
        select: { role: { select: { key: true } } },
      });
      const bankTransfers = isFinanceViewer(viewerRoles.map((r) => r.role.key))
        ? await pendingClaimsHeadline(db, authCtx.schoolId)
        : null;

      const attendanceTrend = buildAttendanceTrend(selectedTermRecords, today);

      const schoolProfile = buildSchoolProfile({
        currentTerm,
        academicYearCount,
        staffCount,
        activeClassCount,
        armsMarkedTodayCount,
        invoicedStudentCount,
        selectedTermEnrolledCount,
        selectedTermName: term.name,
        activeFeeItemCount,
        lastAttendanceMarkedAt: lastAttendanceAgg._max.markedAt ?? null,
        lastPaymentRecordedAt: lastPaymentAgg._max.paidAt ?? null,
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
        fees: {
          collected: financeTotals.totalCollected,
          billed: financeTotals.totalInvoiced,
          percent: financeTotals.collectionRatePercent,
        },
        attendanceToday: {
          date: today.toISOString().slice(0, 10),
          presentCount,
          absentCount,
          totalMarked,
          percentPresent,
          inSelectedTerm: todayInSelectedTerm,
          selectedTermName: term.name,
        },
        outstanding: {
          amount: financeTotals.outstandingBalance,
          debtorCount: financeTotals.debtorCount,
        },
        collectionByGroup,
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
  invoicedStudentCount: number;
  selectedTermEnrolledCount: number;
  selectedTermName: string;
  activeFeeItemCount: number;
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
      studentsInvoiced: {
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

function buildAttendanceTrend(
  records: Array<{ date: Date; status: string }>,
  today: Date,
): Array<{ weekStart: string; totalMarked: number; percentPresent: number | null }> {
  const buckets = new Map<string, { present: number; total: number }>();
  const weeks: string[] = [];
  for (let i = TREND_WEEKS - 1; i >= 0; i--) {
    const ws = weekStart(new Date(today.getTime() - i * 7 * MS_PER_DAY));
    const key = ws.toISOString().slice(0, 10);
    weeks.push(key);
    buckets.set(key, { present: 0, total: 0 });
  }

  for (const r of records) {
    const key = weekStart(r.date).toISOString().slice(0, 10);
    const bucket = buckets.get(key);
    if (!bucket) continue; // outside the trend window (defensive; the query already filters this)
    bucket.total += 1;
    if (r.status === "PRESENT") bucket.present += 1;
  }

  return weeks.map((weekStartKey) => {
    const bucket = buckets.get(weekStartKey)!;
    return {
      weekStart: weekStartKey,
      totalMarked: bucket.total,
      // null, NOT 0, when nothing was marked — a holiday week is not a week
      // of total absence, and returning 0 made the two indistinguishable on
      // the chart. See DashboardAttendanceWeekDto.
      percentPresent: bucket.total > 0 ? Math.round((bucket.present / bucket.total) * 100) : null,
    };
  });
}
