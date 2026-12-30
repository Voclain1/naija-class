import { afterAll, describe, expect, it, vi } from "vitest";
import { basePrisma, createPrismaClient, withTenant } from "@school-kit/db";
import { AuthService } from "../auth/auth.service.js";
import { BankTransferParentService } from "../bank-transfers/bank-transfer-parent.service.js";
import { BankTransferStaffService } from "../bank-transfers/bank-transfer-staff.service.js";
import { ConfigService } from "@nestjs/config";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { ReminderCampaignsService } from "../reminder-campaigns/reminder-campaigns.service.js";
import { ReminderSendPort, type SendOutcome } from "../reminder-campaigns/reminder-send.port.js";
import { PaymentPlanService } from "../payments/payment-plan.service.js";
import { PaymentsService } from "../payments/payments.service.js";
import { listPaymentExceptions } from "../payments/payment-exceptions.js";
import { PortalInvoicesService } from "../portal-finance/portal-invoices.service.js";
import { InvoiceGenerationService } from "./invoice-generation.service.js";

// PR #605 phase 7 acceptance: §8 S08/S09 (S09 contract decided by the
// maintainer this round — archived invoices are HIDDEN from ordinary family
// invoice lists, financial/reconciliation history preserved), plus the
// executable-remaining rows D-E06, D-C05, D-F05, D-F06, D-F07, D-F10 and the
// contract rows D-F09 (fail-closed same-transaction audit), D-B06
// (additive-only old-client shapes) and the existing-surface half of D-R12.
// Fictional fixtures only, isolated database.
const TUITION = 15_000_000; // ₦150,000
const reqCtx = { ipAddress: "127.0.0.1" };
let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const r = String(100_000_000 + Math.floor(Math.random() * 899_999_999));
  return `+23494${(phoneCounter % 100).toString().padStart(2, "0")}${r}`;
}
const ctx = (schoolId: string, userId: string) => ({ sessionId: "sess", userId, schoolId });

const featuresStub = { isOnFromStored: () => true, isPlatformDisabled: () => false } as never;
const storageStub = {
  put: vi.fn(async () => undefined),
  delete: vi.fn(async () => undefined),
} as never;
const scannerStub = { scan: vi.fn(async () => ({ verdict: "CLEAN" })) } as never;

