import type { DebtorDto, FeeRiskLevel, SendRemindersResult } from "@school-kit/types";

export interface ReminderFilters {
  search: string;
  /** The arm's name (the Reminders page's filter). Not unique across levels: prefer classArmId. */
  classArm: string;
  /** The arm's identity this term. When set, it is the class filter. */
  classArmId?: string;
  risk: FeeRiskLevel | "";
  overdueOnly: boolean;
  excludePlans: boolean;
}
export interface ReminderStudent { studentId: string; name: string; admissionNumber: string; classArm: string; invoices: DebtorDto[] }
export const DEFAULT_REMINDER_FILTERS: ReminderFilters = { search: "", classArm: "", risk: "", overdueOnly: true, excludePlans: true };
export const REMINDER_BATCH_SIZE = 50; // Existing endpoint contract; no client-side money arithmetic.
export const MAX_REMINDER_CAMPAIGN_STUDENTS = 500;

/** Select a student once even when term and supplementary invoices both match.
 * All outstanding invoices remain visible; the server computes the actual reminder balance. */
export function reminderAudience(rows: DebtorDto[], filters: ReminderFilters): ReminderStudent[] {
  const grouped = new Map<string, ReminderStudent>();
  for (const d of rows) {
    if (d.balance <= 0) continue;
    const student = grouped.get(d.studentId) ?? { studentId: d.studentId, name: d.studentName, admissionNumber: d.admissionNumber, classArm: d.classArm, invoices: [] };
    student.invoices.push(d); grouped.set(d.studentId, student);
  }
  const search = filters.search.trim().toLocaleLowerCase();
  return [...grouped.values()].filter((s) =>
    (!filters.excludePlans || !s.invoices.some((i) => i.hasPaymentPlan)) &&
    (filters.classArmId ? s.invoices.some((i) => i.classArmId === filters.classArmId) : !filters.classArm || s.invoices.some((i) => i.classArm === filters.classArm)) &&
    (!filters.risk || s.invoices.some((i) => i.risk.level === filters.risk)) &&
    (!filters.overdueOnly || s.invoices.some((i) => i.status === "OVERDUE")) &&
    (!search || `${s.name} ${s.admissionNumber}`.toLocaleLowerCase().includes(search))
  ).sort((a, b) => a.name.localeCompare(b.name) || a.studentId.localeCompare(b.studentId));
}

export function reminderBatches(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids)]; const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += REMINDER_BATCH_SIZE) batches.push(unique.slice(i, i + REMINDER_BATCH_SIZE));
  return batches;
}

export function validReminderResult(result: SendRemindersResult, attempted: number): boolean {
  // The endpoint queues through the campaign journal and reports queued
  // counts, never delivery (2026-12-18). Reconcile every student exactly
  // once: queued + skipped is the batch, and the reasons sum to skipped --
  // including the no-channel case, which now classifies its skips.
  const reasons = ["NO_BALANCE", "NO_GUARDIAN", "NO_CONTACT", "NOT_FOUND", "ALREADY_QUEUED", "NO_CHANNEL"] as const;
  const counts = [result.queued, result.queuedSends, result.skipped, ...Object.values(result.skippedBy ?? {})];
  return counts.every((n) => Number.isSafeInteger(n) && n >= 0) &&
    result.queued + result.skipped === attempted &&
    reasons.every((k) => k in (result.skippedBy ?? {})) &&
    Object.keys(result.skippedBy).length === reasons.length &&
    Object.values(result.skippedBy).reduce((sum, n) => sum + n, 0) === result.skipped &&
    (result.queued === 0) === (result.campaignId === null) &&
    (result.queued === 0 || result.queuedSends >= result.queued) &&
    typeof result.noChannel === "boolean" &&
    (!result.noChannel || result.queued === 0);
}
