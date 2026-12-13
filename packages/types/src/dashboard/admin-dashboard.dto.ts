import { z } from "zod";

import type { DashboardSchoolProfileDto } from "./school-profile.dto.js";

// Admin dashboard — the "visual/UX overhaul" initiative's first slice
// (not tied to a numbered Phase; Phase 4 is closed, Phase 5 is AI). Mirrors
// financeDashboardQuerySchema exactly: termId required, no server-side
// "current term" fallback — the web UI resolves "current" itself.
export const adminDashboardQuerySchema = z.object({
  termId: z.string().uuid(),
});
export type AdminDashboardQuery = z.infer<typeof adminDashboardQuerySchema>;

// "Collection by campus" in the mockup, generalised to "collection by group"
// so a single-school tenant (today) and a future multi-campus tenant share
// one response shape. Today groupId/label come from ClassLevel (the closest
// real, already-modelled dimension); when multi-campus ships, the same shape
// re-keys on Branch without a frontend contract change — see CLAUDE.md
// "Design system" section for the full rationale.
export interface DashboardCollectionGroupDto {
  /**
   * A ClassLevel.id today (a Branch.id when multi-campus ships), or the
   * literal `"unassigned"` for the synthetic bucket holding invoices whose
   * student has no ENROLLED row for the term.
   *
   * That bucket exists so these rows SUM to `fees.billed`/`fees.collected`
   * above them. Previously such invoices were silently dropped, so the
   * breakdown quietly disagreed with the KPI card on the same screen with
   * nothing on the page explaining the difference.
   */
  groupId: string;
  label: string;
  billed: number; // kobo
  collected: number; // kobo
  percent: number; // round(collected / billed * 100); 0 if billed is 0
}

export type DashboardAlertType =
  | "overdue_fees"
  | "pending_report_card_approval"
  | "pending_staff_invitations"
  // Phase 9 / CP7.1: applications not yet looked at; links to /admissions.
  | "new_admission_applications"
  | "unread_messages"
  // CP8.2: conversations flagged for the owner and admins.
  | "flagged_messages"
  // 2026-10-19 (the Store): items at or below their reorder level; /store?low=true.
  | "low_stock_items"
  // 2026-10-24: people who asked, from the app, for their account to be deleted.
  | "account_deletion_requests"
  // 2026-10-25: 1 while the owner has not confirmed the current data
  // protection wording; /settings/data-protection.
  | "data_protection_unconfirmed"
  // Phase 8 / CP2 (§16 Q33): count of active term-health signals for the
  // current term, linking to /reports. Computed by the same helper the
  // completeness report uses, inside the dashboard's one transaction.
  | "term_health";

/**
 * v1.2 (docs/direct-bank-transfer-api.md §16): bank-transfer claims waiting for the school's
 * finance team. A SEPARATE field rather than a new `DashboardAlertType`, because the web and
 * mobile apps hold exhaustive maps over that union; the frontend shows it under "Needs you
 * today" when `pendingCount > 0`. Present only for owner/admin/bursar (otherwise null).
 */
export interface DashboardBankTransfersDto {
  pendingCount: number;
  oldestPendingAt: string | null;
  href: string;
}

export interface DashboardAlertDto {
  type: DashboardAlertType;
  count: number;
  href: string;
}

export interface DashboardAttendanceWeekDto {
  weekStart: string; // ISO date (Monday of that week)
  /**
   * How many attendance records exist in this week at all. The denominator,
   * exposed so the chart can tell "no school this week" apart from "school
   * ran and nobody came".
   */
  totalMarked: number;
  /**
   * round(present / totalMarked * 100), or `null` when totalMarked is 0.
   *
   * `null` means no register was taken that week — a holiday, a mid-term
   * break, or a week the school simply did not mark. It is NOT 0.
   *
   * This previously returned 0 for an unmarked week, which plotted a dive to
   * the axis indistinguishable from a week where every single student was
   * absent. The frontend could not tell them apart because this DTO did not
   * carry the denominator. Same no-data-vs-zero distinction the revenue
   * trajectory encodes for future weeks.
   */
  percentPresent: number | null;
}

export interface AdminDashboardDto {
  termId: string;
  termName: string;
  asOf: string; // ISO timestamp — when this response was computed (live query, not a cached snapshot)

  enrolled: {
    count: number;
    previousTermCount: number | null; // null when there is no earlier term to compare against
  };

  fees: {
    collected: number; // kobo
    billed: number; // kobo
    percent: number; // same definition as FinanceDashboardDto.collectionRatePercent
  };

  attendanceToday: {
    date: string; // ISO date
    presentCount: number;
    absentCount: number;
    totalMarked: number;
    percentPresent: number; // 0 if totalMarked is 0 (nothing marked yet today)
  };

  outstanding: {
    amount: number; // kobo
    debtorCount: number;
  };

  collectionByGroup: DashboardCollectionGroupDto[];

  needsYouToday: DashboardAlertDto[];
  /** v1.2: pending bank-transfer claims, null when the viewer is not finance staff. */
  bankTransfers?: DashboardBankTransfersDto | null;

  attendanceTrend: DashboardAttendanceWeekDto[]; // last 8 weeks, oldest first

  /**
   * The school's actual state right now — facts, completeness ratios with
   * real denominators, and timestamps of real activity. Deliberately NOT a
   * health/uptime indicator; see school-profile.dto.ts for why.
   */
  schoolProfile: DashboardSchoolProfileDto;
}