describe("Invoice acceptance phase 7 (S08/S09 + remaining rows)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const auth = new AuthService();
  const svc = new InvoiceGenerationService();
  const portal = new PortalInvoicesService();
  const parentTransfers = new BankTransferParentService(featuresStub, storageStub, scannerStub);
  const payments = new PaymentsService(storageStub, {} as never, new PaymentPlanService());
  const staffTransfers = new BankTransferStaffService(payments, storageStub, scannerStub);
  const schoolIds = new Set<string>();
  afterAll(async () => {
    for (const id of schoolIds) await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    await basePrisma.$disconnect();
  });

  async function setup(suffix: string) {
    const signed = await auth.signupOwner({
      schoolName: `P7 ${suffix} ${runId}`, schoolSlug: `p7-${suffix}-${runId}`,
      ownerFirstName: "Bisi", ownerLastName: "Owner",
      ownerEmail: `p7-${suffix}-${runId}@example.test`, ownerPhone: randomPhone(),
      password: "Correct-Horse-9", ndprConsent: true,
    }, { ipAddress: "127.0.0.1", userAgent: null });
    const schoolId = signed.school.id; const ownerId = signed.user.id;
    schoolIds.add(schoolId);
    await basePrisma.school.update({
      where: { id: schoolId },
      data: {
        status: "ACTIVE", onboardingStep: 5,
        directBankTransferEnabled: true,
        featureSwitches: { "direct-bank-transfer": true },
        bankName: "GTBank", bankAccountName: `P7 ${suffix} Ltd`, bankAccountNumber: "0123456789",
      },
    });
    const s = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({ data: { schoolId, label: `2025/2026-${runId}-${suffix}`, startDate: new Date("2025-09-01"), endDate: new Date("2026-07-31") }, select: { id: true } });
      const term = await db.term.create({ data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2025-12-15") }, select: { id: true } });
      const level = await db.classLevel.findFirst({ where: { schoolId }, select: { id: true } });
      if (!level) throw new Error("no class level");
      const arm = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: `Arm-${suffix}-${runId}`, code: `arm-${suffix}-${runId}` }, select: { id: true } });
      const cat = await db.feeCategory.create({ data: { schoolId, name: `Tuition-${suffix}-${runId}`, createdBy: ownerId }, select: { id: true } });
      await db.feeItem.create({ data: { schoolId, categoryId: cat.id, name: "Term Tuition", amount: TUITION, classLevelId: level.id, termId: term.id, createdBy: ownerId } });
      const student = await db.student.create({ data: { schoolId, admissionNumber: `ADM-${suffix}-${runId}`, firstName: "Test", lastName: "Student", dateOfBirth: new Date("2010-01-01"), gender: "MALE" }, select: { id: true } });
      await db.enrollment.create({ data: { schoolId, studentId: student.id, classArmId: arm.id, termId: term.id, academicYearId: year.id, status: "ENROLLED" } });
      const guardian = await db.guardian.create({
        data: { schoolId, firstName: "Ngozi", lastName: "Parent", relationship: "MOTHER", phone: randomPhone(), email: `guardian-${suffix}-${runId}@example.test` },
        select: { id: true },
      });
      await db.studentGuardian.create({ data: { schoolId, studentId: student.id, guardianId: guardian.id, isPrimary: true, canPickup: true } });
      return { academicYearId: year.id, termId: term.id, classLevelId: level.id, classArmId: arm.id, studentId: student.id, guardianId: guardian.id };
    });
    await svc.generateForArm(ctx(schoolId, ownerId), { termId: s.termId, classArmId: s.classArmId }, reqCtx);
    const termInv = await withTenant(schoolId, (db) => db.invoice.findFirstOrThrow({ where: { schoolId, studentId: s.studentId, sequence: 0 } }));
    return { schoolId, ownerId, ...s, termInv };
  }
  type Fx = Awaited<ReturnType<typeof setup>>;
  const guardianCtx = (f: Fx) => ({ sessionId: "gsess", guardianId: f.guardianId, schoolId: f.schoolId });
  const invoiceRow = (f: Fx, id: string) =>
    withTenant(f.schoolId, (db) => db.invoice.findFirst({ where: { schoolId: f.schoolId, id } }));

  // Audit-failure injection: a trigger (migration role, DIRECT_URL — the
  // precedent in __tests__/assistant-governance.spec.ts) that raises on the
  // audit insert for ONE entity id, so the mutation+audit transaction must
  // roll back whole. Always dropped, even on failure.
  async function withAuditFailure<T>(entityId: string, fn: () => Promise<T>): Promise<T> {
    const url = process.env.DIRECT_URL;
    if (!url) throw new Error("DIRECT_URL is required for audit-failure injection");
    const direct = createPrismaClient(url);
    const fnName = `p7_audit_fail_${runId}`;
    try {
      await direct.$executeRawUnsafe(
        `CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'p7 audit failure injection'; END; $$ LANGUAGE plpgsql`,
      );
      await direct.$executeRawUnsafe(
        `CREATE TRIGGER ${fnName}_trg BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.entity_id = '${entityId}') EXECUTE FUNCTION ${fnName}()`,
      );
      return await fn();
    } finally {
      await direct.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fnName}_trg ON audit_logs`).catch(() => undefined);
      await direct.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fnName}()`).catch(() => undefined);
      await direct.$disconnect();
    }
  }

  // ── D-S09: archived hidden from families, history preserved ────────────
  it("D-S09 archived (CANCELLED+archivedAt) absent from family list/current bills; staff history preserved", async () => {
    const f = await setup("s09");
    // Visible while ISSUED.
    let list = await portal.listForStudent(guardianCtx(f), f.studentId);
    expect(list.data.map((i) => i.id)).toContain(f.termInv.id);

    await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Historical record", "127.0.0.1"))
      .toEqual([{ id: f.termInv.id, outcome: "updated" }]);
    const row = await invoiceRow(f, f.termInv.id);
    expect(row).toMatchObject({ status: "CANCELLED" });
    expect(row?.archivedAt).not.toBeNull();

    // Ordinary family list + current bills: absent, nothing outstanding.
    list = await portal.listForStudent(guardianCtx(f), f.studentId);
    expect(list.data.map((i) => i.id)).not.toContain(f.termInv.id);
    expect(list.data.filter((i) => ["ISSUED", "PARTIALLY_PAID", "OVERDUE"].includes(i.status))).toHaveLength(0);
    const staffUnpaid = await svc.findAll(ctx(f.schoolId, f.ownerId), { page: 1, limit: 50, unpaid: "true" });
    expect(staffUnpaid.data.map((i) => i.id)).not.toContain(f.termInv.id);

    // Staff/reconciliation history preserved: default staff list hides
    // archived, archived view + detail still return the full record.
    const staffDefault = await svc.findAll(ctx(f.schoolId, f.ownerId), { page: 1, limit: 50 });
    expect(staffDefault.data.map((i) => i.id)).not.toContain(f.termInv.id);
    const staffArchived = await svc.findAll(ctx(f.schoolId, f.ownerId), { page: 1, limit: 50, archived: "true" });
    expect(staffArchived.data.map((i) => i.id)).toContain(f.termInv.id);
    const detail = await svc.findById(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(detail).toMatchObject({ status: "CANCELLED", totalDue: TUITION });
    expect(detail.archivedAt).not.toBeNull();
    const audit = await withTenant(f.schoolId, (db) =>
      db.auditLog.findMany({ where: { schoolId: f.schoolId, entityId: f.termInv.id }, select: { action: true } }));
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["invoice.cancel", "invoice.archive"]));
  });

  it("D-S09 historical archived paid-then-cancelled shape: invoice hidden, receipt + payment history preserved", async () => {
    const f = await setup("s09b");
    // Pre-#565-shaped fixture (direct rows): money was recorded, then the
    // invoice was cancelled and later archived. The service refuses to
    // archive an invoice with payments today, so this state is constructed
    // as history, exactly as it would exist in a legacy population.
    const payment = await withTenant(f.schoolId, (db) => db.payment.create({
      data: {
        schoolId: f.schoolId, invoiceId: f.termInv.id, studentId: f.studentId,
        amount: TUITION, allocatedKobo: TUITION, method: "CASH", status: "SUCCESS",
        recordedBy: f.ownerId, paidAt: new Date(), receiptNumber: `RCP-P7-${runId}`,
      },
    }));
    await withTenant(f.schoolId, (db) => db.invoice.update({
      where: { id: f.termInv.id },
      data: { status: "CANCELLED", totalPaid: TUITION, archivedAt: new Date() },
    }));

    const list = await portal.listForStudent(guardianCtx(f), f.studentId);
    expect(list.data.map((i) => i.id)).not.toContain(f.termInv.id);
    // Financial history is NOT erased for the family: the receipt survives
    // in historicalReceipts even though the invoice itself is hidden.
    expect(list.historicalReceipts?.map((r) => r.paymentId)).toContain(payment.id);

    const detail = await svc.findById(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(detail).toMatchObject({ status: "CANCELLED", totalPaid: TUITION });
    expect(detail.archivedAt).not.toBeNull();
    const paymentsAfter = await withTenant(f.schoolId, (db) =>
      db.payment.findMany({ where: { schoolId: f.schoolId, invoiceId: f.termInv.id } }));
    expect(paymentsAfter).toHaveLength(1);
    expect(paymentsAfter[0]).toMatchObject({ id: payment.id, amount: TUITION, status: "SUCCESS" });
  });

  // ── D-S08: cross-tenant transfer claim ─────────────────────────────────
  it("D-S08 guardian of School A cannot page/checkout/claim/read School B transfer rows", async () => {
    const a = await setup("s08a");
    const b = await setup("s08b");
    const scopeA = parentTransfers.guardianScope(a.schoolId, a.guardianId);
    const scopeB = parentTransfers.guardianScope(b.schoolId, b.guardianId);

    // Legitimate School B checkout + claim exist first.
    const checkoutB = await parentTransfers.createCheckoutFor(scopeB, b.studentId, b.termInv.id, null, reqCtx);
    const submitted = await parentTransfers.submitClaimFor(scopeB, checkoutB.id, {
      amountKobo: TUITION, payerName: "Ngozi Parent", transferredAt: new Date().toISOString(),
    }, undefined, `p7-s08-${runId}`, reqCtx);
    expect(submitted.claim.status).toBe("PENDING");

    // Every cross-tenant attempt is a 404-shaped NotFound, no data leak.
    await expect(parentTransfers.pageFor(scopeA, b.studentId, b.termInv.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(parentTransfers.createCheckoutFor(scopeA, b.studentId, b.termInv.id, null, reqCtx)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(parentTransfers.submitClaimFor(scopeA, checkoutB.id, {
      amountKobo: TUITION, payerName: "Intruder", transferredAt: new Date().toISOString(),
    }, undefined, `p7-s08-x-${runId}`, reqCtx)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(parentTransfers.getClaimFor(scopeA, submitted.claim.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(parentTransfers.resubmitFor(scopeA, submitted.claim.id, {
      amountKobo: TUITION, payerName: "Intruder", transferredAt: new Date().toISOString(),
    }, undefined, `p7-s08-y-${runId}`, reqCtx)).rejects.toMatchObject({ code: "NOT_FOUND" });

    // No state changed in either tenant: B still has exactly one claim,
    // still PENDING, invoice untouched; A gained no checkout/claim rows.
    const claimsB = await withTenant(b.schoolId, (db) => db.bankTransferClaim.findMany({ where: { schoolId: b.schoolId } }));
    expect(claimsB).toHaveLength(1);
    expect(claimsB[0]).toMatchObject({ id: submitted.claim.id, status: "PENDING" });
    expect(await invoiceRow(b, b.termInv.id)).toMatchObject({ status: "ISSUED", totalPaid: 0 });
    const rowsA = await withTenant(a.schoolId, async (db) => ({
      checkouts: await db.bankTransferCheckout.count({ where: { schoolId: a.schoolId } }),
      claims: await db.bankTransferClaim.count({ where: { schoolId: a.schoolId } }),
    }));
    expect(rowsA).toEqual({ checkouts: 0, claims: 0 });
  });

  it("D-S08 staff of School A cannot list or approve School B claims", async () => {
    const a = await setup("s08c");
    const b = await setup("s08d");
    const scopeB = parentTransfers.guardianScope(b.schoolId, b.guardianId);
    const checkoutB = await parentTransfers.createCheckoutFor(scopeB, b.studentId, b.termInv.id, null, reqCtx);
    const submitted = await parentTransfers.submitClaimFor(scopeB, checkoutB.id, {
      amountKobo: TUITION, payerName: "Ngozi Parent", transferredAt: new Date().toISOString(),
    }, undefined, `p7-s08s-${runId}`, reqCtx);

    const listA = await staffTransfers.list(ctx(a.schoolId, a.ownerId), { page: 1, limit: 50, invoiceId: b.termInv.id });
    expect(listA.total).toBe(0);
    expect(listA.data).toHaveLength(0);
    await expect(staffTransfers.approve(ctx(a.schoolId, a.ownerId), submitted.claim.id, {
      verifiedAmountKobo: TUITION, bankCreditedAt: new Date().toISOString(),
    } as never, reqCtx)).rejects.toThrow();

    const claimB = await withTenant(b.schoolId, (db) => db.bankTransferClaim.findUnique({ where: { id: submitted.claim.id } }));
    expect(claimB?.status).toBe("PENDING");
    expect(await invoiceRow(b, b.termInv.id)).toMatchObject({ status: "ISSUED", totalPaid: 0 });
    const paymentsB = await withTenant(b.schoolId, (db) => db.payment.count({ where: { schoolId: b.schoolId } }));
    expect(paymentsB).toBe(0);
  });

  // ── D-E06 / D-F06: reminders ───────────────────────────────────────────
  // Since 2026-12-18 the legacy endpoint queues through the campaign
  // journal; these rows drive queue + worker with a fake provider port.
  class FakeReminderPort extends ReminderSendPort {
    emails: string[] = [];
    outcome: () => SendOutcome = () => ({ status: "ACCEPTED", providerRef: "em_1" });
    emailConfigured() { return true; }
    smsConfigured() { return false; }
    async enabledChannels() { return { email: true, sms: false, push: false }; }
    async sendEmail(p: { to: string }) { this.emails.push(p.to); return this.outcome(); }
    async sendSms(): Promise<SendOutcome> { return { status: "REJECTED", reason: "SMS_NOT_CONFIGURED" }; }
    async pushOrSms() { return "NONE" as const; }
  }
  function remindersWith(port: FakeReminderPort) {
    const campaigns = new ReminderCampaignsService(
      new FeatureSwitchesService(new ConfigService({})), port,
    );
    campaigns.autoRun = false;
    return campaigns;
  }

  it("D-E06 reminder queued and sent while payable, suppressed after cancel (and after archive)", async () => {
    const f = await setup("e06");
    const port = new FakeReminderPort();
    const campaigns = remindersWith(port);
    const before = await campaigns.queueLegacyReminders(ctx(f.schoolId, f.ownerId), { termId: f.termId, studentIds: [f.studentId] }, null);
    expect(before).toMatchObject({ queued: 1, skipped: 0 });
    expect(port.emails).toHaveLength(0); // queued, not sent inline
    await campaigns.processCampaign(f.schoolId, before.campaignId!);
    expect(port.emails).toHaveLength(1);

    await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const afterCancel = await campaigns.queueLegacyReminders(ctx(f.schoolId, f.ownerId), { termId: f.termId, studentIds: [f.studentId] }, null);
    expect(afterCancel.queued).toBe(0);
    expect(afterCancel.skippedBy.NO_BALANCE).toBe(1);
    expect(port.emails).toHaveLength(1);

    await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Historical record", "127.0.0.1");
    const afterArchive = await campaigns.queueLegacyReminders(ctx(f.schoolId, f.ownerId), { termId: f.termId, studentIds: [f.studentId] }, null);
    expect(afterArchive.queued).toBe(0);
    expect(port.emails).toHaveLength(1);
  });

  it("D-F06 reminder channel failure: journalled FAILED, invoice state untouched, re-queue succeeds", async () => {
    const f = await setup("f06");
    const port = new FakeReminderPort();
    port.outcome = () => ({ status: "REJECTED", reason: "PROVIDER_REFUSED" });
    const campaigns = remindersWith(port);
    const queued = await campaigns.queueLegacyReminders(
      ctx(f.schoolId, f.ownerId), { termId: f.termId, studentIds: [f.studentId] }, null);
    expect(queued.queued).toBe(1);
    await campaigns.processCampaign(f.schoolId, queued.campaignId!);
    const failed = await campaigns.getCampaign(ctx(f.schoolId, f.ownerId), queued.campaignId!);
    expect(failed.counts.FAILED).toBe(1);
    expect(await invoiceRow(f, f.termInv.id)).toMatchObject({ status: "ISSUED", totalPaid: 0, totalDue: TUITION });

    // A FAILED send went nowhere, so it does not dedupe-block a fresh queue;
    // a cancelled invoice is still suppressed even if the channel recovers.
    port.outcome = () => ({ status: "ACCEPTED", providerRef: "em_2" });
    const retried = await campaigns.queueLegacyReminders(
      ctx(f.schoolId, f.ownerId), { termId: f.termId, studentIds: [f.studentId] }, null);
    expect(retried.queued).toBe(1);
    await campaigns.processCampaign(f.schoolId, retried.campaignId!);
    expect(port.emails).toHaveLength(2);
    await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const afterCancel = await campaigns.queueLegacyReminders(
      ctx(f.schoolId, f.ownerId), { termId: f.termId, studentIds: [f.studentId] }, null);
    expect(afterCancel.queued).toBe(0);
    expect(port.emails).toHaveLength(2);
  });

  // ── D-C05: archive vs webhook ──────────────────────────────────────────
  async function pendingPaystackPayment(f: Fx, amount = TUITION) {
    return withTenant(f.schoolId, (db) => db.payment.create({
      data: {
        schoolId: f.schoolId, invoiceId: f.termInv.id, studentId: f.studentId,
        amount, method: "PAYSTACK", status: "PENDING", recordedBy: f.ownerId,
      },
    }));
  }
  const chargeSuccess = (f: Fx, paymentId: string, amount = TUITION) => ({
    event: "charge.success",
    data: {
      reference: `PSK-${f.schoolId}-${paymentId}`,
      amount, currency: "NGN", paid_at: new Date().toISOString(),
    },
  }) as never;

  it("D-C05 late webhook on archived invoice: allocated 0, stays archived, money held in reconciliation", async () => {
    const f = await setup("c05a");
    await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Historical record", "127.0.0.1");
    // In-flight checkout's payment row surfaces after the archive (fixture).
    const payment = await pendingPaystackPayment(f);
    await payments.handleWebhook(chargeSuccess(f, payment.id));

    const row = await invoiceRow(f, f.termInv.id);
    expect(row).toMatchObject({ status: "CANCELLED", totalPaid: 0 });
    expect(row?.archivedAt).not.toBeNull();
    const settled = await withTenant(f.schoolId, (db) => db.payment.findUnique({ where: { id: payment.id } }));
    expect(settled).toMatchObject({ status: "SUCCESS", allocatedKobo: 0, amount: TUITION });
    const exceptions = await listPaymentExceptions(f.schoolId, f.termInv.id);
    expect(JSON.stringify(exceptions)).toContain("CLOSED_INVOICE");
  });

  it("D-C05 concurrent archive + webhook: never archived-and-allocated; exactly one safe outcome", async () => {
    const f = await setup("c05b");
    await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const payment = await pendingPaystackPayment(f);
    const [archive] = await Promise.all([
      svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Historical record", "127.0.0.1"),
      payments.handleWebhook(chargeSuccess(f, payment.id)),
    ]);
    const row = await invoiceRow(f, f.termInv.id);
    const settled = await withTenant(f.schoolId, (db) => db.payment.findUnique({ where: { id: payment.id } }));
    // A payment row exists, so archive must refuse; the webhook must hold
    // the money unapplied against the closed invoice. Either way the
    // invoice is never both archived and credited.
    expect(archive).toEqual([{ id: f.termInv.id, outcome: "financial_dependencies" }]);
    expect(row).toMatchObject({ status: "CANCELLED", totalPaid: 0, archivedAt: null });
    expect(settled).toMatchObject({ status: "SUCCESS", allocatedKobo: 0 });
    const exceptions = await listPaymentExceptions(f.schoolId, f.termInv.id);
    expect(JSON.stringify(exceptions)).toContain("CLOSED_INVOICE");
  });

  // ── D-F05 / D-F09 / D-F10: same-transaction audit, fail-closed ────────
  it("D-F05 delete-draft is atomic with its audit row; audit failure rolls the delete back", async () => {
    const f = await setup("f05");
    const draft = await withTenant(f.schoolId, (db) => db.invoice.create({
      data: {
        schoolId: f.schoolId, studentId: f.studentId, termId: f.termId, academicYearId: f.academicYearId,
        classArmId: f.classArmId, sequence: 7, status: "DRAFT", items: [],
        totalAmount: TUITION, totalDiscount: 0, totalDue: TUITION, totalPaid: 0,
      },
    }));
    await expect(withAuditFailure(draft.id, () =>
      svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [draft.id], "delete-draft", "Remove draft bill", "127.0.0.1"),
    )).rejects.toThrow();
    // Rolled back whole: draft still exists, no audit row.
    expect(await invoiceRow(f, draft.id)).not.toBeNull();
    let audits = await withTenant(f.schoolId, (db) =>
      db.auditLog.findMany({ where: { schoolId: f.schoolId, entityId: draft.id, action: "invoice.delete-draft" } }));
    expect(audits).toHaveLength(0);

    // Clean retry: hard delete + surviving audit tombstone referencing the id.
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [draft.id], "delete-draft", "Remove draft bill", "127.0.0.1"))
      .toEqual([{ id: draft.id, outcome: "updated" }]);
    expect(await invoiceRow(f, draft.id)).toBeNull();
    audits = await withTenant(f.schoolId, (db) =>
      db.auditLog.findMany({ where: { schoolId: f.schoolId, entityId: draft.id, action: "invoice.delete-draft" } }));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.userId).toBe(f.ownerId);
  });

  it("D-F09/D-F10 audit-write failure mid-cancel rolls back (fail-closed); retry cancels exactly once", async () => {
    const f = await setup("f09");
    await expect(withAuditFailure(f.termInv.id, () =>
      svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx),
    )).rejects.toThrow();
    // No partial cancel: still ISSUED/payable, no cancel audit row.
    expect(await invoiceRow(f, f.termInv.id)).toMatchObject({ status: "ISSUED", totalPaid: 0 });
    let audits = await withTenant(f.schoolId, (db) =>
      db.auditLog.findMany({ where: { schoolId: f.schoolId, entityId: f.termInv.id, action: "invoice.cancel" } }));
    expect(audits).toHaveLength(0);

    const cancelled = await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    expect(cancelled.status).toBe("CANCELLED");
    audits = await withTenant(f.schoolId, (db) =>
      db.auditLog.findMany({ where: { schoolId: f.schoolId, entityId: f.termInv.id, action: "invoice.cancel" } }));
    expect(audits).toHaveLength(1);
  });

  it("D-F07 bulk archive partial failure: per-ID rollback, restore of archived, retry of failed", async () => {
    const a = await setup("f07a");
    const b = await setup("f07b");
    // Two cancelled invoices in school A (term + a second student-less draft
    // is not archivable, so use school B's invoice via its own bulk call for
    // the partial-failure shape) — here: bulk in A with one audit-poisoned id.
    await svc.cancel(ctx(a.schoolId, a.ownerId), a.termInv.id, reqCtx);
    const second = await withTenant(a.schoolId, (db) => db.invoice.create({
      data: {
        schoolId: a.schoolId, studentId: a.studentId, termId: a.termId, academicYearId: a.academicYearId,
        classArmId: a.classArmId, sequence: 3, status: "CANCELLED", items: [],
        totalAmount: TUITION, totalDiscount: 0, totalDue: TUITION, totalPaid: 0,
        issuedAt: new Date(), issuedBy: a.ownerId,
      },
    }));
    await expect(withAuditFailure(second.id, () =>
      svc.manageLifecycle(ctx(a.schoolId, a.ownerId), [a.termInv.id, second.id], "archive", "Bulk tidy records", "127.0.0.1"),
    )).rejects.toThrow();
    // Per-ID transactions: the first archived, the poisoned one rolled back.
    expect((await invoiceRow(a, a.termInv.id))?.archivedAt).not.toBeNull();
    expect((await invoiceRow(a, second.id))?.archivedAt).toBeNull();

    // Restore after partial failure returns the archived one to CANCELLED;
    // restoring the never-archived one is a reported no-op, not an error.
    expect(await svc.manageLifecycle(ctx(a.schoolId, a.ownerId), [a.termInv.id, second.id], "restore", "Needed for review", "127.0.0.1"))
      .toEqual([
        { id: a.termInv.id, outcome: "updated" },
        { id: second.id, outcome: "not_archived" },
      ]);
    expect(await invoiceRow(a, a.termInv.id)).toMatchObject({ status: "CANCELLED", archivedAt: null });

    // Retry of the failed archive now succeeds; school B untouched throughout.
    expect(await svc.manageLifecycle(ctx(a.schoolId, a.ownerId), [second.id], "archive", "Bulk tidy records", "127.0.0.1"))
      .toEqual([{ id: second.id, outcome: "updated" }]);
    expect(await invoiceRow(b, b.termInv.id)).toMatchObject({ status: "ISSUED", archivedAt: null });
  });

  // ── D-B06: additive-only shapes for old clients ────────────────────────
  it("D-B06 portal DTO shape unchanged; staff DTO is a superset; empty-body regenerate still works", async () => {
    const f = await setup("b06");
    const list = await portal.listForStudent(guardianCtx(f), f.studentId);
    const portalDto = list.data.find((i) => i.id === f.termInv.id)!;
    // Exact pre-#605 portal key set (plus the v1.2 receipts fields that
    // predate #605): no lineage, no HISTORY kind, no archivedAt leak.
    expect(Object.keys(portalDto).sort()).toEqual([
      "createdAt", "dueDate", "id", "installments", "issuedAt", "items",
      "pendingBankTransferClaims", "receipts", "status", "studentId",
      "supplementary", "term", "totalAmount", "totalDiscount", "totalDue",
      "totalPaid", "updatedAt",
    ].filter((k) => k !== "installments" || "installments" in portalDto).sort());
    expect(portalDto).not.toHaveProperty("archivedAt");
    expect(portalDto).not.toHaveProperty("kind");
    expect(portalDto).not.toHaveProperty("replacesInvoiceId");

    const staff = await svc.findById(ctx(f.schoolId, f.ownerId), f.termInv.id);
    for (const key of ["id", "schoolId", "studentId", "termId", "status", "sequence", "items", "totalDue", "totalPaid", "dueDate", "issuedAt", "createdAt", "updatedAt"]) {
      expect(staff).toHaveProperty(key);
    }
    // New fields are additive only.
    expect(staff).toMatchObject({ kind: "TERM", isHistorical: false, archivedAt: null, replacesInvoiceId: null, replacementInvoiceId: null });

    await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const replacement = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    expect(replacement).toMatchObject({ status: "ISSUED", sequence: 0, kind: "TERM" });
  });

  // ── D-R12 existing surface: reconciliation survives archive/delete ────
  it("D-R12 reconciliation history remains readable after bulk archive + draft delete", async () => {
    const f = await setup("r12");
    await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const payment = await pendingPaystackPayment(f);
    await payments.handleWebhook(chargeSuccess(f, payment.id));
    const before = await listPaymentExceptions(f.schoolId, f.termInv.id);
    expect(JSON.stringify(before)).toContain("CLOSED_INVOICE");

    // Archive is refused while the exception is OPEN / payment exists —
    // reconciliation history cannot be tidied away under an open item.
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Bulk tidy records", "127.0.0.1"))
      .toEqual([{ id: f.termInv.id, outcome: "financial_dependencies" }]);

    const draft = await withTenant(f.schoolId, (db) => db.invoice.create({
      data: {
        schoolId: f.schoolId, studentId: f.studentId, termId: f.termId, academicYearId: f.academicYearId,
        classArmId: f.classArmId, sequence: 9, status: "DRAFT", items: [],
        totalAmount: TUITION, totalDiscount: 0, totalDue: TUITION, totalPaid: 0,
      },
    }));
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [draft.id], "delete-draft", "Remove draft bill", "127.0.0.1"))
      .toEqual([{ id: draft.id, outcome: "updated" }]);

    const after = await listPaymentExceptions(f.schoolId, f.termInv.id);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    const staffPayments = await payments.findAll(ctx(f.schoolId, f.ownerId), { page: 1, limit: 50 } as never);
    expect(staffPayments.data.map((p) => p.id)).toContain(payment.id);
  });
});
