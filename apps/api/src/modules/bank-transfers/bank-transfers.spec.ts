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
import { StorageService } from "../../common/storage/storage.service.js";
import { EventNotifierService } from "../notifications/event-notifier.service.js";
import { PaymentsService } from "../payments/payments.service.js";
import { BankTransfersModule } from "./bank-transfers.module.js";

// Direct Bank Transfer (issue #577) — real database, real RLS, real HTTP stack
// (guards, validation, multipart), real storage on disk. Only Redis and the
// Paystack gateway are stubbed.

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

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);

const runId = Math.random().toString(36).slice(2, 8);
const PASSWORD = "Correct-Horse-9";
const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };

describe("Direct Bank Transfer (integration)", () => {
  let app: INestApplication;
  let storage: StorageService;
  let payments: PaymentsService;
  const schools = new Set<string>();

  // ── fixtures ────────────────────────────────────────────────────────────
  interface Fx {
    schoolId: string;
    ownerId: string;
    owner: string; // tokens
    bursar: string;
    teacher: string;
    bursarId: string;
    guardianId: string;
    otherGuardianId: string; // same school, NOT linked to the student
    parent: string;
    otherParent: string;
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
        name: `BT School ${tag}`,
        slug: `bt-${tag}`,
        status: "ACTIVE",
        directBankTransferEnabled: opts.enabled ?? true,
        featureSwitches: { "direct-bank-transfer": opts.feature ?? true },
        ...(opts.bank === false
          ? {}
          : { bankName: "GTBank", bankAccountName: `BT School ${tag} Ltd`, bankAccountNumber: "0123456789" }),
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
      const g2 = await db.guardian.create({
        data: { schoolId, firstName: "Stranger", lastName: "Parent", relationship: "FATHER", phone: `+23481${tag.slice(-6).padStart(6, "2")}22` },
        select: { id: true },
      });
      await db.studentGuardian.create({ data: { schoolId, studentId: student.id, guardianId: g.id, isPrimary: true, canPickup: true } });
      return { ownerId, bursarId, teacherId, studentId: student.id, guardianId: g.id, otherGuardianId: g2.id, termId: term.id, yearId: year.id };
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
      otherGuardianId: fx.otherGuardianId,
      parent: (await createGuardianSession(schoolId, fx.guardianId, reqCtx)).rawToken,
      otherParent: (await createGuardianSession(schoolId, fx.otherGuardianId, reqCtx)).rawToken,
      studentId: fx.studentId,
      termId: fx.termId,
      yearId: fx.yearId,
    };
  }

  async function makeInvoice(fx: Fx, totalDue: number, extra: { installments?: number[] } = {}): Promise<{ invoiceId: string; installmentIds: string[] }> {
    return withTenant(fx.schoolId, async (db) => {
      // One invoice per (student, term): every invoice after the first gets its own year and term.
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

  const inv = (fx: Fx, invoiceId: string) =>
    withTenant(fx.schoolId, (db) => db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { status: true, totalPaid: true } }));

  // parent http helpers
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
    o: { key?: string | null; file?: { buf: Buffer; name?: string; type?: string } } = {},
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
    if (o.file) r = r.attach("proof", o.file.buf, { filename: o.file.name ?? "proof.png", contentType: o.file.type ?? "image/png" });
    return r;
  }
  // staff helpers
  const S = (path = "") => `/api/v1/finance/bank-transfers${path}`;
  const approve = (token: string, id: string, body: Record<string, unknown>) =>
    request(app.getHttpServer()).post(S(`/${id}/approve`)).set(auth(token)).send(body);
  const reject = (token: string, id: string, body: Record<string, unknown>) =>
    request(app.getHttpServer()).post(S(`/${id}/reject`)).set(auth(token)).send(body);
  let txn = 0;
  const approveBody = (verified: number, extra: Record<string, unknown> = {}) => ({
    verifiedAmountKobo: verified,
    bankTransactionId: `NIP${runId}${(txn += 1)}`.toUpperCase(),
    bankCreditedAt: new Date(Date.now() - 1_800_000).toISOString(),
    ...extra,
  });

  /** Checkout + a pending claim for the whole invoice. */
  async function pendingClaim(fx: Fx, invoiceId: string, amountKobo: number, installmentId?: string, bankReference?: string) {
    const co = await checkout(fx, invoiceId, installmentId);
    expect(co.status).toBe(201);
    const cl = await submit(fx.parent, co.body.id, { amountKobo, bankReference }, { file: { buf: PNG } });
    expect(cl.status).toBe(201);
    return { checkoutId: co.body.id as string, claimId: cl.body.id as string };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), MockRedisAuthModule, StorageModule, BankTransfersModule],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    })
      .overrideProvider(PaystackService)
      .useValue(paystackStub)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api/v1");
    await app.init();
    storage = app.get(StorageService);
    payments = app.get(PaymentsService);
  });

  afterAll(async () => {
    await app.close();
    for (const id of schools) {
      // Posted payments are RESTRICT-protected by design; clean the whole graph.
      await withTenant(id, async (db) => {
        await db.$executeRawUnsafe(`UPDATE bank_transfer_claims SET resubmission_of = NULL WHERE school_id = '${id}'`);
        await db.$executeRawUnsafe(`DELETE FROM bank_transfer_claims WHERE school_id = '${id}'`);
        await db.$executeRawUnsafe(`DELETE FROM bank_transfer_checkouts WHERE school_id = '${id}'`);
      }).catch(() => undefined);
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  // ─── 1. flags and settings ─────────────────────────────────────────────────

  it("is OFF by default: feature switch, school opt-in and complete details are each required", async () => {
    const off = await setupSchool({ feature: false });
    const { invoiceId } = await makeInvoice(off, 100_000_00);
    let r = await request(app.getHttpServer()).get(P(`/students/${off.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(off.parent));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ available: false, unavailableReason: "FEATURE_OFF", targets: [] });
    r = await checkout(off, invoiceId);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "BANK_TRANSFER_UNAVAILABLE", details: { reason: "FEATURE_OFF" } });

    const noOptIn = await setupSchool({ enabled: false });
    const i2 = await makeInvoice(noOptIn, 100_000_00);
    r = await checkout(noOptIn, i2.invoiceId);
    expect(r.body.error.details.reason).toBe("SCHOOL_NOT_OPTED_IN");

    const noBank = await setupSchool({ bank: false });
    const i3 = await makeInvoice(noBank, 100_000_00);
    r = await checkout(noBank, i3.invoiceId);
    expect(r.body.error.details.reason).toBe("BANK_DETAILS_INCOMPLETE");

    // A brand-new school (all column defaults) is off.
    const fresh = await basePrisma.school.create({ data: { name: `Fresh ${runId}`, slug: `fresh-${runId}` } });
    schools.add(fresh.id);
    expect(fresh.directBankTransferEnabled).toBe(false);
    expect(fresh.featureSwitches).toEqual({});
  });

  it("settings: owner changes the destination only with the password; bursar reads but cannot write; teacher is refused; audited old → new", async () => {
    const fx = await setupSchool({ enabled: false });
    const url = "/api/v1/finance/bank-transfer/settings";
    let r = await request(app.getHttpServer()).get(url).set(auth(fx.bursar));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ enabled: false, platformFeatureEnabled: true, destinationComplete: true, effective: false, unavailableReason: "SCHOOL_NOT_OPTED_IN" });

    expect((await request(app.getHttpServer()).get(url).set(auth(fx.teacher))).status).toBe(403);
    expect((await request(app.getHttpServer()).put(url).set(auth(fx.bursar)).send({ enabled: true })).status).toBe(403);
    expect((await request(app.getHttpServer()).get(url)).status).toBe(401);

    // opt-in alone needs no password
    r = await request(app.getHttpServer()).put(url).set(auth(fx.owner)).send({ enabled: true });
    expect(r.status).toBe(200);
    expect(r.body.effective).toBe(true);

    // changing the account number: no password / wrong password → refused, nothing changes
    r = await request(app.getHttpServer()).put(url).set(auth(fx.owner)).send({ accountNumber: "9876543210" });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("REAUTHENTICATION_REQUIRED");
    r = await request(app.getHttpServer()).put(url).set(auth(fx.owner)).send({ accountNumber: "9876543210", currentPassword: "nope-nope-nope" });
    expect(r.body.error.code).toBe("REAUTHENTICATION_REQUIRED");
    r = await request(app.getHttpServer()).put(url).set(auth(fx.owner)).send({ accountNumber: "12345" , currentPassword: PASSWORD });
    expect(r.status).toBe(400); // not a 10-digit NUBAN
    expect((await request(app.getHttpServer()).get(url).set(auth(fx.owner))).body.accountNumber).toBe("0123456789");

    r = await request(app.getHttpServer()).put(url).set(auth(fx.owner)).send({ accountNumber: "9876543210", currentPassword: PASSWORD });
    expect(r.status).toBe(200);
    expect(r.body.accountNumber).toBe("9876543210");
    const audit = await withTenant(fx.schoolId, (db) =>
      db.auditLog.findMany({ where: { schoolId: fx.schoolId, action: "bank-transfer.settings.update" }, orderBy: { createdAt: "desc" } }),
    );
    const last = audit[0]!.metadata as Record<string, unknown>;
    expect(last.accountNumber).toEqual({ from: "0123456789", to: "9876543210" });
    expect(JSON.stringify(audit.map((a) => a.metadata))).not.toContain(PASSWORD);
    // Paystack payout configuration is untouched
    const s = await basePrisma.school.findUniqueOrThrow({ where: { id: fx.schoolId }, select: { paystackSubaccountCode: true, paystackPaymentsEnabled: true } });
    expect(s).toEqual({ paystackSubaccountCode: null, paystackPaymentsEnabled: false });
  });

  // ─── 2. happy paths ────────────────────────────────────────────────────────

  it("full payment: pending changes nothing; approval posts once, marks PAID, issues the receipt, parent sees it", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 150_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 150_000_00);

    // A pending claim never moves money, status or outstanding.
    expect(await inv(fx, invoiceId)).toEqual({ status: "ISSUED", totalPaid: 0 });
    expect(await withTenant(fx.schoolId, (db) => db.payment.count({ where: { invoiceId } }))).toBe(0);

    const list = await request(app.getHttpServer()).get(S("?status=PENDING")).set(auth(fx.bursar));
    expect(list.status).toBe(200);
    expect(list.body.data.map((c: { id: string }) => c.id)).toContain(claimId);
    const detail = list.body.data.find((c: { id: string }) => c.id === claimId);
    expect(detail).toMatchObject({ status: "PENDING", claimedKobo: 150_000_00, hasProof: true, proofMime: "image/png", studentName: "Ada Obi", destinationChanged: false, possibleDuplicate: false });

    const body = approveBody(150_000_00);
    const r = await approve(fx.bursar, claimId, body);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ verifiedKobo: 150_000_00, appliedKobo: 150_000_00, unappliedKobo: 0, invoiceStatus: "PAID", receiptIssued: true, replayed: false });
    expect(r.body.receiptNumber).toMatch(/^RCP\//);

    expect(await inv(fx, invoiceId)).toEqual({ status: "PAID", totalPaid: 150_000_00 });
    const pay = await withTenant(fx.schoolId, (db) => db.payment.findMany({ where: { invoiceId } }));
    expect(pay).toHaveLength(1);
    expect(pay[0]).toMatchObject({ method: "BANK_TRANSFER", status: "SUCCESS", amount: 150_000_00, allocatedKobo: 150_000_00, reference: body.bankTransactionId, recordedBy: fx.bursarId });
    expect(pay[0]!.receiptUrl).toBeTruthy();

    const parentView = await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(fx.parent));
    expect(parentView.body).toMatchObject({ status: "APPROVED", confirmedKobo: 150_000_00, appliedKobo: 150_000_00, receiptAvailable: true, canResubmit: false });

    // audit trail
    const acts = (await withTenant(fx.schoolId, (db) => db.auditLog.findMany({ where: { schoolId: fx.schoolId }, select: { action: true, metadata: true } }))).map((a) => a.action);
    expect(acts).toEqual(expect.arrayContaining(["bank-transfer.checkout.create", "bank-transfer.claim.submit", "bank-transfer.claim.approve", "payment.record"]));
  });

  it("partial payments: PARTIALLY_PAID then PAID; second claim on a new checkout", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const a = await pendingClaim(fx, invoiceId, 40_000_00);
    expect((await approve(fx.owner, a.claimId, approveBody(40_000_00))).status).toBe(200);
    expect(await inv(fx, invoiceId)).toEqual({ status: "PARTIALLY_PAID", totalPaid: 40_000_00 });

    // The first checkout is closed out by its claim; a new one reflects the new balance.
    const co2 = await checkout(fx, invoiceId);
    expect(co2.body.expectedKobo).toBe(60_000_00);
    const cl = await submit(fx.parent, co2.body.id, { amountKobo: 60_000_00 });
    expect((await approve(fx.owner, cl.body.id, approveBody(60_000_00))).body.invoiceStatus).toBe("PAID");
    expect((await inv(fx, invoiceId)).totalPaid).toBe(100_000_00);
  });

  it("instalment: pays one instalment of a plan and the instalment flag follows", async () => {
    const fx = await setupSchool();
    const { invoiceId, installmentIds } = await makeInvoice(fx, 100_000_00, { installments: [60_000_00, 40_000_00] });
    const av = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(fx.parent));
    expect(av.body.targets.map((t: { payableKobo: number }) => t.payableKobo)).toEqual([100_000_00, 60_000_00, 40_000_00]);

    const { claimId } = await pendingClaim(fx, invoiceId, 60_000_00, installmentIds[0]);
    const r = await approve(fx.bursar, claimId, approveBody(60_000_00));
    expect(r.body).toMatchObject({ appliedKobo: 60_000_00, unappliedKobo: 0, invoiceStatus: "PARTIALLY_PAID" });
    const flags = await withTenant(fx.schoolId, (db) => db.paymentPlanInstallment.findMany({ where: { id: { in: installmentIds } }, orderBy: { dueDate: "asc" }, select: { paid: true } }));
    expect(flags.map((f) => f.paid)).toEqual([true, false]);
    const payRow = await withTenant(fx.schoolId, (db) => db.payment.findFirstOrThrow({ where: { invoiceId } }));
    expect(payRow.installmentId).toBe(installmentIds[0]);

    // the paid instalment can no longer be checked out; an unknown one is a 404
    expect((await checkout(fx, invoiceId, installmentIds[0])).body.error.code).toBe("INVOICE_ALREADY_PAID");
    expect((await checkout(fx, invoiceId, randomUUID())).status).toBe(404);
  });

  // ─── 3. rejection / resubmission ───────────────────────────────────────────

  it("reject → parent sees the reason → resubmits → approved; rejection posts nothing", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const { claimId, checkoutId } = await pendingClaim(fx, invoiceId, 50_000_00);

    const rej = await reject(fx.bursar, claimId, { reasonCode: "NOT_RECEIVED", note: "Nothing on the statement yet" });
    expect(rej.status).toBe(200);
    expect(rej.body).toMatchObject({ status: "REJECTED", decision: { rejectReasonCode: "NOT_RECEIVED" } });
    expect(await inv(fx, invoiceId)).toEqual({ status: "ISSUED", totalPaid: 0 });
    expect(await withTenant(fx.schoolId, (db) => db.payment.count({ where: { invoiceId } }))).toBe(0);

    // decided claims cannot be decided again
    expect((await approve(fx.bursar, claimId, approveBody(50_000_00))).body.error.code).toBe("BANK_TRANSFER_CLAIM_NOT_PENDING");
    expect((await reject(fx.bursar, claimId, { reasonCode: "OTHER" })).body.error.code).toBe("BANK_TRANSFER_CLAIM_NOT_PENDING");

    const view = await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(fx.parent));
    expect(view.body).toMatchObject({ status: "REJECTED", rejectReasonCode: "NOT_RECEIVED", rejectNote: "Nothing on the statement yet", canResubmit: true });

    const again = await submit(fx.parent, "", { amountKobo: 50_000_00, bankReference: "NIP-REAL-1" }, { file: { buf: PDF, name: "r.pdf", type: "application/pdf" } }, `/bank-transfer/claims/${claimId}/resubmit`);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ status: "PENDING", resubmissionOf: claimId, checkoutId });
    // the original is immutable history, and can't be resubmitted twice
    expect((await submit(fx.parent, "", { amountKobo: 50_000_00 }, {}, `/bank-transfer/claims/${claimId}/resubmit`)).body.error.code).toBe("BANK_TRANSFER_NOT_RESUBMITTABLE");

    expect((await approve(fx.owner, again.body.id, approveBody(50_000_00))).body.invoiceStatus).toBe("PAID");
  });

  it("reject with allowResubmission=false closes the door", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 50_000_00);
    await reject(fx.owner, claimId, { reasonCode: "WRONG_ACCOUNT", allowResubmission: false });
    const v = await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(fx.parent));
    expect(v.body.canResubmit).toBe(false);
    const r = await submit(fx.parent, "", { amountKobo: 50_000_00 }, {}, `/bank-transfer/claims/${claimId}/resubmit`);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("BANK_TRANSFER_NOT_RESUBMITTABLE");
  });

  it("resubmission is limited to three tries per chain and to 30 days", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    let { claimId } = await pendingClaim(fx, invoiceId, 50_000_00);
    for (let i = 0; i < 3; i += 1) {
      await reject(fx.owner, claimId, { reasonCode: "UNREADABLE_PROOF" });
      const r = await submit(fx.parent, "", { amountKobo: 50_000_00 }, {}, `/bank-transfer/claims/${claimId}/resubmit`);
      expect(r.status).toBe(201);
      claimId = r.body.id;
    }
    await reject(fx.owner, claimId, { reasonCode: "UNREADABLE_PROOF" });
    const fourth = await submit(fx.parent, "", { amountKobo: 50_000_00 }, {}, `/bank-transfer/claims/${claimId}/resubmit`);
    expect(fourth.body.error.code).toBe("BANK_TRANSFER_NOT_RESUBMITTABLE");

    const fx2 = await setupSchool();
    const i2 = await makeInvoice(fx2, 50_000_00);
    const c2 = await pendingClaim(fx2, i2.invoiceId, 50_000_00);
    await reject(fx2.owner, c2.claimId, { reasonCode: "OTHER" });
    await withTenant(fx2.schoolId, (db) => db.$executeRaw`UPDATE bank_transfer_claims SET decided_at = now() - interval '31 days' WHERE id = ${c2.claimId}`);
    const late = await submit(fx2.parent, "", { amountKobo: 50_000_00 }, {}, `/bank-transfer/claims/${c2.claimId}/resubmit`);
    expect(late.body.error.code).toBe("BANK_TRANSFER_NOT_RESUBMITTABLE");
  });

  // ─── 4. amounts ────────────────────────────────────────────────────────────

  it("incorrect amount: the officer's verified figure wins, the correction is audited", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 100_000_00);
    const r = await approve(fx.bursar, claimId, approveBody(80_000_00));
    expect(r.body).toMatchObject({ verifiedKobo: 80_000_00, appliedKobo: 80_000_00, unappliedKobo: 0, invoiceStatus: "PARTIALLY_PAID" });
    expect(await inv(fx, invoiceId)).toEqual({ status: "PARTIALLY_PAID", totalPaid: 80_000_00 });
    const a = await withTenant(fx.schoolId, (db) => db.auditLog.findFirstOrThrow({ where: { schoolId: fx.schoolId, action: "bank-transfer.claim.approve" } }));
    expect(a.metadata).toMatchObject({ claimedKobo: 100_000_00, verifiedKobo: 80_000_00, amountCorrected: true });
  });

  it("overpayment: refused until the officer confirms the surplus; then posted as unapplied funds, never lost", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 120_000_00);

    const body = approveBody(120_000_00);
    const first = await approve(fx.owner, claimId, body);
    expect(first.status).toBe(409);
    expect(first.body.error).toMatchObject({
      code: "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED",
      details: { verifiedKobo: 120_000_00, appliedKobo: 100_000_00, unappliedKobo: 20_000_00 },
    });
    // nothing was written by the refusal
    expect(await inv(fx, invoiceId)).toEqual({ status: "ISSUED", totalPaid: 0 });
    expect((await request(app.getHttpServer()).get(S(`/${claimId}`)).set(auth(fx.owner))).body.status).toBe("PENDING");

    const ok = await approve(fx.owner, claimId, { ...body, confirmUnapplied: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ verifiedKobo: 120_000_00, appliedKobo: 100_000_00, unappliedKobo: 20_000_00, invoiceStatus: "PAID", receiptIssued: true });
    const pay = await withTenant(fx.schoolId, (db) => db.payment.findFirstOrThrow({ where: { invoiceId } }));
    expect(pay).toMatchObject({ amount: 120_000_00, allocatedKobo: 100_000_00 });
    expect((await inv(fx, invoiceId)).totalPaid).toBe(100_000_00); // invoice counts only what was applied
    const ex = await withTenant(fx.schoolId, (db) => db.paystackPaymentException.findMany({ where: { schoolId: fx.schoolId, invoiceId } }));
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ reason: "INVOICE_OVERPAYMENT", unappliedKobo: 20_000_00, reviewStatus: "OPEN", reference: `BTX-${pay.id}` });
  });

  it("changed outstanding balance: a manual payment since the transfer shrinks what can be applied", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 100_000_00);
    await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId, amount: 70_000_00, method: "CASH", paidAt: new Date().toISOString() }, reqCtx);

    const body = approveBody(100_000_00);
    const r = await approve(fx.owner, claimId, body);
    expect(r.body.error).toMatchObject({ code: "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED", details: { appliedKobo: 30_000_00, unappliedKobo: 70_000_00 } });
    expect((await approve(fx.owner, claimId, { ...body, confirmUnapplied: true })).body).toMatchObject({ appliedKobo: 30_000_00, unappliedKobo: 70_000_00, invoiceStatus: "PAID" });
    expect((await inv(fx, invoiceId)).totalPaid).toBe(100_000_00); // never above what is owed
  });

  it("cancelled invoice: real money is held as unapplied, nothing is allocated, no receipt", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 100_000_00);
    await withTenant(fx.schoolId, (db) => db.invoice.update({ where: { id: invoiceId }, data: { status: "CANCELLED" } }));

    expect((await checkout(fx, invoiceId)).body.error.code).toBe("INVOICE_NOT_PAYABLE"); // no NEW checkouts
    const body = approveBody(100_000_00);
    const refused = await approve(fx.owner, claimId, body);
    expect(refused.body.error).toMatchObject({ code: "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED", details: { appliedKobo: 0, unappliedKobo: 100_000_00 } });
    const ok = await approve(fx.owner, claimId, { ...body, confirmUnapplied: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ appliedKobo: 0, unappliedKobo: 100_000_00, receiptIssued: false });
    expect(await inv(fx, invoiceId)).toEqual({ status: "CANCELLED", totalPaid: 0 });
    const ex = await withTenant(fx.schoolId, (db) => db.paystackPaymentException.findFirstOrThrow({ where: { schoolId: fx.schoolId, invoiceId } }));
    expect(ex.reason).toBe("CLOSED_INVOICE");
  });

  // ─── 5. duplicates and idempotency ─────────────────────────────────────────

  it("duplicate bank transaction: cannot post twice across invoices, nor against a manual payment, nor the other way round", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 50_000_00);
    const b = await makeInvoice(fx, 50_000_00);
    const ca = await pendingClaim(fx, a.invoiceId, 50_000_00);
    const cb = await pendingClaim(fx, b.invoiceId, 50_000_00, undefined, "ABC-123");

    const body = approveBody(50_000_00, { bankTransactionId: `nip ${runId} dup 1` });
    expect((await approve(fx.owner, ca.claimId, body)).status).toBe(200);
    // same id (different case/spacing) on ANOTHER invoice
    const dup = await approve(fx.owner, cb.claimId, { ...body, bankTransactionId: `NIP${runId}DUP1` });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    expect(await inv(fx, b.invoiceId)).toEqual({ status: "ISSUED", totalPaid: 0 });

    // manual payment path refuses an id the claims flow already posted…
    const manual = await request(app.getHttpServer()).post("/api/v1/payments/manual").set(auth(fx.owner)).send({ invoiceId: b.invoiceId, amount: 50_000_00, method: "BANK_TRANSFER", reference: `NIP${runId}DUP1`, paidAt: new Date().toISOString() });
    expect(manual.status).toBe(409);
    expect(manual.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");

    // …and approval refuses an id a manual payment already used.
    await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId: b.invoiceId, amount: 10_000_00, method: "BANK_TRANSFER", reference: `MANUAL-77`, paidAt: new Date().toISOString() }, reqCtx);
    const viaManual = await approve(fx.owner, cb.claimId, approveBody(40_000_00, { bankTransactionId: "manual-77" }));
    expect(viaManual.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    // the parent-typed reference of a pending claim is flagged for the reviewer
    await withTenant(fx.schoolId, (db) => db.bankTransferClaim.update({ where: { id: cb.claimId }, data: { bankReference: "MANUAL-77" } }));
    const flagged = await request(app.getHttpServer()).get(S(`/${cb.claimId}`)).set(auth(fx.owner));
    expect(flagged.body.possibleDuplicate).toBe(true);
  });

  it("a manual bank-transfer reference with spaces, letter s and lower case is matched exactly like a claim's id", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 50_000_00);
    const b = await makeInvoice(fx, 50_000_00);
    // Recorded by hand the way a bursar types it: lower case, with spaces and an "s".
    await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId: a.invoiceId, amount: 10_000_00, method: "BANK_TRANSFER", reference: "first bank  sess 99 ab", paidAt: new Date().toISOString() }, reqCtx);
    const { claimId } = await pendingClaim(fx, b.invoiceId, 40_000_00, undefined, "FIRSTBANK-SESS-99");
    const r = await approve(fx.owner, claimId, approveBody(40_000_00, { bankTransactionId: "FIRSTBANKSESS99AB" }));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    // and a genuinely different id with the same letters is not a duplicate
    expect((await approve(fx.owner, claimId, approveBody(40_000_00, { bankTransactionId: "FIRSTBANKSESS99AC" }))).status).toBe(200);
  });

  it("duplicate submission: same key + body replays the same claim; reused key with another body conflicts; a second pending claim is refused", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const co = await checkout(fx, invoiceId);
    const when = new Date(Date.now() - 600_000).toISOString();
    const key = randomUUID();
    const one = await submit(fx.parent, co.body.id, { amountKobo: 50_000_00, transferredAt: when }, { key, file: { buf: JPEG, name: "a.jpg", type: "image/jpeg" } });
    expect(one.status).toBe(201);
    const two = await submit(fx.parent, co.body.id, { amountKobo: 50_000_00, transferredAt: when }, { key, file: { buf: JPEG, name: "a.jpg", type: "image/jpeg" } });
    expect(two.status).toBe(200);
    expect(two.body.id).toBe(one.body.id);
    const other = await submit(fx.parent, co.body.id, { amountKobo: 49_000_00, transferredAt: when }, { key });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe("BANK_TRANSFER_DUPLICATE_SUBMISSION");
    const second = await submit(fx.parent, co.body.id, { amountKobo: 50_000_00 });
    expect(second.body.error.code).toBe("BANK_TRANSFER_CLAIM_ALREADY_PENDING");
    expect(await withTenant(fx.schoolId, (db) => db.bankTransferClaim.count({ where: { schoolId: fx.schoolId } }))).toBe(1);

    // concurrent identical retries: one claim only
    const co2 = await checkout(fx, invoiceId, undefined, fx.parent); // same open checkout is returned
    expect(co2.body.id).toBe(co.body.id);
    expect((await submit(fx.parent, co.body.id, { amountKobo: 1_000 }, { key: null })).body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");

    const fx2 = await setupSchool();
    const i2 = await makeInvoice(fx2, 50_000_00);
    const c2 = await checkout(fx2, i2.invoiceId);
    const k2 = randomUUID();
    const t2 = new Date(Date.now() - 100_000).toISOString();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => submit(fx2.parent, c2.body.id, { amountKobo: 50_000_00, transferredAt: t2 }, { key: k2 })),
    );
    expect(new Set(results.filter((r) => r.status < 300).map((r) => r.body.id)).size).toBe(1);
    expect(await withTenant(fx2.schoolId, (db) => db.bankTransferClaim.count({ where: { schoolId: fx2.schoolId } }))).toBe(1);
  });

  // ─── 6. concurrency ────────────────────────────────────────────────────────

  it("concurrent approvals of the SAME claim post exactly once", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 100_000_00);
    const body = approveBody(100_000_00);
    const rs = await Promise.all([approve(fx.owner, claimId, body), approve(fx.bursar, claimId, body), approve(fx.owner, claimId, body)]);
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => !r.body.replayed)).toHaveLength(1);
    expect(new Set(rs.map((r) => r.body.paymentId)).size).toBe(1);
    expect(await withTenant(fx.schoolId, (db) => db.payment.count({ where: { invoiceId } }))).toBe(1);
    expect(await inv(fx, invoiceId)).toEqual({ status: "PAID", totalPaid: 100_000_00 });
  });

  it("concurrent approvals of two claims with the SAME bank transaction id: exactly one wins", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 50_000_00);
    const b = await makeInvoice(fx, 50_000_00);
    const ca = await pendingClaim(fx, a.invoiceId, 50_000_00);
    const cb = await pendingClaim(fx, b.invoiceId, 50_000_00);
    const body = approveBody(50_000_00);
    const rs = await Promise.all([approve(fx.owner, ca.claimId, body), approve(fx.bursar, cb.claimId, body)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)!.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    expect(await withTenant(fx.schoolId, (db) => db.payment.count({ where: { schoolId: fx.schoolId, method: "BANK_TRANSFER" } }))).toBe(1);
  });

  it("approval racing a Paystack confirmation on the same invoice never over-allocates", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 100_000_00);

    // A live Paystack checkout for the same invoice, about to be confirmed.
    const psk = await withTenant(fx.schoolId, (db) =>
      db.payment.create({ data: { schoolId: fx.schoolId, invoiceId, studentId: fx.studentId, amount: 100_000_00, method: "PAYSTACK", status: "PENDING" }, select: { id: true } }),
    );
    const reference = `PSK-${fx.schoolId}-${psk.id}`;
    await withTenant(fx.schoolId, (db) => db.payment.update({ where: { id: psk.id }, data: { paystackReference: reference } }));
    paystackStub.verifyTransaction.mockResolvedValue({ status: "success", reference, amount: 100_000_00, currency: "NGN", paid_at: new Date().toISOString() });

    const body = approveBody(100_000_00, { confirmUnapplied: true });
    const [pay, bt] = await Promise.all([payments.verifyAndApply(fx.schoolId, reference), approve(fx.owner, claimId, body)]);
    expect(pay.status).toBe("SUCCESS");
    expect(bt.status).toBe(200);

    const rows = await withTenant(fx.schoolId, (db) => db.payment.findMany({ where: { invoiceId, status: "SUCCESS" }, select: { amount: true, allocatedKobo: true } }));
    expect(rows).toHaveLength(2);
    const applied = rows.reduce((s, r) => s + (r.allocatedKobo ?? r.amount), 0);
    const gross = rows.reduce((s, r) => s + r.amount, 0);
    expect(applied).toBe(100_000_00); // allocated once, never twice
    expect(gross).toBe(200_000_00); // both real receipts are recorded
    expect(await inv(fx, invoiceId)).toEqual({ status: "PAID", totalPaid: 100_000_00 });
    const ex = await withTenant(fx.schoolId, (db) => db.paystackPaymentException.findMany({ where: { schoolId: fx.schoolId, invoiceId } }));
    expect(ex.reduce((s, e) => s + (e.unappliedKobo ?? 0), 0)).toBe(100_000_00); // the surplus is queued, not discarded
  });

  // ─── 7. time, switches, bank changes ───────────────────────────────────────

  it("expired link: new claims on an expired checkout are refused (410) but a rejected claim can still be resubmitted", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const { checkoutId, claimId } = await pendingClaim(fx, invoiceId, 50_000_00);
    await reject(fx.owner, claimId, { reasonCode: "UNREADABLE_PROOF" });
    await withTenant(fx.schoolId, (db) => db.bankTransferCheckout.update({ where: { id: checkoutId }, data: { expiresAt: new Date(Date.now() - 1000) } }));

    const late = await submit(fx.parent, checkoutId, { amountKobo: 50_000_00 });
    expect(late.status).toBe(410);
    expect(late.body.error.code).toBe("BANK_TRANSFER_CHECKOUT_EXPIRED");
    expect((await submit(fx.parent, "", { amountKobo: 50_000_00 }, {}, `/bank-transfer/claims/${claimId}/resubmit`)).status).toBe(201);
    // and an expired checkout is not re-served: a new one is issued
    const fresh = await checkout(fx, invoiceId);
    expect(fresh.body.id).not.toBe(checkoutId);
  });

  it("disabled method: parents are stopped at once; staff can still decide claims already made", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const { claimId, checkoutId } = await pendingClaim(fx, invoiceId, 50_000_00);
    await basePrisma.school.update({ where: { id: fx.schoolId }, data: { featureSwitches: { "direct-bank-transfer": false } } });

    expect((await submit(fx.parent, checkoutId, { amountKobo: 1_000 })).body.error.code).toBe("BANK_TRANSFER_UNAVAILABLE");
    expect((await checkout(fx, invoiceId)).body.error.code).toBe("BANK_TRANSFER_UNAVAILABLE");
    // money that already reached the school is not stranded by a switch
    expect((await approve(fx.owner, claimId, approveBody(50_000_00))).status).toBe(200);
  });

  it("bank details change: old checkouts keep their snapshot and are flagged; approval needs an explicit acknowledgement; new checkouts use the new account", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const co = await checkout(fx, invoiceId);
    expect(co.body.destination).toMatchObject({ bankName: "GTBank", accountNumber: "0123456789" });
    expect(co.body).toMatchObject({ destinationChangedSinceIssued: false, amountChangedSinceIssued: false });

    // school changes account (owner, with password)
    const put = await request(app.getHttpServer()).put("/api/v1/finance/bank-transfer/settings").set(auth(fx.owner)).send({ bankName: "Zenith", accountNumber: "1111111111", currentPassword: PASSWORD });
    expect(put.status).toBe(200);

    const av = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(fx.parent));
    expect(av.body.openCheckout).toMatchObject({ id: co.body.id, destinationChangedSinceIssued: true, destination: { bankName: "GTBank", accountNumber: "0123456789" } });

    // the parent already transferred to the OLD account: claim accepted, flagged for the officer
    const cl = await submit(fx.parent, co.body.id, { amountKobo: 50_000_00 });
    expect(cl.status).toBe(201);
    const d = await request(app.getHttpServer()).get(S(`/${cl.body.id}`)).set(auth(fx.bursar));
    expect(d.body).toMatchObject({ destinationChanged: true, destination: { accountNumber: "0123456789" } });

    const body = approveBody(50_000_00);
    const blocked = await approve(fx.bursar, cl.body.id, body);
    expect(blocked.body.error.code).toBe("BANK_TRANSFER_DESTINATION_CHANGED");
    expect((await approve(fx.bursar, cl.body.id, { ...body, acknowledgeDestinationChange: true })).status).toBe(200);
    const audit = await withTenant(fx.schoolId, (db) => db.auditLog.findFirstOrThrow({ where: { schoolId: fx.schoolId, action: "bank-transfer.claim.approve" } }));
    expect(audit.metadata).toMatchObject({ destinationChanged: true, destinationChangeAcknowledged: true });

    // a fresh checkout on another invoice shows the new account
    const other = await makeInvoice(fx, 20_000_00);
    expect((await checkout(fx, other.invoiceId)).body.destination).toMatchObject({ bankName: "Zenith", accountNumber: "1111111111" });
  });

  it("an open checkout is replaced when the destination changes (the old reference is not re-served)", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const first = await checkout(fx, invoiceId);
    await request(app.getHttpServer()).put("/api/v1/finance/bank-transfer/settings").set(auth(fx.owner)).send({ accountNumber: "2222222222", currentPassword: PASSWORD });
    const second = await checkout(fx, invoiceId);
    expect(second.body.id).not.toBe(first.body.id);
    expect(second.body.destination.accountNumber).toBe("2222222222");
    expect(second.body.referenceCode).not.toBe(first.body.referenceCode);
  });

  // ─── 8. tenancy, ownership, permissions ────────────────────────────────────

  it("cross-tenant, cross-family and role failures all look like 404 / 403 / 401", async () => {
    const a = await setupSchool();
    const b = await setupSchool();
    const { invoiceId } = await makeInvoice(a, 50_000_00);
    const { claimId, checkoutId } = await pendingClaim(a, invoiceId, 50_000_00);

    // another school's parent / staff
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(b.parent))).status).toBe(404);
    expect((await submit(b.parent, checkoutId, { amountKobo: 1_000 })).status).toBe(404);
    expect((await checkout({ ...b, studentId: a.studentId }, invoiceId, undefined, b.parent)).status).toBe(404);
    expect((await request(app.getHttpServer()).get(S(`/${claimId}`)).set(auth(b.owner))).status).toBe(404);
    expect((await approve(b.owner, claimId, approveBody(50_000_00))).status).toBe(404);
    expect((await reject(b.owner, claimId, { reasonCode: "OTHER" })).status).toBe(404);
    expect((await request(app.getHttpServer()).get(S(`/${claimId}/proof`)).set(auth(b.owner))).status).toBe(404);
    const bList = await request(app.getHttpServer()).get(S()).set(auth(b.owner));
    expect(bList.status, JSON.stringify(bList.body)).toBe(200);
    expect(bList.body.total).toBe(0);

    // another guardian in the SAME school who is not linked to the student
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(a.otherParent))).status).toBe(404);
    expect((await submit(a.otherParent, checkoutId, { amountKobo: 1_000 })).status).toBe(404);
    expect((await checkout(a, invoiceId, undefined, a.otherParent)).status).toBe(404);
    expect((await request(app.getHttpServer()).get(P(`/students/${a.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(a.otherParent))).status).toBe(404);

    // roles and unauthenticated
    for (const call of [
      () => request(app.getHttpServer()).get(S()).set(auth(a.teacher)),
      () => approve(a.teacher, claimId, approveBody(50_000_00)),
      () => reject(a.teacher, claimId, { reasonCode: "OTHER" }),
      () => request(app.getHttpServer()).get(S(`/${claimId}/proof`)).set(auth(a.teacher)),
    ]) expect((await call()).status).toBe(403);
    expect((await request(app.getHttpServer()).get(S())).status).toBe(401);
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`))).status).toBe(401);
    // a staff token is not a guardian token, and vice versa
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(a.owner))).status).toBe(401);
    expect((await request(app.getHttpServer()).get(S()).set(auth(a.parent))).status).toBe(401);
    // a deactivated staff user is refused on the next write
    await withTenant(a.schoolId, (db) => db.user.update({ where: { id: a.bursarId }, data: { isActive: false } }));
    expect([401, 403]).toContain((await approve(a.bursar, claimId, approveBody(50_000_00))).status);
    expect((await request(app.getHttpServer()).get(S(`/${claimId}`)).set(auth(a.owner))).body.status).toBe("PENDING");
  });

  // ─── 9. attachments ────────────────────────────────────────────────────────

  it("proof upload: only PNG/JPEG/PDF by content; size, empty and disguised files are refused; no public URL", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const co = await checkout(fx, invoiceId);
    const tryFile = async (buf: Buffer, name: string, type: string) =>
      submit(fx.parent, co.body.id, { amountKobo: 50_000_00 }, { file: { buf, name, type } });

    for (const [label, buf, name, type] of [
      ["text renamed .png", Buffer.from("not an image at all"), "evil.png", "image/png"],
      ["html with image mime", Buffer.from("<html><script>alert(1)</script></html>"), "x.png", "image/png"],
      ["windows exe", Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100)]), "pay.png", "image/png"],
      ["svg with script", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'), "p.svg", "image/svg+xml"],
      ["webp (valid elsewhere, not accepted here)", WEBP, "p.webp", "image/webp"],
      ["empty file", Buffer.alloc(0), "e.png", "image/png"],
      ["gif", Buffer.from("GIF89a" + "x".repeat(40)), "p.gif", "image/gif"],
    ] as const) {
      const r = await tryFile(buf, name, type);
      expect([400, 413], label).toContain(r.status);
      expect(["INVALID_PROOF_FILE", "INVALID_UPLOAD", "FILE_TOO_LARGE"], label).toContain(r.body.error.code);
    }
    const big = await tryFile(Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]), "big.png", "image/png");
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe("FILE_TOO_LARGE");
    expect(await withTenant(fx.schoolId, (db) => db.bankTransferClaim.count({ where: { schoolId: fx.schoolId } }))).toBe(0);

    // the declared type and the name are ignored: a PDF named .exe with a text type is a valid PDF
    const ok = await tryFile(PDF, "statement.exe", "text/plain");
    expect(ok.status).toBe(201);
    expect(ok.body.hasProof).toBe(true);
    const row = await withTenant(fx.schoolId, (db) => db.bankTransferClaim.findUniqueOrThrow({ where: { id: ok.body.id } }));
    expect(row).toMatchObject({ proofExt: "pdf", proofMime: "application/pdf" });

    // staff view: short-lived signed link, audited, never a public path
    const url = await request(app.getHttpServer()).get(S(`/${ok.body.id}/proof`)).set(auth(fx.bursar));
    expect(url.status).toBe(200);
    expect(url.body.mime).toBe("application/pdf");
    expect(url.body.url).toMatch(/expires|signature|token|sig/i);
    expect(url.body.url).not.toContain("statement.exe");
    expect(await withTenant(fx.schoolId, (db) => db.auditLog.count({ where: { schoolId: fx.schoolId, action: "bank-transfer.proof.view", entityId: ok.body.id } }))).toBe(1);
    // a claim without a proof has nothing to view
    const co2 = await makeInvoice(fx, 10_000_00);
    const c2 = await checkout(fx, co2.invoiceId);
    const noProof = await submit(fx.parent, c2.body.id, { amountKobo: 10_000_00 });
    expect((await request(app.getHttpServer()).get(S(`/${noProof.body.id}/proof`)).set(auth(fx.bursar))).status).toBe(404);
    // the stored object lives under the school's private prefix and the DTOs never expose a path
    expect(JSON.stringify(ok.body)).not.toMatch(/schools\//);
    const stored = await storage.get(fx.schoolId, { kind: "bank-transfer-proof", claimId: ok.body.id, ext: "pdf" });
    expect(stored.equals(PDF)).toBe(true);
  });

  it("transfer time and payer name are validated", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const co = await checkout(fx, invoiceId);
    const future = await submit(fx.parent, co.body.id, { amountKobo: 1_000, transferredAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(future.body.error.code).toBe("INVALID_TRANSFER_DATE");
    const old = await submit(fx.parent, co.body.id, { amountKobo: 1_000, transferredAt: new Date(Date.now() - 91 * 86_400_000).toISOString() });
    expect(old.body.error.code).toBe("INVALID_TRANSFER_DATE");
    expect((await submit(fx.parent, co.body.id, { amountKobo: 0 })).status).toBe(400);
    expect((await submit(fx.parent, co.body.id, { amountKobo: 1_000, payerName: "A" })).status).toBe(400);
  });

  // ─── 10. receipt retry / notifications must not duplicate posting ──────────

  it("receipt failure after posting: the payment stands once, the claim is approved, retry issues the receipt without re-posting", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 100_000_00);

    const spy = vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("storage is down"));
    const r = await approve(fx.owner, claimId, approveBody(100_000_00));
    spy.mockRestore();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ receiptIssued: false, receiptNumber: null, invoiceStatus: "PAID" });
    let payRows = await withTenant(fx.schoolId, (db) => db.payment.findMany({ where: { invoiceId } }));
    expect(payRows).toHaveLength(1);
    expect(payRows[0]!.receiptUrl).toBeNull();
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(fx.parent))).body.receiptAvailable).toBe(false);

    const retry = await request(app.getHttpServer()).post(S(`/${claimId}/receipt/retry`)).set(auth(fx.bursar));
    expect(retry.status).toBe(200);
    expect(retry.body.receiptIssued).toBe(true);
    const again = await request(app.getHttpServer()).post(S(`/${claimId}/receipt/retry`)).set(auth(fx.bursar));
    expect(again.body.receiptNumber).toBe(retry.body.receiptNumber); // never a second number
    payRows = await withTenant(fx.schoolId, (db) => db.payment.findMany({ where: { invoiceId } }));
    expect(payRows).toHaveLength(1);
    expect(await inv(fx, invoiceId)).toEqual({ status: "PAID", totalPaid: 100_000_00 });
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(fx.parent))).body.receiptAvailable).toBe(true);
    // replaying the approval after a late receipt also heals nothing twice
    expect((await approve(fx.owner, claimId, { ...approveBody(100_000_00) })).status).toBe(409); // different txn id ≠ replay
    // retry on a pending claim is refused
    const fx2 = await setupSchool();
    const i2 = await makeInvoice(fx2, 10_000_00);
    const p2 = await pendingClaim(fx2, i2.invoiceId, 10_000_00);
    expect((await request(app.getHttpServer()).post(S(`/${p2.claimId}/receipt/retry`)).set(auth(fx2.owner))).status).toBe(409);
  });

  it("a failing notification never undoes the posting", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 30_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 30_000_00);
    const notifier = app.get(EventNotifierService);
    const paid = vi.spyOn(notifier, "paymentRecorded").mockRejectedValue(new Error("push provider down"));
    const rejected = vi.spyOn(notifier, "bankTransferRejected").mockRejectedValue(new Error("push provider down"));
    const r = await approve(fx.owner, claimId, approveBody(30_000_00));
    expect(paid).toHaveBeenCalledTimes(1);
    expect(r.status).toBe(200);
    expect((await inv(fx, invoiceId)).status).toBe("PAID");
    expect(await withTenant(fx.schoolId, (db) => db.payment.count({ where: { invoiceId } }))).toBe(1);

    const i2 = await makeInvoice(fx, 30_000_00);
    const c2 = await pendingClaim(fx, i2.invoiceId, 30_000_00);
    expect((await reject(fx.owner, c2.claimId, { reasonCode: "OTHER" })).status).toBe(200);
    expect(rejected).toHaveBeenCalledTimes(1);
    paid.mockRestore();
    rejected.mockRestore();
  });

  it("staff and guardians are notified through the existing dispatcher (submission → staff, rejection → guardian)", async () => {
    const fx = await setupSchool();
    const notifier = app.get(EventNotifierService);
    const submitted = vi.spyOn(notifier, "bankTransferSubmitted");
    const { invoiceId } = await makeInvoice(fx, 30_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 30_000_00);
    await vi.waitFor(() => expect(submitted).toHaveBeenCalledWith({ schoolId: fx.schoolId, claimId }));
    submitted.mockRestore();
  });

  // ─── 11. regression guards ─────────────────────────────────────────────────

  it("manual payments, other methods and approved-claim payments coexist on one invoice", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 90_000_00);
    await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId, amount: 30_000_00, method: "CASH", paidAt: new Date().toISOString() }, reqCtx);
    await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId, amount: 20_000_00, method: "BANK_TRANSFER", reference: "OLD-REF-1", paidAt: new Date().toISOString() }, reqCtx);
    const { claimId } = await pendingClaim(fx, invoiceId, 40_000_00);
    expect((await approve(fx.owner, claimId, approveBody(40_000_00))).body.invoiceStatus).toBe("PAID");
    // an existing manual bank transfer with no matching claim is still recordable (guard only consults approved claims)
    const fx2 = await setupSchool();
    const i2 = await makeInvoice(fx2, 10_000_00);
    expect((await request(app.getHttpServer()).post("/api/v1/payments/manual").set(auth(fx2.owner)).send({ invoiceId: i2.invoiceId, amount: 5_000_00, method: "BANK_TRANSFER", reference: "ANY-REF", paidAt: new Date().toISOString() })).status).toBe(201);
  });

  it("amount discrepancies on the parent's checkout view are reported, not hidden", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const co = await checkout(fx, invoiceId);
    await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId, amount: 25_000_00, method: "CASH", paidAt: new Date().toISOString() }, reqCtx);
    const av = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(fx.parent));
    expect(av.body.openCheckout).toMatchObject({ id: co.body.id, expectedKobo: 100_000_00, currentPayableKobo: 75_000_00, amountChangedSinceIssued: true });
  });
});
