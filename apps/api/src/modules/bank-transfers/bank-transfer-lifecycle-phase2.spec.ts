import { randomUUID } from "node:crypto";

import { Global, INestApplication, Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { APP_FILTER } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { createGuardianSession } from "../../common/auth/guardian-sessions.js";
import * as password from "../../common/auth/password.js";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider.js";
import { createSession } from "../../common/auth/sessions.js";
import { HttpExceptionFilter } from "../../common/http-exception.filter.js";
import { PaystackService } from "../../common/paystack/paystack.service.js";
import { StorageModule } from "../../common/storage/storage.module.js";
import { BankTransferParentService } from "./bank-transfer-parent.service.js";
import { DashboardModule } from "../dashboard/dashboard.module.js";
import { FinanceModule } from "../finance/finance.module.js";
import { InvoiceGenerationService } from "../invoices/invoice-generation.service.js";
import { EventNotifierService } from "../notifications/event-notifier.service.js";
import { PaymentsService } from "../payments/payments.service.js";
import { UnappliedFundsService } from "../payments/unapplied-funds.service.js";
import { PaymentPlanService } from "../payments/payment-plan.service.js";
import { PortalFinanceModule } from "../portal-finance/portal-finance.module.js";
import { SchoolsModule } from "../schools/schools.module.js";
import { BankTransfersModule } from "./bank-transfers.module.js";

// PR #605 phase 2 — C6 money reaching dead invoices (submit guard, cancel-time
// checkout expiry, approve-with-target, re-point, unapplied notification) and
// the §6 reapplyUnappliedFunds primitive (P2-RP-*). Harness copied from
// bank-transfers.spec.ts: real DB, real RLS, real HTTP stack; only Redis and
// the Paystack gateway are stubbed. The ₦145,000 figure is the fictional
// incident fixture, consistent with the branch's existing test.

const mockRedis = {
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn().mockResolvedValue("OK"),
  del: vi.fn().mockResolvedValue(1),
};
@Global()
@Module({ providers: [{ provide: REDIS_AUTH_CLIENT, useValue: mockRedis }], exports: [REDIS_AUTH_CLIENT] })
class MockRedisAuthModule {}

const paystackStub = {
  verifyTransaction: vi.fn(),
  initializeTransaction: vi.fn(),
};

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", Buffer.alloc(13, 1)), chunk("IDAT", Buffer.alloc(32, 2)), chunk("IEND", Buffer.alloc(0))]);

const runId = Math.random().toString(36).slice(2, 8);
const PASSWORD = "Correct-Horse-9";
const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };
const AMOUNT = 14_500_000; // ₦145,000 — the fictional incident figure

