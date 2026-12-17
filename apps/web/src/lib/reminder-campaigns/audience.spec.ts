import { describe, expect, it } from "vitest";
import type { DebtorDto, SendRemindersResult } from "@school-kit/types";
import { DEFAULT_REMINDER_FILTERS as defaults, reminderAudience, reminderBatches, validReminderResult } from "./audience";
const row = (patch: Partial<DebtorDto> = {}): DebtorDto => ({ studentId: "a", invoiceId: "i1", studentName: "Ada Example", admissionNumber: "A1", classArm: "JSS 2 A", classArmId: "arm-jss2-a", classLevel: "JSS 2", totalDue: 5000000, totalPaid: 0, balance: 5000000, status: "OVERDUE", dueDate: "2026-01-01", hasPaymentPlan: false, supplementary: false, risk: { level: "LOW", reasons: [] }, ...patch });
describe("fee reminder audience", () => {
  it("filters by class IDENTITY: two levels with an arm of the same name stay apart", () => {
    const rows = [
      row({ studentId: "j1", invoiceId: "a", classArm: "A", classArmId: "jss1-a", classLevel: "JSS 1" }),
      row({ studentId: "j2", invoiceId: "b", classArm: "A", classArmId: "jss2-a", classLevel: "JSS 2" }),
    ];
    expect(reminderAudience(rows, { ...defaults, classArmId: "jss2-a" }).map((s) => s.studentId)).toEqual(["j2"]);
    // The name filter (the Reminders page's) cannot tell them apart, which is why the assistant uses the ID.
    expect(reminderAudience(rows, { ...defaults, classArm: "A" }).map((s) => s.studentId)).toEqual(["j1", "j2"]);
  });
  it("deduplicates students while retaining separate invoice balances", () => {
    const rows = [row(), row({ invoiceId: "i2", supplementary: true, balance: 70000 })];
    const audience = reminderAudience(rows, defaults); expect(audience).toHaveLength(1);
    expect(audience[0]!.invoices.map((i) => i.balance)).toEqual([5000000, 70000]);
  });
  it("excludes the whole student if any outstanding invoice has a plan", () => {
    const rows = [row(), row({ invoiceId: "i2", hasPaymentPlan: true })];
    expect(reminderAudience(rows, defaults)).toEqual([]);
    expect(reminderAudience(rows, { ...defaults, excludePlans: false })).toHaveLength(1);
  });
  it("uses overdue status, never guesses it from a date", () => {
    const rows = [row({ status: "ISSUED" })]; expect(reminderAudience(rows, defaults)).toEqual([]);
    expect(reminderAudience(rows, { ...defaults, overdueOnly: false })).toHaveLength(1);
  });
  it("searches student names/admission numbers and filters class and risk", () => {
    const rows = [row(), row({ studentId: "b", studentName: "Bello Example", admissionNumber: "B2", classArm: "SS 1", risk: { level: "HIGH", reasons: [] } })];
    expect(reminderAudience(rows, { ...defaults, search: "b2", classArm: "SS 1", risk: "HIGH" }).map((s) => s.studentId)).toEqual(["b"]);
    expect(reminderAudience(rows, { ...defaults, search: "Bello", risk: "LOW" })).toHaveLength(0);
  });
  it("drops zero balances and preserves input data", () => {
    const rows = [row(), row({ studentId: "paid", balance: 0 })]; const before = structuredClone(rows);
    expect(reminderAudience(rows, defaults)).toHaveLength(1); expect(rows).toEqual(before);
  });
  it.each([0, 1, 50, 51, 100, 500])("batches %i unique students in at most 50 each", (n) => {
    const ids = Array.from({ length: n }, (_, i) => `${i}`); const batches = reminderBatches([...ids, ...ids]);
    expect(batches.flat()).toEqual(ids); expect(batches.every((b) => b.length <= 50)).toBe(true);
  });
});
const result: SendRemindersResult = { queued: 1, queuedSends: 2, campaignId: "campaign-1", skipped: 2, skippedBy: { NO_BALANCE: 0, NO_GUARDIAN: 1, NO_CONTACT: 0, NOT_FOUND: 0, ALREADY_QUEUED: 1, NO_CHANNEL: 0 }, noChannel: false };
describe("reminder result reconciliation", () => {
  it("accepts the API's complete student count", () => expect(validReminderResult(result, 3)).toBe(true));
  it.each([
    { ...result, queued: 3 },
    { ...result, skipped: -1 },
    { ...result, queued: 0.5 },
    { ...result, skippedBy: { ...result.skippedBy, NO_GUARDIAN: 0 } },
    { ...result, campaignId: null },
    { ...result, queuedSends: 0 },
    // A pre-2026-12-18 "sent" result must not reconcile as a queue result.
    { sent: 1, skipped: 2, skippedBy: result.skippedBy, noChannel: false } as unknown as SendRemindersResult,
  ])("refuses an unverified result", (r) => expect(validReminderResult(r, 3)).toBe(false));
  it("accepts a classified no-channel result with nothing queued", () => {
    const noChannel: SendRemindersResult = { queued: 0, queuedSends: 0, campaignId: null, skipped: 3, skippedBy: { NO_BALANCE: 0, NO_GUARDIAN: 0, NO_CONTACT: 0, NOT_FOUND: 0, ALREADY_QUEUED: 0, NO_CHANNEL: 3 }, noChannel: true };
    expect(validReminderResult(noChannel, 3)).toBe(true);
  });
});