describe("Bank transfer lifecycle phase 2 (C6 / §6 primitive)", () => {
  let app: INestApplication;
  let payments: PaymentsService;
  const schools = new Set<string>();
  const invGen = new InvoiceGenerationService();

  interface Fx {
    schoolId: string;
    ownerId: string;
    owner: string;
    bursar: string;
    teacher: string;
    bursarId: string;
    guardianId: string;
    parent: string;
    studentId: string;
    termId: string;
    yearId: string;
  }
  let n = 0;

  async function setupSchool(opts: { enabled?: boolean; feature?: boolean; bank?: boolean } = {}): Promise<Fx> {
    n += 1;
    const tag = `${runId}${n}`;
    const school = await basePrisma.school.create({
      data: {
        name: `BT2 School ${tag}`,
        slug: `bt2-${tag}`,
        status: "ACTIVE",
        directBankTransferEnabled: opts.enabled ?? true,
        featureSwitches: { "direct-bank-transfer": opts.feature ?? true },
        ...(opts.bank === false ? {} : { bankName: "GTBank", bankAccountName: `BT2 School ${tag} Ltd`, bankAccountNumber: "0123456789" }),
      },
      select: { id: true },
    });
    const schoolId = school.id;
    schools.add(schoolId);
    const hash = await password.hashPassword(PASSWORD);
    const roles = await basePrisma.role.findMany({ where: { schoolId: null, isSystem: true } });
    const roleId = (key: string) => roles.find((r) => r.key === key)!.id;
    const fx = await withTenant(schoolId, async (db) => {
      const mk = async (key: string, first: string) => {
        const u = await db.user.create({
          data: { schoolId, email: `${key}-${tag}@example.test`, firstName: first, lastName: "Staff", passwordHash: hash },
          select: { id: true },
        });
        await db.userRole.create({ data: { userId: u.id, roleId: roleId(key) } });
        return u.id;
      };
      const ownerId = await mk("owner", "Ola");
      const bursarId = await mk("bursar", "Bola");
      const teacherId = await mk("teacher", "Tunde");
      const year = await db.academicYear.create({
        data: { schoolId, label: `2026/2027-${tag}`, startDate: new Date("2026-09-01"), endDate: new Date("2027-07-31") },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15") },
        select: { id: true },
      });
      const student = await db.student.create({
        data: { schoolId, admissionNumber: `ADM-${tag}`, firstName: "Ada", lastName: "Obi", dateOfBirth: new Date("2015-01-01"), gender: "FEMALE" },
        select: { id: true },
      });
      const g = await db.guardian.create({
        data: { schoolId, firstName: "Ngozi", lastName: "Obi", relationship: "MOTHER", phone: `+23480${tag.slice(-6).padStart(6, "1")}11` },
        select: { id: true },
      });
      await db.studentGuardian.create({ data: { schoolId, studentId: student.id, guardianId: g.id, isPrimary: true, canPickup: true } });
      return { ownerId, bursarId, teacherId, studentId: student.id, guardianId: g.id, termId: term.id, yearId: year.id };
    });
    const tok = async (uid: string) => (await createSession(schoolId, uid, reqCtx)).rawToken;
    return {
      schoolId,
      ownerId: fx.ownerId,
      bursarId: fx.bursarId,
      owner: await tok(fx.ownerId),
      bursar: await tok(fx.bursarId),
      teacher: await tok(fx.teacherId),
      guardianId: fx.guardianId,
      parent: (await createGuardianSession(schoolId, fx.guardianId, reqCtx)).rawToken,
      studentId: fx.studentId,
      termId: fx.termId,
      yearId: fx.yearId,
    };
  }

  async function makeInvoice(fx: Fx, totalDue: number, extra: { installments?: number[] } = {}): Promise<{ invoiceId: string; installmentIds: string[] }> {
    return withTenant(fx.schoolId, async (db) => {
      let termId = fx.termId;
      let yearId = fx.yearId;
      if (await db.invoice.count({ where: { schoolId: fx.schoolId } })) {
        n += 1;
        const y = await db.academicYear.create({
          data: { schoolId: fx.schoolId, label: `Y${runId}${n}`, startDate: new Date("2020-09-01"), endDate: new Date("2021-07-31") },
          select: { id: true },
        });
        const t = await db.term.create({
          data: { schoolId: fx.schoolId, academicYearId: y.id, sequence: 1, name: "T", startDate: new Date("2020-09-01"), endDate: new Date("2020-12-15") },
          select: { id: true },
        });
        termId = t.id;
        yearId = y.id;
      }
      const inv = await db.invoice.create({
        data: {
          schoolId: fx.schoolId, studentId: fx.studentId, termId, academicYearId: yearId,
          status: "ISSUED", items: [], totalAmount: totalDue, totalDiscount: 0, totalDue, totalPaid: 0, issuedAt: new Date(),
        },
        select: { id: true },
      });
      let installmentIds: string[] = [];
      if (extra.installments) {
        const plan = await db.paymentPlan.create({
          data: {
            schoolId: fx.schoolId, invoiceId: inv.id, name: "Two parts", createdBy: fx.ownerId,
            installments: { create: extra.installments.map((amount, i) => ({ schoolId: fx.schoolId, amount, dueDate: new Date(`2026-1${i}-01`) })) },
          },
          select: { installments: { orderBy: { dueDate: "asc" }, select: { id: true } } },
        });
        installmentIds = plan.installments.map((i) => i.id);
      }
      return { invoiceId: inv.id, installmentIds };
    });
  }

  /** A term invoice that can be regenerated: arm + enrolment + fee setup, then generate. */
  async function makeRegenerableInvoice(fx: Fx, feeAmount: number): Promise<string> {
    // Every call mints its own class level: the code jss1-${runId}${n} must
    // be unique per call or the second call in one test hits
    // class_levels_school_id_code_key (C6-09's re-point pair). It must ALSO
    // mint its own term once this student already has an enrolment in
    // fx.termId, or the second call hits
    // enrollments_school_id_student_id_term_id_key (one enrolment row per
    // student+term) — C6-09 calls this three times for one student.
    n += 1;
    const { classArmId, termId } = await withTenant(fx.schoolId, async (db) => {
      let termId = fx.termId;
      let yearId = fx.yearId;
      if (await db.enrollment.count({ where: { schoolId: fx.schoolId, studentId: fx.studentId, termId: fx.termId } })) {
        const y = await db.academicYear.create({
          data: { schoolId: fx.schoolId, label: `Y${runId}${n}`, startDate: new Date("2020-09-01"), endDate: new Date("2021-07-31") },
          select: { id: true },
        });
        const t = await db.term.create({
          data: { schoolId: fx.schoolId, academicYearId: y.id, sequence: 1, name: "T", startDate: new Date("2020-09-01"), endDate: new Date("2020-12-15") },
          select: { id: true },
        });
        termId = t.id;
        yearId = y.id;
      }
      const level = await db.classLevel.create({
        data: { schoolId: fx.schoolId, name: "JSS 1", code: `jss1-${runId}${n}`, stage: "JSS", orderIndex: 1 },
        select: { id: true },
      });
      const arm = await db.classArm.create({
        data: { schoolId: fx.schoolId, classLevelId: level.id, name: `Arm-${runId}${n}`, code: `arm-${runId}${n}` },
        select: { id: true },
      });
      await db.enrollment.create({
        data: { schoolId: fx.schoolId, studentId: fx.studentId, classArmId: arm.id, termId, academicYearId: yearId, status: "ENROLLED" },
      });
      const cat = await db.feeCategory.create({ data: { schoolId: fx.schoolId, name: `Tuition-${runId}${n}`, createdBy: fx.ownerId }, select: { id: true } });
      await db.feeItem.create({
        data: { schoolId: fx.schoolId, categoryId: cat.id, name: "Term Tuition", amount: feeAmount, classLevelId: level.id, termId, createdBy: fx.ownerId },
        select: { id: true },
      });
      return { classArmId: arm.id, termId };
    });
    const staffCtx = { sessionId: "sess", userId: fx.ownerId, schoolId: fx.schoolId };
    const result = await invGen.generateForArm(staffCtx, { termId, classArmId }, reqCtx);
    expect(result.created).toBe(1);
    return result.invoices[0]!.id;
  }

  async function cancelInvoice(fx: Fx, invoiceId: string) {
    return invGen.cancel({ sessionId: "sess", userId: fx.ownerId, schoolId: fx.schoolId }, invoiceId, reqCtx);
  }

  async function regenerateInvoice(fx: Fx, invoiceId: string) {
    return invGen.regenerateCancelled({ sessionId: "sess", userId: fx.ownerId, schoolId: fx.schoolId }, invoiceId, reqCtx);
  }

  const inv = (fx: Fx, invoiceId: string) =>
    withTenant(fx.schoolId, (db) => db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { status: true, totalPaid: true, totalDue: true } }));

  const P = (path: string) => `/api/v1/portal${path}`;
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  async function checkout(fx: Fx, invoiceId: string, installmentId?: string, token = fx.parent) {
    return request(app.getHttpServer())
      .post(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer/checkouts`))
      .set(auth(token))
      .send(installmentId ? { installmentId } : {});
  }
  function submit(
    token: string,
    checkoutId: string,
    f: { amountKobo: number; payerName?: string; transferredAt?: string; bankReference?: string },
    o: { key?: string | null; file?: { buf: Buffer; name?: string; type?: string }; paidToPreviousAccount?: boolean } = {},
    path = `/bank-transfer/checkouts/${checkoutId}/claims`,
  ) {
    let r = request(app.getHttpServer()).post(P(path)).set(auth(token));
    const key = o.key === undefined ? randomUUID() : o.key;
    if (key) r = r.set("Idempotency-Key", key);
    r = r
      .field("amountKobo", String(f.amountKobo))
      .field("payerName", f.payerName ?? "Ngozi Obi")
      .field("transferredAt", f.transferredAt ?? new Date(Date.now() - 3_600_000).toISOString());
    if (f.bankReference) r = r.field("bankReference", f.bankReference);
    if (o.paidToPreviousAccount) r = r.field("paidToPreviousAccount", "true");
    if (o.file) r = r.attach("proof", o.file.buf, { filename: o.file.name ?? "proof.png", contentType: o.file.type ?? "image/png" });
    return r;
  }
  const S = (path = "") => `/api/v1/finance/bank-transfers${path}`;
  const approve = (token: string, id: string, body: Record<string, unknown>) =>
    request(app.getHttpServer()).post(S(`/${id}/approve`)).set(auth(token)).send(body);
  const reject = (token: string, id: string, body: Record<string, unknown>) =>
    request(app.getHttpServer()).post(S(`/${id}/reject`)).set(auth(token)).send(body);
  const repoint = (token: string, id: string, body: Record<string, unknown>) =>
    request(app.getHttpServer()).post(S(`/${id}/repoint`)).set(auth(token)).send(body);
  let txn = 0;
  const approveBody = (verified: number, extra: Record<string, unknown> = {}) => ({
    verifiedAmountKobo: verified,
    bankTransactionId: `NIP2026${runId}${(txn += 1)}`.toUpperCase(),
    bankCreditedAt: new Date(Date.now() - 1_800_000).toISOString(),
    ...extra,
  });
  async function pendingClaim(fx: Fx, invoiceId: string, amountKobo: number, installmentId?: string, bankReference?: string) {
    const co = await checkout(fx, invoiceId, installmentId);
    expect(co.status).toBe(201);
    const cl = await submit(fx.parent, co.body.id, { amountKobo, bankReference }, { file: { buf: PNG } });
    expect(cl.status).toBe(201);
    return { checkoutId: co.body.id as string, claimId: cl.body.id as string };
  }
  async function claimRow(fx: Fx, claimId: string) {
    return withTenant(fx.schoolId, (db) =>
      db.bankTransferClaim.findUniqueOrThrow({ where: { id: claimId } }),
    );
  }
  async function paymentRow(fx: Fx, paymentId: string) {
    return withTenant(fx.schoolId, (db) =>
      db.payment.findUniqueOrThrow({ where: { id: paymentId } }),
    );
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), MockRedisAuthModule, StorageModule, BankTransfersModule, SchoolsModule, FinanceModule, PortalFinanceModule, DashboardModule],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    })
      .overrideProvider(PaystackService)
      .useValue(paystackStub)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api/v1");
    await app.init();
    payments = app.get(PaymentsService);
  });

  afterAll(async () => {
    await app.close();
    for (const id of schools) {
      await withTenant(id, async (db) => {
        await db.$executeRawUnsafe(`UPDATE bank_transfer_claims SET resubmission_of = NULL WHERE school_id = '${id}'`);
        await db.$executeRawUnsafe(`DELETE FROM bank_transfer_claims WHERE school_id = '${id}'`);
        await db.$executeRawUnsafe(`DELETE FROM bank_transfer_checkouts WHERE school_id = '${id}'`);
        await db.$executeRawUnsafe(`DELETE FROM public_payment_links WHERE school_id = '${id}'`);
      }).catch(() => undefined);
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  // ─── C6 ───────────────────────────────────────────────────────────────────

  describe("C6 — money reaching dead invoices", () => {
    it("P2-C6-01: fresh claim after cancel on a pre-cancel checkout → 409, no claim row", async () => {
      const fx = await setupSchool();
      const { invoiceId } = await makeInvoice(fx, AMOUNT);
      const co = await checkout(fx, invoiceId);
      expect(co.status).toBe(201);
      await cancelInvoice(fx, invoiceId);
      const cl = await submit(fx.parent, co.body.id, { amountKobo: AMOUNT }, { file: { buf: PNG } });
      expect(cl.status).toBe(409);
      expect(cl.body.error.code).toBe("BANK_TRANSFER_INVOICE_CANCELLED");
      const rows = await withTenant(fx.schoolId, (db) => db.bankTransferClaim.count({ where: { schoolId: fx.schoolId } }));
      expect(rows).toBe(0);
    });

    it("P2-C6-02: cancel expires open checkouts; checkouts with a PENDING claim are untouched", async () => {
      const fx = await setupSchool();
      // Two DISTINCT checkouts on the same invoice: createCheckoutFor reuses
      // an open checkout for the same (invoice, instalment) — checkout() and
      // pendingClaim() on the same instalment return the SAME checkout id, and
      // one row cannot be both expired and unexpired. The unclaimed fixture
      // targets instalment 1, the claimed fixture instalment 2.
      const { invoiceId, installmentIds } = await makeInvoice(fx, AMOUNT, { installments: [AMOUNT / 2, AMOUNT / 2] });
      const open = await checkout(fx, invoiceId, installmentIds[0]);
      expect(open.status).toBe(201);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT / 2, installmentIds[1]);
      const claimedCheckout = (await claimRow(fx, claimId)).checkoutId;
      expect(claimedCheckout).not.toBe(open.body.id);
      await cancelInvoice(fx, invoiceId);
      const parent = app.get(BankTransferParentService);
      const page = await parent.pageFor(parent.guardianScope(fx.schoolId, fx.guardianId), fx.studentId, invoiceId);
      // The claimed checkout stays open: its PENDING claim is the live
      // artefact, and the parent must still see it. The unclaimed checkout
      // is the one that expired (asserted on the rows below).
      expect(page.openCheckout?.id).toBe(claimedCheckout);
      const rows = await withTenant(fx.schoolId, (db) =>
        db.bankTransferCheckout.findMany({ where: { schoolId: fx.schoolId }, select: { id: true, expiresAt: true } }),
      );
      const openRow = rows.find((r) => r.id === open.body.id)!;
      expect(openRow.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
      const claimedRow = rows.find((r) => r.id === claimedCheckout)!;
      expect(claimedRow.expiresAt.getTime()).toBeGreaterThan(Date.now());
    });

    it("P2-C6-03: resubmission after cancel → accepted PENDING, flagged CANCELLED on both DTOs", async () => {
      const fx = await setupSchool();
      const { invoiceId } = await makeInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      const rej = await reject(fx.bursar, claimId, { reasonCode: "UNREADABLE_PROOF", allowResubmission: true });
      expect(rej.status).toBe(200);
      await cancelInvoice(fx, invoiceId);
      const resub = await submit(fx.parent, "", { amountKobo: AMOUNT }, { file: { buf: PNG } }, `/bank-transfer/claims/${claimId}/resubmit`);
      expect(resub.status).toBe(201);
      expect(resub.body).toMatchObject({ status: "PENDING", invoiceStatus: "CANCELLED", invoiceWithdrawn: true });
      const queue = await request(app.getHttpServer()).get(S("?status=PENDING")).set(auth(fx.bursar));
      const listed = queue.body.data.find((c: { id: string }) => c.id === resub.body.id);
      expect(listed).toMatchObject({ invoiceWithdrawn: true, invoiceStatus: "CANCELLED" });
    });

    it("P2-C6-04: approve on cancelled invoice, no target → held unapplied, CLOSED_INVOICE OPEN, no receipt, parent notified", async () => {
      const fx = await setupSchool();
      const { invoiceId } = await makeInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      await cancelInvoice(fx, invoiceId);
      // The notifier is spied, not the delivery table: whether a row lands
      // depends on the guardian's channels (push subscription), which this
      // harness does not set up. The C6 contract is that approve() CALLS
      // paymentRecorded for an unapplied approval — the same spy pattern
      // bank-transfers.spec.ts uses for "a failing notification never
      // undoes the posting".
      const notifier = app.get(EventNotifierService);
      const paid = vi.spyOn(notifier, "paymentRecorded");
      const res = await approve(fx.bursar, claimId, approveBody(AMOUNT, { confirmUnapplied: true }));
      expect(res.status).toBe(200);
      expect(paid).toHaveBeenCalledTimes(1);
      expect(paid).toHaveBeenCalledWith({ schoolId: fx.schoolId, paymentId: res.body.paymentId });
      paid.mockRestore();
      expect(res.body).toMatchObject({ appliedKobo: 0, unappliedKobo: AMOUNT, unappliedDisposition: "HELD_FOR_REPLACEMENT" });
      expect(res.body.claim.decision.receiptIssued).toBe(false);
      const payment = await paymentRow(fx, res.body.paymentId);
      expect(payment).toMatchObject({ invoiceId, amount: AMOUNT, allocatedKobo: 0, status: "SUCCESS" });
      const exception = await withTenant(fx.schoolId, (db) =>
        db.paystackPaymentException.findFirst({ where: { schoolId: fx.schoolId, reference: `BTX-${payment.id}` } }),
      );
      expect(exception).toMatchObject({ reason: "CLOSED_INVOICE", reviewStatus: "OPEN", unappliedKobo: AMOUNT });
    });

    it("P2-C6-05: approve with applyToInvoiceId = replacement → fully applied, receipt issued, no exception", async () => {
      const fx = await setupSchool();
      const invoiceId = await makeRegenerableInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      await cancelInvoice(fx, invoiceId);
      const replacement = await regenerateInvoice(fx, invoiceId);
      const res = await approve(fx.bursar, claimId, approveBody(AMOUNT, { applyToInvoiceId: replacement.id }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        appliedKobo: AMOUNT, unappliedKobo: 0,
        unappliedDisposition: "APPLIED_TO_REPLACEMENT", appliedToInvoiceId: replacement.id,
      });
      expect(res.body.claim.decision.receiptIssued).toBe(true);
      const payment = await paymentRow(fx, res.body.paymentId);
      expect(payment).toMatchObject({ invoiceId: replacement.id, allocatedKobo: AMOUNT });
      const target = await inv(fx, replacement.id);
      expect(target).toMatchObject({ status: "PAID", totalPaid: AMOUNT });
      const source = await inv(fx, invoiceId);
      expect(source).toMatchObject({ status: "CANCELLED", totalPaid: 0 });
      const exceptions = await withTenant(fx.schoolId, (db) =>
        db.paystackPaymentException.count({ where: { schoolId: fx.schoolId, reference: `BTX-${payment.id}` } }),
      );
      expect(exceptions).toBe(0);
    });

    it("P2-C6-06: approve with a bad target → 409, no payment, claim stays PENDING", async () => {
      const fx = await setupSchool();
      const invoiceId = await makeRegenerableInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      // Wrong term: the second makeInvoice lands in a fresh term.
      const { invoiceId: wrongTermId } = await makeInvoice(fx, AMOUNT);
      const bad1 = await approve(fx.bursar, claimId, approveBody(AMOUNT, { applyToInvoiceId: wrongTermId }));
      expect(bad1.status).toBe(409);
      expect(bad1.body.error.code).toBe("BANK_TRANSFER_TARGET_MISMATCH");
      // Non-payable target: cancel it first.
      await cancelInvoice(fx, wrongTermId);
      const bad2 = await approve(fx.bursar, claimId, approveBody(AMOUNT, { applyToInvoiceId: wrongTermId }));
      expect(bad2.status).toBe(409);
      expect(bad2.body.error.code).toBe("BANK_TRANSFER_TARGET_NOT_PAYABLE");
      // Insufficient balance: the target must be the same student + same
      // term + sequence 0 (a fresh-term invoice would answer MISMATCH, and
      // the sequence-0 slot is unique per student+term), so cancel the
      // claim's own invoice, regenerate it, and pay most of the replacement
      // down — its remaining ₦10,000 balance cannot take the ₦145,000 claim.
      await cancelInvoice(fx, invoiceId);
      const replacement = await regenerateInvoice(fx, invoiceId);
      await payments.recordManual(
        { sessionId: "sess", userId: fx.ownerId, schoolId: fx.schoolId },
        { invoiceId: replacement.id, amount: AMOUNT - 1_000_000, method: "CASH", paidAt: new Date().toISOString() },
        reqCtx,
      );
      const bad3 = await approve(fx.bursar, claimId, approveBody(AMOUNT, { applyToInvoiceId: replacement.id }));
      expect(bad3.status).toBe(409);
      expect(bad3.body.error.code).toBe("BANK_TRANSFER_TARGET_INSUFFICIENT_BALANCE");
      const claim = await claimRow(fx, claimId);
      expect(claim.status).toBe("PENDING");
      expect(claim.paymentId).toBeNull();
      // No payment was posted by any of the three failed approvals; the only
      // payment in the school is the manual part-payment on the replacement.
      const claimPayments = await withTenant(fx.schoolId, (db) =>
        db.payment.count({ where: { schoolId: fx.schoolId, invoiceId } }),
      );
      expect(claimPayments).toBe(0);
    });

    it("P2-C6-07: target cancelled before approval → TARGET_NOT_PAYABLE, nothing posted, claim PENDING", async () => {
      const fx = await setupSchool();
      const invoiceId = await makeRegenerableInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      await cancelInvoice(fx, invoiceId);
      const replacement = await regenerateInvoice(fx, invoiceId);
      // The target dies after validation would have read it: cancel it now,
      // so approval meets a dead target. The intra-transaction race (cancel
      // landing between validation and posting) is closed by the same guard:
      // postVerifiedBankTransfer re-reads the locked target row and allocates
      // 0, which the approve path turns into this same error with a rollback.
      await cancelInvoice(fx, replacement.id);
      const res = await approve(fx.bursar, claimId, approveBody(AMOUNT, { applyToInvoiceId: replacement.id }));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("BANK_TRANSFER_TARGET_NOT_PAYABLE");
      const claim = await claimRow(fx, claimId);
      expect(claim.status).toBe("PENDING");
      expect(claim.paymentId).toBeNull();
    });

    it("P2-C6-08: re-point after unapplied approval → fully applied, exception resolved, receipt issued, replay idempotent", async () => {
      const fx = await setupSchool();
      const invoiceId = await makeRegenerableInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      await cancelInvoice(fx, invoiceId);
      const approved = await approve(fx.bursar, claimId, approveBody(AMOUNT, { confirmUnapplied: true }));
      expect(approved.status).toBe(200);
      const replacement = await regenerateInvoice(fx, invoiceId);
      // Same spy pattern as C6-04: the re-point notifies the parent, and the
      // delivery table stays empty without a push channel in this harness.
      const notifier = app.get(EventNotifierService);
      const paid = vi.spyOn(notifier, "paymentRecorded");
      const res = await repoint(fx.bursar, claimId, { replacementInvoiceId: replacement.id, reason: "Parent paid the cancelled invoice", confirm: true });
      expect(res.status).toBe(200);
      expect(paid).toHaveBeenCalledTimes(1);
      expect(paid).toHaveBeenCalledWith({ schoolId: fx.schoolId, paymentId: res.body.paymentId });
      paid.mockRestore();
      expect(res.body).toMatchObject({ appliedKobo: AMOUNT, unappliedKobo: 0, replayed: false, receiptIssued: true });
      expect(res.body.claim).toMatchObject({ repointedToInvoiceId: replacement.id });
      const payment = await paymentRow(fx, res.body.paymentId);
      expect(payment).toMatchObject({ invoiceId: replacement.id, allocatedKobo: AMOUNT });
      const exception = await withTenant(fx.schoolId, (db) =>
        db.paystackPaymentException.findFirst({ where: { schoolId: fx.schoolId, reference: `BTX-${payment.id}` } }),
      );
      expect(exception?.reviewStatus).toBe("RESOLVED_BY_REALLOCATION");
      const target = await inv(fx, replacement.id);
      expect(target).toMatchObject({ status: "PAID", totalPaid: AMOUNT });
      const again = await repoint(fx.bursar, claimId, { replacementInvoiceId: replacement.id, reason: "Parent paid the cancelled invoice", confirm: true });
      expect(again.status).toBe(200);
      expect(again.body.replayed).toBe(true);
      expect((await inv(fx, replacement.id)).totalPaid).toBe(AMOUNT);
    });

    it("P2-C6-09: re-point refusals — refunded, short target, pending claim, instalment-targeted", async () => {
      const fx = await setupSchool();
      // (a) Refunded payment: approve unapplied, then reverse the payment row.
      const invA = await makeRegenerableInvoice(fx, AMOUNT);
      const cA = await pendingClaim(fx, invA, AMOUNT);
      await cancelInvoice(fx, invA);
      const appA = await approve(fx.bursar, cA.claimId, approveBody(AMOUNT, { confirmUnapplied: true }));
      expect(appA.status).toBe(200);
      await withTenant(fx.schoolId, (db) => db.payment.update({ where: { id: appA.body.paymentId }, data: { status: "REVERSED" } }));
      const repA = await regenerateInvoice(fx, invA);
      const rA = await repoint(fx.bursar, cA.claimId, { replacementInvoiceId: repA.id, reason: "Re-point after refund", confirm: true });
      expect(rA.status).toBe(409);
      expect(rA.body.error.code).toBe("PAYMENT_REVERSED");
      // (b) Replacement balance smaller than the amount. The short target
      // must be the SAME student + term + sequence 0 as the claim's invoice
      // (the primitive checks term before balance), so it is the claim's own
      // replacement paid most of the way down — a fresh small invoice lands
      // in a fresh term and would answer BANK_TRANSFER_TARGET_MISMATCH, not
      // REPOINT_PARTIAL. Same pattern as C6-06's insufficient-balance setup.
      const invB = await makeRegenerableInvoice(fx, AMOUNT);
      const cB = await pendingClaim(fx, invB, AMOUNT);
      await cancelInvoice(fx, invB);
      const appB = await approve(fx.bursar, cB.claimId, approveBody(AMOUNT, { confirmUnapplied: true }));
      expect(appB.status).toBe(200);
      const repB = await regenerateInvoice(fx, invB);
      await payments.recordManual(
        { sessionId: "sess", userId: fx.ownerId, schoolId: fx.schoolId },
        { invoiceId: repB.id, amount: AMOUNT - 1_000_000, method: "CASH", paidAt: new Date().toISOString() },
        reqCtx,
      );
      const rB = await repoint(fx.bursar, cB.claimId, { replacementInvoiceId: repB.id, reason: "Short target", confirm: true });
      expect(rB.status).toBe(409);
      expect(rB.body.error.code).toBe("BANK_TRANSFER_REPOINT_PARTIAL");
      // (c) Claim still PENDING.
      const invC = await makeRegenerableInvoice(fx, AMOUNT);
      const cC = await pendingClaim(fx, invC, AMOUNT);
      await cancelInvoice(fx, invC);
      const repC = await regenerateInvoice(fx, invC);
      const rC = await repoint(fx.bursar, cC.claimId, { replacementInvoiceId: repC.id, reason: "Too early", confirm: true });
      expect(rC.status).toBe(409);
      expect(rC.body.error.code).toBe("BANK_TRANSFER_CLAIM_NOT_PENDING");
      // (d) Instalment-targeted payment, fully unapplied on a cancelled invoice.
      const { invoiceId: invD, installmentIds } = await makeInvoice(fx, AMOUNT, { installments: [AMOUNT / 2, AMOUNT / 2] });
      const cD = await pendingClaim(fx, invD, AMOUNT / 2, installmentIds[0]);
      await cancelInvoice(fx, invD);
      const appD = await approve(fx.bursar, cD.claimId, approveBody(AMOUNT / 2, { confirmUnapplied: true }));
      expect(appD.status).toBe(200);
      expect(appD.body.appliedKobo).toBe(0);
      const repD = await regenerateInvoice(fx, invD).catch(() => null);
      expect(repD).toBeNull(); // no enrolment/fee setup for makeInvoice rows — use a fresh live target instead
      const { invoiceId: liveTarget } = await makeInvoice(fx, AMOUNT);
      const rD = await repoint(fx.bursar, cD.claimId, { replacementInvoiceId: liveTarget, reason: "Instalment funds", confirm: true });
      expect(rD.status).toBe(409);
      expect(rD.body.error.code).toBe("PAYMENT_INSTALLMENT_REALLOCATION_UNSUPPORTED");
    });

    it("P2-C6-10: concurrent approval and cancel → exactly one outcome, never applied to a CANCELLED invoice", async () => {
      const fx = await setupSchool();
      const { invoiceId } = await makeInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      const [approveRes, cancelRes] = await Promise.allSettled([
        approve(fx.bursar, claimId, approveBody(AMOUNT, { confirmUnapplied: true })),
        cancelInvoice(fx, invoiceId),
      ]);
      const approveOk = approveRes.status === "fulfilled" && approveRes.value.status === 200;
      const cancelOk = cancelRes.status === "fulfilled";
      expect(approveOk || cancelOk).toBe(true);
      const claim = await claimRow(fx, claimId);
      expect(claim.status).toBe("APPROVED");
      expect(claim.paymentId).not.toBeNull();
      const payment = await paymentRow(fx, claim.paymentId!);
      const invoice = await inv(fx, invoiceId);
      if (invoice.status === "CANCELLED") {
        // Cancel won: the approval must have held the money unapplied.
        expect(claim.appliedKobo).toBe(0);
        expect(payment.allocatedKobo).toBe(0);
      } else {
        // Approval won: the money landed, so cancel must have been refused.
        expect(cancelRes.status).toBe("rejected");
        expect(invoice.status).toBe("PAID");
        expect(payment.allocatedKobo).toBe(AMOUNT);
      }
      const payments = await withTenant(fx.schoolId, (db) =>
        db.payment.findMany({ where: { schoolId: fx.schoolId, invoiceId }, select: { id: true, allocatedKobo: true } }),
      );
      expect(payments).toHaveLength(1);
    });

    it("P2-C6-11: public-link claim after cancel — fresh refused, resubmission accepted + flagged", async () => {
      const fx = await setupSchool();
      const { invoiceId } = await makeInvoice(fx, AMOUNT);
      const PUB = (token: string, path = "") => `/api/v1/public/pay/${token}${path}`;
      const makeLink = () =>
        request(app.getHttpServer()).post(`/api/v1/finance/invoices/${invoiceId}/public-links`).set(auth(fx.bursar)).send({});
      const link = await makeLink();
      expect(link.status).toBe(201);
      const token = link.body.token as string;
      const pubSubmit = (checkoutId: string, amount: number, key?: string) => {
        let r = request(app.getHttpServer()).post(PUB(token, `/bank-transfer/checkouts/${checkoutId}/claims`));
        if (key !== null) r = r.set("Idempotency-Key", key ?? randomUUID());
        return r.field("amountKobo", String(amount)).field("payerName", "Chinedu Obi").field("transferredAt", new Date(Date.now() - 3_600_000).toISOString()).attach("proof", PNG, { filename: "proof.png", contentType: "image/png" });
      };
      const co = await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({});
      expect(co.status).toBe(201);
      const first = await pubSubmit(co.body.id, AMOUNT);
      expect(first.status).toBe(201);
      const rej = await reject(fx.bursar, first.body.id, { reasonCode: "NOT_RECEIVED", allowResubmission: true });
      expect(rej.status).toBe(200);
      await cancelInvoice(fx, invoiceId);
      // Fresh claim on a new checkout after cancel → refused.
      const co2 = await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({});
      if (co2.status === 201) {
        const fresh = await pubSubmit(co2.body.id, AMOUNT);
        expect(fresh.status).toBe(409);
        expect(fresh.body.error.code).toBe("BANK_TRANSFER_INVOICE_CANCELLED");
      }
      // Resubmission of the rejected claim → accepted + flagged.
      const resub = await request(app.getHttpServer())
        .post(PUB(token, `/bank-transfer/claims/${first.body.id}/resubmit`))
        .set("Idempotency-Key", randomUUID())
        .field("amountKobo", String(AMOUNT))
        .field("payerName", "Chinedu Obi")
        .field("transferredAt", new Date(Date.now() - 3_600_000).toISOString())
        .attach("proof", PNG, { filename: "proof.png", contentType: "image/png" });
      expect(resub.status).toBe(201);
      expect(resub.body).toMatchObject({ status: "PENDING", invoiceStatus: "CANCELLED", invoiceWithdrawn: true });
    });

    it("P2-C6-12: portal receipts — unapplied funds sit in historicalReceipts; after re-point they move to the replacement", async () => {
      const fx = await setupSchool();
      const invoiceId = await makeRegenerableInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      await cancelInvoice(fx, invoiceId);
      const approved = await approve(fx.bursar, claimId, approveBody(AMOUNT, { confirmUnapplied: true }));
      expect(approved.status).toBe(200);
      const list1 = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices`)).set(auth(fx.parent));
      expect(list1.status).toBe(200);
      expect(list1.body.withdrawnPendingTransferCount).toBeUndefined();
      const history = list1.body.historicalReceipts ?? [];
      const entry = history.find((h: { paymentId: string }) => h.paymentId === approved.body.paymentId);
      expect(entry).toMatchObject({ amountKobo: AMOUNT, appliedKobo: 0, unappliedKobo: AMOUNT, receiptAvailable: false });
      const replacement = await regenerateInvoice(fx, invoiceId);
      const rep = await repoint(fx.bursar, claimId, { replacementInvoiceId: replacement.id, reason: "Parent paid the cancelled invoice", confirm: true });
      expect(rep.status).toBe(200);
      const list2 = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices`)).set(auth(fx.parent));
      const replacementRow = list2.body.data.find((i: { id: string }) => i.id === replacement.id);
      expect(replacementRow.receipts).toContainEqual(expect.objectContaining({ paymentId: approved.body.paymentId, receiptAvailable: true }));
      const history2 = list2.body.historicalReceipts ?? [];
      expect(history2.find((h: { paymentId: string }) => h.paymentId === approved.body.paymentId)).toBeUndefined();
    });
    it("P2-C6-13: concurrent payment shrinks replacement — targeted approval fails atomically, claim PENDING, retry does not duplicate (PR #605 finding 1)", async () => {
      const fx = await setupSchool();
      const invoiceId = await makeRegenerableInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      await cancelInvoice(fx, invoiceId);
      const replacement = await regenerateInvoice(fx, invoiceId);
      // Winning payment: ₦144,000 of the ₦145,000 replacement, held
      // uncommitted under the invoice row lock while approval runs.
      const winningAmount = AMOUNT - 100_000;
      let releaseHolder!: () => void;
      let holderEntered!: () => void;
      const gate = new Promise<void>((r) => { releaseHolder = r; });
      const entered = new Promise<void>((r) => { holderEntered = r; });
      const holder = withTenant(fx.schoolId, async (db) => {
        await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${fx.schoolId} AND id = ${replacement.id} FOR UPDATE`;
        const winning = await db.payment.create({
          data: {
            schoolId: fx.schoolId, invoiceId: replacement.id, studentId: fx.studentId,
            amount: winningAmount, allocatedKobo: winningAmount, method: "CASH",
            status: "SUCCESS", recordedBy: fx.ownerId, paidAt: new Date(),
          },
          select: { id: true },
        });
        await db.invoice.update({
          where: { id: replacement.id },
          data: { status: "PARTIALLY_PAID", totalPaid: winningAmount },
        });
        holderEntered();
        await gate;
        return winning.id;
      });
      await entered;
      // confirmUnapplied: true must NOT bypass the full-allocation demand.
      const body = approveBody(AMOUNT, { applyToInvoiceId: replacement.id, confirmUnapplied: true });
      const approveAttempt = approve(fx.bursar, claimId, body).then((r) => r); // supertest is lazy until awaited
      for (let i = 0; i < 100; i += 1) {
        const [{ c }] = await basePrisma.$queryRaw<{ c: number }[]>`
          SELECT count(*)::int AS c FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (c > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      releaseHolder();
      const winningId = await holder;
      const res = await approveAttempt;
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("BANK_TRANSFER_TARGET_INSUFFICIENT_BALANCE");
      // Atomic failure: claim still PENDING, no payment/receipt/exception/
      // approval audit from the failed attempt; winning payment intact.
      const claim = await claimRow(fx, claimId);
      expect(claim).toMatchObject({ status: "PENDING", paymentId: null });
      const paymentsAfter = await withTenant(fx.schoolId, (db) =>
        db.payment.findMany({ where: { schoolId: fx.schoolId }, select: { id: true, invoiceId: true, amount: true, allocatedKobo: true, receiptNumber: true } }),
      );
      expect(paymentsAfter).toEqual([
        expect.objectContaining({ id: winningId, invoiceId: replacement.id, amount: winningAmount, allocatedKobo: winningAmount }),
      ]);
      expect(await withTenant(fx.schoolId, (db) => db.paystackPaymentException.count({ where: { schoolId: fx.schoolId } }))).toBe(0);
      expect(await withTenant(fx.schoolId, (db) =>
        db.auditLog.count({ where: { schoolId: fx.schoolId, entityId: claimId, action: "bank-transfer.claim.approve" } }),
      )).toBe(0);
      expect(await inv(fx, replacement.id)).toMatchObject({ status: "PARTIALLY_PAID", totalPaid: winningAmount });
      // Retry as an ordinary held approval (same credit identity): succeeds
      // exactly once, funds held — never duplicated onto the replacement.
      const retry = await approve(fx.bursar, claimId, { ...body, applyToInvoiceId: undefined });
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ appliedKobo: 0, unappliedKobo: AMOUNT, unappliedDisposition: "HELD_FOR_REPLACEMENT" });
      expect(await withTenant(fx.schoolId, (db) => db.payment.count({ where: { schoolId: fx.schoolId } }))).toBe(2);
      expect((await inv(fx, replacement.id)).totalPaid).toBe(winningAmount);
      const held = await paymentRow(fx, retry.body.paymentId);
      expect(held).toMatchObject({ invoiceId, amount: AMOUNT, allocatedKobo: 0, status: "SUCCESS" });
    });

    it("P2-C6-14: approve replay identity includes the target; outcome is the original snapshot (PR #605 finding 1)", async () => {
      const fx = await setupSchool();
      // Targeted approval: exact replay returns the original outcome;
      // dropping or changing the target is a different instruction → 409.
      const invoiceId = await makeRegenerableInvoice(fx, AMOUNT);
      const { claimId } = await pendingClaim(fx, invoiceId, AMOUNT);
      await cancelInvoice(fx, invoiceId);
      const replacement = await regenerateInvoice(fx, invoiceId);
      const body = approveBody(AMOUNT, { applyToInvoiceId: replacement.id });
      const first = await approve(fx.bursar, claimId, body);
      expect(first.status).toBe(200);
      const exact = await approve(fx.bursar, claimId, body);
      expect(exact.status).toBe(200);
      expect(exact.body).toMatchObject({
        paymentId: first.body.paymentId, replayed: true, appliedKobo: AMOUNT,
        unappliedKobo: 0, unappliedDisposition: "APPLIED_TO_REPLACEMENT", appliedToInvoiceId: replacement.id,
      });
      const dropped = await approve(fx.bursar, claimId, { ...body, applyToInvoiceId: undefined });
      expect(dropped.status).toBe(409);
      expect(dropped.body.error.code).toBe("BANK_TRANSFER_CLAIM_NOT_PENDING");
      const { invoiceId: otherId } = await makeInvoice(fx, AMOUNT);
      const changed = await approve(fx.bursar, claimId, { ...body, applyToInvoiceId: otherId });
      expect(changed.status).toBe(409);
      expect(changed.body.error.code).toBe("BANK_TRANSFER_CLAIM_NOT_PENDING");
      expect(await withTenant(fx.schoolId, (db) => db.payment.count({ where: { schoolId: fx.schoolId, invoiceId: replacement.id } }))).toBe(1);

      // Ordinary held approval: adding a target on replay → 409; after a
      // later repoint, replaying the original approval still reports the
      // original held outcome, not the repointed one.
      const inv2 = await makeRegenerableInvoice(fx, AMOUNT);
      const c2 = await pendingClaim(fx, inv2, AMOUNT);
      await cancelInvoice(fx, inv2);
      const heldBody = approveBody(AMOUNT, { confirmUnapplied: true });
      const held = await approve(fx.bursar, c2.claimId, heldBody);
      expect(held.status).toBe(200);
      const rep2 = await regenerateInvoice(fx, inv2);
      const added = await approve(fx.bursar, c2.claimId, { ...heldBody, applyToInvoiceId: rep2.id });
      expect(added.status).toBe(409);
      expect(added.body.error.code).toBe("BANK_TRANSFER_CLAIM_NOT_PENDING");
      const moved = await repoint(fx.bursar, c2.claimId, { replacementInvoiceId: rep2.id, reason: "Parent paid the cancelled invoice", confirm: true });
      expect(moved.status).toBe(200);
      const replayAfterRepoint = await approve(fx.bursar, c2.claimId, heldBody);
      expect(replayAfterRepoint.status).toBe(200);
      expect(replayAfterRepoint.body).toMatchObject({
        paymentId: held.body.paymentId, replayed: true, appliedKobo: 0,
        unappliedKobo: AMOUNT, unappliedDisposition: "HELD_FOR_REPLACEMENT", appliedToInvoiceId: null,
      });
    });

    it("P2-C6-15: live source cannot be bypassed by a target; repoint replay refuses reversed/partial (PR #605 finding 1)", async () => {
      const fx = await setupSchool();
      // Source still live: naming a different target is a mismatch.
      // (Separate school: a plain makeInvoice in fx.termId would occupy the
      // sequence-0 slot the regenerable fixtures below need.)
      const fxLive = await setupSchool();
      const { invoiceId } = await makeInvoice(fxLive, AMOUNT);
      const { claimId } = await pendingClaim(fxLive, invoiceId, AMOUNT);
      const { invoiceId: otherId } = await makeInvoice(fxLive, AMOUNT);
      const bypass = await approve(fxLive.bursar, claimId, approveBody(AMOUNT, { applyToInvoiceId: otherId }));
      expect(bypass.status).toBe(409);
      expect(bypass.body.error.code).toBe("BANK_TRANSFER_TARGET_MISMATCH");
      expect((await claimRow(fxLive, claimId)).status).toBe("PENDING");

      // Repoint replay: reversed payment sitting on the target.
      const invA = await makeRegenerableInvoice(fx, AMOUNT);
      const cA = await pendingClaim(fx, invA, AMOUNT);
      await cancelInvoice(fx, invA);
      const heldA = await approve(fx.bursar, cA.claimId, approveBody(AMOUNT, { confirmUnapplied: true }));
      expect(heldA.status).toBe(200);
      const repA = await regenerateInvoice(fx, invA);
      const movedA = await repoint(fx.bursar, cA.claimId, { replacementInvoiceId: repA.id, reason: "Parent paid the cancelled invoice", confirm: true });
      expect(movedA.status).toBe(200);
      await withTenant(fx.schoolId, (db) => db.payment.update({ where: { id: heldA.body.paymentId }, data: { status: "REVERSED" } }));
      const reversedReplay = await repoint(fx.bursar, cA.claimId, { replacementInvoiceId: repA.id, reason: "Parent paid the cancelled invoice", confirm: true });
      expect(reversedReplay.status).toBe(409);
      expect(reversedReplay.body.error.code).toBe("PAYMENT_REVERSED");

      // Repoint replay: only part of the payment sits on the target.
      const invB = await makeRegenerableInvoice(fx, AMOUNT);
      const cB = await pendingClaim(fx, invB, AMOUNT);
      await cancelInvoice(fx, invB);
      const heldB = await approve(fx.bursar, cB.claimId, approveBody(AMOUNT, { confirmUnapplied: true }));
      expect(heldB.status).toBe(200);
      const repB = await regenerateInvoice(fx, invB);
      await withTenant(fx.schoolId, (db) => db.payment.update({
        where: { id: heldB.body.paymentId },
        data: { invoiceId: repB.id, allocatedKobo: 100_000 },
      }));
      const partialReplay = await repoint(fx.bursar, cB.claimId, { replacementInvoiceId: repB.id, reason: "Parent paid the cancelled invoice", confirm: true });
      expect(partialReplay.status).toBe(409);
      expect(partialReplay.body.error.code).toBe("BANK_TRANSFER_REPOINT_PARTIAL");
    });
  });

  // ─── §6 primitive ─────────────────────────────────────────────────────────

  describe("§6 reapplyUnappliedFunds primitive", () => {
    const primitive = () => new UnappliedFundsService(new PaymentPlanService());

    /** Cancelled source (re-keyed to -1) + live replacement, same student+term. */
    async function repointablePair(fx: Fx, sourceDue: number, _targetDue: number) {
      const sourceId = await makeRegenerableInvoice(fx, sourceDue);
      await cancelInvoice(fx, sourceId);
      const replacement = await regenerateInvoice(fx, sourceId);
      // The replacement IS the live target; its totalDue is the fee amount.
      expect(replacement.totalDue).toBe(sourceDue);
      return { sourceId, replacementId: replacement.id, termId: fx.termId };
    }

    async function heldPayment(fx: Fx, invoiceId: string, amount: number, extra: { allocatedKobo?: number | null; installmentId?: string | null; method?: string; status?: string } = {}) {
      return withTenant(fx.schoolId, (db) =>
        db.payment.create({
          data: {
            schoolId: fx.schoolId, invoiceId, studentId: fx.studentId, amount,
            allocatedKobo: extra.allocatedKobo ?? 0,
            installmentId: extra.installmentId ?? null,
            method: (extra.method as "BANK_TRANSFER") ?? "BANK_TRANSFER",
            status: (extra.status as "SUCCESS") ?? "SUCCESS",
            reference: `BTX-test-${runId}${n}`,
            recordedBy: fx.ownerId, paidAt: new Date(),
          },
          select: { id: true },
        }),
      );
    }

    async function openException(fx: Fx, paymentId: string, invoiceId: string, unapplied: number) {
      return withTenant(fx.schoolId, (db) =>
        db.paystackPaymentException.create({
          data: { schoolId: fx.schoolId, reference: `BTX-${paymentId}`, reason: "CLOSED_INVOICE", invoiceId, expectedKobo: AMOUNT, unappliedKobo: unapplied },
        }),
      );
    }

    it("P2-RP-01: Paystack late payment re-pointed in full — exception resolved, audits present, source stays 0", async () => {
      const fx = await setupSchool();
      const { sourceId, replacementId } = await repointablePair(fx, AMOUNT, AMOUNT);
      const { id: paymentId } = await heldPayment(fx, sourceId, AMOUNT);
      await openException(fx, paymentId, sourceId, AMOUNT);
      const result = await withTenant(fx.schoolId, (db) =>
        primitive().reapplyUnappliedFunds(db, {
          schoolId: fx.schoolId, paymentId, targetInvoiceId: replacementId,
          userId: fx.ownerId, ipAddress: "127.0.0.1", allowPartial: true, reason: "late paystack",
        }),
      );
      expect(result).toMatchObject({ movedKobo: AMOUNT, remainderKobo: 0, appliedToInvoiceId: replacementId, targetStatus: "PAID" });
      expect((await paymentRow(fx, paymentId)).invoiceId).toBe(replacementId);
      expect((await inv(fx, replacementId)).totalPaid).toBe(AMOUNT);
      expect((await inv(fx, sourceId)).totalPaid).toBe(0);
      const exception = await withTenant(fx.schoolId, (db) =>
        db.paystackPaymentException.findFirst({ where: { schoolId: fx.schoolId, reference: `BTX-${paymentId}` } }),
      );
      expect(exception?.reviewStatus).toBe("RESOLVED_BY_REALLOCATION");
      const actions = await withTenant(fx.schoolId, (db) =>
        db.auditLog.findMany({ where: { schoolId: fx.schoolId, entityId: paymentId }, select: { action: true } }),
      );
      expect(actions.map((a) => a.action)).toContain("payment.reallocated");
      const targetAudits = await withTenant(fx.schoolId, (db) =>
        db.auditLog.findMany({ where: { schoolId: fx.schoolId, entityId: replacementId, action: "invoice.payment-applied" } }),
      );
      expect(targetAudits).toHaveLength(1);
    });

    it("P2-RP-02: two concurrent re-points → exactly one allocation; loser gets PAYMENT_ALREADY_APPLIED", async () => {
      const fx = await setupSchool();
      const { sourceId, replacementId } = await repointablePair(fx, AMOUNT, AMOUNT);
      const { id: paymentId } = await heldPayment(fx, sourceId, AMOUNT);
      await openException(fx, paymentId, sourceId, AMOUNT);
      const args = {
        schoolId: fx.schoolId, paymentId, targetInvoiceId: replacementId,
        userId: fx.ownerId, ipAddress: "127.0.0.1", allowPartial: false,
      };
      const results = await Promise.allSettled([
        withTenant(fx.schoolId, (db) => primitive().reapplyUnappliedFunds(db, args)),
        withTenant(fx.schoolId, (db) => primitive().reapplyUnappliedFunds(db, args)),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(((rejected[0] as PromiseRejectedResult).reason as { code?: string }).code).toBe("PAYMENT_ALREADY_APPLIED");
      expect((await inv(fx, replacementId)).totalPaid).toBe(AMOUNT);
    });

    it("P2-RP-03: refusals — refunded payment, wrong student/term target, instalment-targeted payment", async () => {
      const fx = await setupSchool();
      const { sourceId, replacementId } = await repointablePair(fx, AMOUNT, AMOUNT);
      // Refunded payment.
      const { id: refundedId } = await heldPayment(fx, sourceId, AMOUNT, { status: "REVERSED" });
      await expect(
        withTenant(fx.schoolId, (db) =>
          primitive().reapplyUnappliedFunds(db, { schoolId: fx.schoolId, paymentId: refundedId, targetInvoiceId: replacementId, userId: fx.ownerId, ipAddress: "127.0.0.1", allowPartial: false }),
        ),
      ).rejects.toMatchObject({ code: "PAYMENT_REVERSED" });
      // Wrong-term target: another student's invoice in another term.
      const other = await setupSchool();
      const { invoiceId: foreignId } = await makeInvoice(other, AMOUNT);
      const { id: paymentId } = await heldPayment(fx, sourceId, AMOUNT);
      await expect(
        withTenant(fx.schoolId, (db) =>
          primitive().reapplyUnappliedFunds(db, { schoolId: fx.schoolId, paymentId, targetInvoiceId: foreignId, userId: fx.ownerId, ipAddress: "127.0.0.1", allowPartial: false }),
        ),
      ).rejects.toMatchObject({ code: "BANK_TRANSFER_TARGET_MISMATCH" });
      // Instalment-targeted payment.
      const { invoiceId: planInv, installmentIds } = await makeInvoice(fx, AMOUNT, { installments: [AMOUNT / 2, AMOUNT / 2] });
      const { id: instPaymentId } = await heldPayment(fx, planInv, AMOUNT / 2, { installmentId: installmentIds[0] });
      await expect(
        withTenant(fx.schoolId, (db) =>
          primitive().reapplyUnappliedFunds(db, { schoolId: fx.schoolId, paymentId: instPaymentId, targetInvoiceId: replacementId, userId: fx.ownerId, ipAddress: "127.0.0.1", allowPartial: false }),
        ),
      ).rejects.toMatchObject({ code: "PAYMENT_INSTALLMENT_REALLOCATION_UNSUPPORTED" });
      expect((await inv(fx, replacementId)).totalPaid).toBe(0);
    });

    it("P2-RP-04: partial — target takes what it can, remainder stays unapplied, exception stays OPEN", async () => {
      const fx = await setupSchool();
      const { sourceId } = await repointablePair(fx, 16_000_000, 16_000_000);
      // A smaller live target in the SAME term: the replacement itself is
      // 16,000,000, so pay part of it down first, leaving 15,000,000 balance.
      const replacementId = (await withTenant(fx.schoolId, (db) =>
        db.invoice.findFirst({ where: { schoolId: fx.schoolId, studentId: fx.studentId, termId: fx.termId, sequence: 0, status: "ISSUED" }, select: { id: true } }),
      ))!.id;
      await payments.recordManual(
        { sessionId: "sess", userId: fx.ownerId, schoolId: fx.schoolId },
        { invoiceId: replacementId, amount: 1_000_000, method: "CASH", paidAt: new Date().toISOString() },
        reqCtx,
      );
      const { id: paymentId } = await heldPayment(fx, sourceId, 16_000_000);
      await openException(fx, paymentId, sourceId, 16_000_000);
      const result = await withTenant(fx.schoolId, (db) =>
        primitive().reapplyUnappliedFunds(db, {
          schoolId: fx.schoolId, paymentId, targetInvoiceId: replacementId,
          userId: fx.ownerId, ipAddress: "127.0.0.1", allowPartial: true,
        }),
      );
      expect(result).toMatchObject({ movedKobo: 15_000_000, remainderKobo: 1_000_000 });
      expect((await inv(fx, replacementId)).totalPaid).toBe(16_000_000);
      const exception = await withTenant(fx.schoolId, (db) =>
        db.paystackPaymentException.findFirst({ where: { schoolId: fx.schoolId, reference: `BTX-${paymentId}` } }),
      );
      expect(exception).toMatchObject({ reviewStatus: "OPEN", unappliedKobo: 1_000_000 });
      const payment = await paymentRow(fx, paymentId);
      expect(payment.allocatedKobo).toBe(15_000_000);
    });

    it("P2-RP-05: re-point preserves identity — id, reference, idempotency key, paidAt unchanged", async () => {
      const fx = await setupSchool();
      const { sourceId, replacementId } = await repointablePair(fx, AMOUNT, AMOUNT);
      const before = await withTenant(fx.schoolId, (db) =>
        db.payment.create({
          data: {
            schoolId: fx.schoolId, invoiceId: sourceId, studentId: fx.studentId, amount: AMOUNT, allocatedKobo: 0,
            method: "BANK_TRANSFER", status: "SUCCESS", reference: "NIP2026IDENTITY", idempotencyKey: `btc:identity-${runId}${n}`,
            recordedBy: fx.ownerId, paidAt: new Date("2026-11-24T10:00:00.000Z"),
          },
        }),
      );
      await openException(fx, before.id, sourceId, AMOUNT);
      await withTenant(fx.schoolId, (db) =>
        primitive().reapplyUnappliedFunds(db, {
          schoolId: fx.schoolId, paymentId: before.id, targetInvoiceId: replacementId,
          userId: fx.ownerId, ipAddress: "127.0.0.1", allowPartial: false,
        }),
      );
      const after = await paymentRow(fx, before.id);
      expect(after).toMatchObject({
        id: before.id, reference: "NIP2026IDENTITY",
        idempotencyKey: `btc:identity-${runId}${n}`,
        paidAt: new Date("2026-11-24T10:00:00.000Z"),
      });
      const exception = await withTenant(fx.schoolId, (db) =>
        db.paystackPaymentException.findFirst({ where: { schoolId: fx.schoolId, reference: `BTX-${before.id}` } }),
      );
      expect(exception?.invoiceId).toBe(sourceId);
    });
  });
});
