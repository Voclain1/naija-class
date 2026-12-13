import { randomUUID } from "node:crypto";

import { InvoiceGenerationService } from "../invoices/invoice-generation.service.js";
import { PortalInvoicesService } from "../portal-finance/portal-invoices.service.js";
import { createServer, type Server } from "node:net";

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
import { ReceiptRetryService } from "../payments/receipt-retry.service.js";
import { DashboardModule } from "../dashboard/dashboard.module.js";
import { FinanceModule } from "../finance/finance.module.js";
import { PortalFinanceModule } from "../portal-finance/portal-finance.module.js";
import { SchoolsModule } from "../schools/schools.module.js";
import { BankTransfersModule } from "./bank-transfers.module.js";
import { ProofScanService, staticScan } from "./proof-scan.service.js";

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
  isConfigured: () => true,
  verifyTransaction: vi.fn(),
  initializeTransaction: vi.fn(),
};

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]); // CRC is not checked by the scan
}
// Structurally complete files: signature + header chunk … end chunk; JPEG ends FFD9; PDF ends %%EOF.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", Buffer.alloc(13, 1)), chunk("IDAT", Buffer.alloc(32, 2)), chunk("IEND", Buffer.alloc(0))]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2), Buffer.from([0xff, 0xd9])]);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);

const runId = Math.random().toString(36).slice(2, 8);
const PASSWORD = "Correct-Horse-9";
const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };

describe("Direct Bank Transfer (integration)", () => {
  let app: INestApplication;
  let storage: StorageService;
  let payments: PaymentsService;
  let scanner: ProofScanService;
  let retry: ReceiptRetryService;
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
  // staff helpers
  const S = (path = "") => `/api/v1/finance/bank-transfers${path}`;
  const approve = (token: string, id: string, body: Record<string, unknown>) =>
    request(app.getHttpServer()).post(S(`/${id}/approve`)).set(auth(token)).send(body);
  const reject = (token: string, id: string, body: Record<string, unknown>) =>
    request(app.getHttpServer()).post(S(`/${id}/reject`)).set(auth(token)).send(body);
  let txn = 0;
  const approveBody = (verified: number, extra: Record<string, unknown> = {}) => ({
    verifiedAmountKobo: verified,
    bankTransactionId: `NIP2026${runId}${(txn += 1)}`.toUpperCase(), // a SPECIFIC reference (v1.2: ≥ 8 chars, ≥ 4 digits)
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
      imports: [ConfigModule.forRoot({ isGlobal: true }), MockRedisAuthModule, StorageModule, BankTransfersModule, SchoolsModule, FinanceModule, PortalFinanceModule, DashboardModule],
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
    scanner = app.get(ProofScanService);
    retry = app.get(ReceiptRetryService, { strict: false });
  });

  afterAll(async () => {
    await app.close();
    for (const id of schools) {
      // Posted payments are RESTRICT-protected by design; clean the whole graph.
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
    const { invoiceId } = await makeInvoice(fx, 145_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 145_000_00);
    await withTenant(fx.schoolId, (db) => db.invoice.update({ where: { id: invoiceId }, data: { status: "CANCELLED" } }));

    const portal = new PortalInvoicesService();
    const familyList = () => portal.listForStudent({ sessionId: "s", schoolId: fx.schoolId, guardianId: fx.guardianId }, fx.studentId);
    const family = await familyList();
    expect(family.data.some(({ id }) => id === invoiceId)).toBe(false);
    expect(family.withdrawnPendingTransferCount).toBe(1);
    const lifecycle = new InvoiceGenerationService();
    expect(await lifecycle.manageLifecycle({ sessionId: "s", schoolId: fx.schoolId, userId: fx.ownerId },
      [invoiceId], "archive", undefined, "127.0.0.1")).toEqual([{ id: invoiceId, outcome: "financial_dependencies" }]);

    const queue = await request(app.getHttpServer()).get(S("?status=PENDING")).set(auth(fx.bursar));
    expect(queue.status).toBe(200);
    expect(queue.body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: claimId, invoiceId, status: "PENDING", invoiceStatus: "CANCELLED", claimedKobo: 145_000_00 }),
    ]));
    const parentView = await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(fx.parent));
    expect(parentView.status).toBe(200);
    expect(parentView.body).toMatchObject({ status: "PENDING" });

    expect((await checkout(fx, invoiceId)).body.error.code).toBe("INVOICE_NOT_PAYABLE"); // no NEW checkouts
    const body = approveBody(145_000_00);
    const refused = await approve(fx.owner, claimId, body);
    expect(refused.body.error).toMatchObject({ code: "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED", details: { appliedKobo: 0, unappliedKobo: 145_000_00 } });
    const ok = await approve(fx.owner, claimId, { ...body, confirmUnapplied: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ appliedKobo: 0, unappliedKobo: 145_000_00, receiptIssued: false });
    expect(await inv(fx, invoiceId)).toEqual({ status: "CANCELLED", totalPaid: 0 });
    const ex = await withTenant(fx.schoolId, (db) => db.paystackPaymentException.findFirstOrThrow({ where: { schoolId: fx.schoolId, invoiceId } }));
    expect(ex.reason).toBe("CLOSED_INVOICE");
    const reconciled = await familyList();
    expect(reconciled.withdrawnPendingTransferCount).toBeUndefined();
    expect(reconciled.historicalReceipts).toMatchObject([{ appliedKobo: 0, unappliedKobo: 145_000_00, receiptAvailable: false }]);
  });

  // ─── 5. duplicates and idempotency ─────────────────────────────────────────

  it("duplicate bank transaction: cannot post twice across invoices, nor against a manual payment, nor the other way round", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 50_000_00);
    const b = await makeInvoice(fx, 50_000_00);
    const ca = await pendingClaim(fx, a.invoiceId, 50_000_00);
    const cb = await pendingClaim(fx, b.invoiceId, 50_000_00, undefined, "ABC-123");

    const body = approveBody(50_000_00, { bankTransactionId: `nip 2026 ${runId} dup 1` });
    expect((await approve(fx.owner, ca.claimId, body)).status).toBe(200);
    // same id (different case/spacing) on ANOTHER invoice
    const dup = await approve(fx.owner, cb.claimId, { ...body, bankTransactionId: `NIP2026${runId}DUP1` });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    expect(await inv(fx, b.invoiceId)).toEqual({ status: "ISSUED", totalPaid: 0 });

    // manual payment path refuses an id the claims flow already posted…
    const manual = await request(app.getHttpServer()).post("/api/v1/payments/manual").set(auth(fx.owner)).send({ invoiceId: b.invoiceId, amount: 50_000_00, method: "BANK_TRANSFER", reference: `NIP2026${runId}DUP1`, paidAt: new Date().toISOString() });
    expect(manual.status).toBe(409);
    expect(manual.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");

    // …and approval refuses an id a manual payment already used.
    await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId: b.invoiceId, amount: 10_000_00, method: "BANK_TRANSFER", reference: `MANUAL-7712345`, paidAt: new Date().toISOString() }, reqCtx);
    const viaManual = await approve(fx.owner, cb.claimId, approveBody(40_000_00, { bankTransactionId: "manual-7712345" }));
    expect(viaManual.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    // the parent-typed reference of a pending claim is flagged for the reviewer
    await withTenant(fx.schoolId, (db) => db.bankTransferClaim.update({ where: { id: cb.claimId }, data: { bankReference: "MANUAL-7712345" } }));
    const flagged = await request(app.getHttpServer()).get(S(`/${cb.claimId}`)).set(auth(fx.owner));
    expect(flagged.body.possibleDuplicate).toBe(true);
  });

  it("a manual bank-transfer reference with spaces, letter s and lower case is matched exactly like a claim's id", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 50_000_00);
    const b = await makeInvoice(fx, 50_000_00);
    // Recorded by hand the way a bursar types it: lower case, with spaces and an "s".
    await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId: a.invoiceId, amount: 10_000_00, method: "BANK_TRANSFER", reference: "first bank  sess 9931 ab", paidAt: new Date().toISOString() }, reqCtx);
    const { claimId } = await pendingClaim(fx, b.invoiceId, 40_000_00, undefined, "FIRSTBANK-SESS-9931");
    const r = await approve(fx.owner, claimId, approveBody(40_000_00, { bankTransactionId: "FIRSTBANKSESS9931AB" }));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    // and a genuinely different id with the same letters is not a duplicate
    expect((await approve(fx.owner, claimId, approveBody(40_000_00, { bankTransactionId: "FIRSTBANKSESS9931AC" }))).status).toBe(200);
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

    // The old checkout is superseded: no longer "open", no account details shown again.
    const av = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(fx.parent));
    expect(av.body.openCheckout).toBeNull();
    expect(av.body.supersededCheckout).toMatchObject({ id: co.body.id, referenceCode: co.body.referenceCode });
    expect(JSON.stringify(av.body.supersededCheckout)).not.toContain("0123456789");

    // Claiming against it without saying "I paid the old account" is refused…
    const noAck = await submit(fx.parent, co.body.id, { amountKobo: 50_000_00 });
    expect(noAck.status).toBe(409);
    expect(noAck.body.error.code).toBe("BANK_TRANSFER_DESTINATION_CHANGED");
    // …with it, the claim is accepted and flagged: the money may already be in the old account.
    const cl = await submit(fx.parent, co.body.id, { amountKobo: 50_000_00 }, { paidToPreviousAccount: true });
    expect(cl.status).toBe(201);
    expect(cl.body.paidToPreviousAccount).toBe(true);
    const d = await request(app.getHttpServer()).get(S(`/${cl.body.id}`)).set(auth(fx.bursar));
    expect(d.body).toMatchObject({ destinationChanged: true, paidToPreviousAccount: true, destination: { accountNumber: "0123456789" } });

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
  // ═══ Release hardening (PR #580, v1.1) ═══════════════════════════════════════

  // ── helpers ─────────────────────────────────────────────────────────────────
  const PUB = (token: string, path = "") => `/api/v1/public/pay/${token}${path}`;
  async function makeLink(fx: Fx, invoiceId: string, body: Record<string, unknown> = {}, token = fx.bursar) {
    return request(app.getHttpServer()).post(`/api/v1/finance/invoices/${invoiceId}/public-links`).set(auth(token)).send(body);
  }
  function pubSubmit(
    linkToken: string,
    checkoutId: string,
    f: { amountKobo: number; payerName?: string; transferredAt?: string },
    o: { key?: string | null; file?: { buf: Buffer; name?: string; type?: string }; paidToPreviousAccount?: boolean } = {},
    path = `/bank-transfer/checkouts/${checkoutId}/claims`,
  ) {
    let r = request(app.getHttpServer()).post(PUB(linkToken, path));
    const key = o.key === undefined ? randomUUID() : o.key;
    if (key) r = r.set("Idempotency-Key", key);
    r = r
      .field("amountKobo", String(f.amountKobo))
      .field("payerName", f.payerName ?? "Chinedu Obi")
      .field("transferredAt", f.transferredAt ?? new Date(Date.now() - 3_600_000).toISOString());
    if (o.paidToPreviousAccount) r = r.field("paidToPreviousAccount", "true");
    if (o.file) r = r.attach("proof", o.file.buf, { filename: o.file.name ?? "proof.png", contentType: o.file.type ?? "image/png" });
    return r;
  }
  /** A link, a checkout through it and a pending claim made through it. */
  async function publicClaim(fx: Fx, invoiceId: string, amount: number, installmentId?: string) {
    const link = await makeLink(fx, invoiceId, installmentId ? { installmentId } : {});
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const co = await request(app.getHttpServer()).post(PUB(link.body.token, "/bank-transfer/checkout")).send(installmentId ? { installmentId } : {});
    expect(co.status, JSON.stringify(co.body)).toBe(201);
    const cl = await pubSubmit(link.body.token, co.body.id, { amountKobo: amount }, { file: { buf: PNG } });
    expect(cl.status, JSON.stringify(cl.body)).toBe(201);
    return { token: link.body.token as string, linkId: link.body.id as string, checkoutId: co.body.id as string, claimId: cl.body.id as string };
  }
  /** Every xref offset must point at its object: a structurally valid PDF. */
  function assertValidPdf(pdf: Buffer): string {
    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-1.")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    const start = Number(/startxref\n(\d+)/.exec(text)![1]);
    expect(text.slice(start, start + 4)).toBe("xref");
    const entries = [...text.slice(start).matchAll(/^(\d{10}) \d{5} n $/gm)];
    expect(entries.length).toBeGreaterThanOrEqual(6);
    entries.forEach((m, i) => expect(text.slice(Number(m[1]), Number(m[1]) + 8)).toMatch(new RegExp(`^${i + 1} 0 obj`)));
    return text;
  }
  const jsonOf = (x: unknown) => JSON.stringify(x);

  // ── P0: public checkout ─────────────────────────────────────────────────────

  it("public link: issued by finance staff only, shown once, stored only as a hash", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    expect((await makeLink(fx, invoiceId, {}, fx.teacher)).status).toBe(403);
    expect((await request(app.getHttpServer()).post(`/api/v1/finance/invoices/${invoiceId}/public-links`).send({})).status).toBe(401);
    expect((await makeLink(fx, invoiceId, { validityDays: 61 })).status).toBe(400);
    expect((await makeLink(fx, invoiceId, { surprise: true })).status).toBe(400);

    const r = await makeLink(fx, invoiceId, { validityDays: 7 });
    expect(r.status).toBe(201);
    expect(r.body.token).toMatch(new RegExp(`^${fx.schoolId}\\.[A-Za-z0-9_-]{43}$`));
    expect(r.body.url).toContain(`/pay/${r.body.token}`);
    expect(new Date(r.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 6.9 * 86_400_000);
    expect(new Date(r.body.expiresAt).getTime()).toBeLessThan(Date.now() + 7.1 * 86_400_000);

    const row = await withTenant(fx.schoolId, (db) => db.publicPaymentLink.findUniqueOrThrow({ where: { id: r.body.id } }));
    expect(jsonOf(row)).not.toContain(r.body.token.split(".")[1]); // the secret is nowhere in the row
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const audits = await withTenant(fx.schoolId, (db) => db.auditLog.findMany({ where: { schoolId: fx.schoolId, entityId: r.body.id } }));
    expect(audits.map((a) => a.action)).toContain("public-payment-link.create");
    expect(jsonOf(audits)).not.toContain(r.body.token.split(".")[1]);

    const list = await request(app.getHttpServer()).get(`/api/v1/finance/invoices/${invoiceId}/public-links`).set(auth(fx.bursar));
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ id: r.body.id, status: "ACTIVE", revokedAt: null });
    expect(jsonOf(list.body)).not.toContain(r.body.token);

    // not for cancelled, paid or foreign invoices
    const other = await setupSchool();
    expect((await makeLink(other, invoiceId, {}, other.owner)).status).toBe(404);
    await withTenant(fx.schoolId, (db) => db.invoice.update({ where: { id: invoiceId }, data: { status: "CANCELLED" } }));
    expect((await makeLink(fx, invoiceId)).body.error.code).toBe("INVOICE_NOT_PAYABLE");
  });

  it("public page: discloses only what paying needs — no ids, contacts or bank details before a checkout", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { token } = (await makeLink(fx, invoiceId)).body;
    const r = await request(app.getHttpServer()).get(PUB(token));
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toContain("no-store");
    expect(r.body).toMatchObject({
      studentDisplayName: "Ada O.",
      invoiceState: "PAYABLE",
      targets: [{ installmentId: null, label: "Whole invoice", payableKobo: 100_000_00 }],
      methods: { bankTransfer: { available: true, unavailableReason: null }, paystack: { available: false, url: null } },
      openCheckout: null,
      supersededCheckout: null,
      claims: [],
    });
    expect(r.body.schoolName).toContain("BT School");
    const text = jsonOf(r.body);
    for (const secret of [fx.studentId, invoiceId, fx.guardianId, fx.schoolId, "Ngozi", "Obi", "ADM-", "0123456789", "GTBank", "+234"]) {
      expect(text, `leaked ${secret}`).not.toContain(secret);
    }
  });

  it("public flow end to end: pick bank transfer → bank details → claim with proof → staff approve → status → receipt PDF", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 120_000_00);
    const { token } = (await makeLink(fx, invoiceId)).body;

    const co = await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({});
    expect(co.status).toBe(201);
    expect(co.body).toMatchObject({ expectedKobo: 120_000_00, destination: { bankName: "GTBank", accountNumber: "0123456789" }, superseded: false });
    expect(co.body.invoiceId).toBeUndefined();
    // same open checkout again (idempotent), and the page now carries it
    expect((await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({})).body.id).toBe(co.body.id);
    expect((await request(app.getHttpServer()).get(PUB(token))).body.openCheckout.id).toBe(co.body.id);

    const key = randomUUID();
    const when = new Date(Date.now() - 600_000).toISOString();
    const cl = await pubSubmit(token, co.body.id, { amountKobo: 120_000_00, transferredAt: when }, { key, file: { buf: PNG } });
    expect(cl.status).toBe(201);
    expect(cl.body).toMatchObject({ status: "PENDING", hasProof: true, proofStatus: "CLEAN", claimedKobo: 120_000_00 });
    expect(cl.body.invoiceId).toBeUndefined();
    // retry = same claim; pending changes nothing
    const again = await pubSubmit(token, co.body.id, { amountKobo: 120_000_00, transferredAt: when }, { key, file: { buf: PNG } });
    expect([again.status, again.body.id]).toEqual([200, cl.body.id]);
    expect(await inv(fx, invoiceId)).toEqual({ status: "ISSUED", totalPaid: 0 });
    expect((await request(app.getHttpServer()).get(PUB(token, `/claims/${cl.body.id}/receipt.pdf`))).status).toBe(404); // nothing to receipt yet

    // staff sees it as a public-link claim and approves
    const staff = await request(app.getHttpServer()).get(S(`/${cl.body.id}`)).set(auth(fx.bursar));
    expect(staff.body).toMatchObject({ status: "PENDING", viaPublicLink: true, guardianName: "", payerName: "Chinedu Obi" });
    const ok = await approve(fx.bursar, cl.body.id, approveBody(120_000_00));
    expect(ok.body).toMatchObject({ invoiceStatus: "PAID", receiptIssued: true });

    const status = await request(app.getHttpServer()).get(PUB(token, `/bank-transfer/claims/${cl.body.id}`));
    expect(status.body).toMatchObject({ status: "APPROVED", confirmedKobo: 120_000_00, appliedKobo: 120_000_00, receiptAvailable: true });
    const page = await request(app.getHttpServer()).get(PUB(token));
    expect(page.body).toMatchObject({ invoiceState: "PAID", targets: [{ payableKobo: 0 }] });
    expect(page.body.methods.bankTransfer.available).toBe(false);
    expect((await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({})).body.error.code).toBe("INVOICE_ALREADY_PAID");

    const pdf = await request(app.getHttpServer()).get(PUB(token, `/claims/${cl.body.id}/receipt.pdf`)).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["content-disposition"]).toMatch(/^attachment; filename="receipt-[A-Za-z0-9-]+\.pdf"$/);
    expect(pdf.headers["cache-control"]).toBe("no-store");
    expect(pdf.headers["x-content-type-options"]).toBe("nosniff");
    const text = assertValidPdf(pdf.body as Buffer);
    expect(text).toContain(ok.body.receiptNumber);
    expect(text).toContain("Ada Obi");
    expect(text).toContain("NGN 120,000.00");
    expect(text).toContain("Bank transfer");
  });

  it("public link tokens: malformed/unknown are 404, expired and revoked are 410 on every route, other schools' ids never resolve", async () => {
    const fx = await setupSchool();
    const other = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const made = await makeLink(fx, invoiceId);
    const { token, id } = made.body;
    const secret = token.split(".")[1];

    for (const bad of ["nonsense", `${fx.schoolId}.short`, `${fx.schoolId}.${"A".repeat(43)}`, `${other.schoolId}.${secret}`, `${randomUUID()}.${secret}`, `${fx.schoolId}.${secret}x`, `../${secret}`]) {
      const r = await request(app.getHttpServer()).get(PUB(encodeURIComponent(bad)));
      expect([r.status, bad]).toEqual([404, bad]);
      expect(r.body.error.code).toBe("NOT_FOUND");
    }

    // expired
    await withTenant(fx.schoolId, (db) => db.publicPaymentLink.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } }));
    const routes = [
      () => request(app.getHttpServer()).get(PUB(token)),
      () => request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({}),
      () => request(app.getHttpServer()).get(PUB(token, `/bank-transfer/claims/${randomUUID()}`)),
      () => request(app.getHttpServer()).get(PUB(token, `/claims/${randomUUID()}/receipt.pdf`)),
    ];
    for (const call of routes) {
      const r = await call();
      expect(r.status).toBe(410);
      expect(r.body.error.code).toBe("PAYMENT_LINK_EXPIRED");
    }
    expect((await request(app.getHttpServer()).get(`/api/v1/finance/invoices/${invoiceId}/public-links`).set(auth(fx.bursar))).body[0].status).toBe("EXPIRED");

    // revoked: stops the very next request, audited, idempotent, staff-only
    await withTenant(fx.schoolId, (db) => db.publicPaymentLink.update({ where: { id }, data: { expiresAt: new Date(Date.now() + 86_400_000) } }));
    expect((await request(app.getHttpServer()).get(PUB(token))).status).toBe(200);
    expect((await request(app.getHttpServer()).post(`/api/v1/finance/public-links/${id}/revoke`).set(auth(fx.teacher))).status).toBe(403);
    expect((await request(app.getHttpServer()).post(`/api/v1/finance/public-links/${id}/revoke`).set(auth(other.owner))).status).toBe(404);
    const rev = await request(app.getHttpServer()).post(`/api/v1/finance/public-links/${id}/revoke`).set(auth(fx.bursar));
    expect(rev.body.status).toBe("REVOKED");
    await request(app.getHttpServer()).post(`/api/v1/finance/public-links/${id}/revoke`).set(auth(fx.bursar));
    for (const call of routes) expect((await call()).status).toBe(410);
    expect(await withTenant(fx.schoolId, (db) => db.auditLog.count({ where: { schoolId: fx.schoolId, action: "public-payment-link.revoke", entityId: id } }))).toBe(1);
  });

  it("a revoked link cannot submit even with a checkout it already holds", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const link = (await makeLink(fx, invoiceId)).body;
    const co = await request(app.getHttpServer()).post(PUB(link.token, "/bank-transfer/checkout")).send({});
    await request(app.getHttpServer()).post(`/api/v1/finance/public-links/${link.id}/revoke`).set(auth(fx.bursar));
    expect((await pubSubmit(link.token, co.body.id, { amountKobo: 50_000_00 })).status).toBe(410);
    expect(await withTenant(fx.schoolId, (db) => db.bankTransferClaim.count({ where: { schoolId: fx.schoolId } }))).toBe(0);
  });

  it("an instalment link offers, and accepts, only that instalment", async () => {
    const fx = await setupSchool();
    const { invoiceId, installmentIds } = await makeInvoice(fx, 100_000_00, { installments: [60_000_00, 40_000_00] });
    expect((await makeLink(fx, invoiceId, { installmentId: randomUUID() })).status).toBe(404);
    const { token } = (await makeLink(fx, invoiceId, { installmentId: installmentIds[1] })).body;
    const page = await request(app.getHttpServer()).get(PUB(token));
    expect(page.body.targets).toEqual([{ installmentId: installmentIds[1], label: expect.stringContaining("Instalment 2"), payableKobo: 40_000_00 }]);
    // the whole invoice and the other instalment are refused; the locked one works
    expect((await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({})).status).toBe(201);
    expect((await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({ installmentId: installmentIds[0] })).status).toBe(404);
    const co = await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({ installmentId: installmentIds[1] });
    expect(co.body).toMatchObject({ installmentId: installmentIds[1], expectedKobo: 40_000_00 });
  });

  it("claims are visible only through the link that made them; idempotency keys are per link; guardian and public claims do not mix", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const a = await publicClaim(fx, invoiceId, 100_000_00);
    const b = (await makeLink(fx, invoiceId)).body; // a second link for the same invoice
    expect((await request(app.getHttpServer()).get(PUB(b.token, `/bank-transfer/claims/${a.claimId}`))).status).toBe(404);
    expect((await request(app.getHttpServer()).get(PUB(b.token))).body.claims).toEqual([]);
    expect((await pubSubmit(b.token, a.checkoutId, { amountKobo: 1_000 })).status).toBe(404); // not B's checkout
    expect((await pubSubmit(b.token, "", { amountKobo: 1_000 }, {}, `/bank-transfer/claims/${a.claimId}/resubmit`)).status).toBe(404);
    // a parent's own (guardian) claim is not exposed to a link, and a link's claim is not B's
    const g = await pendingClaim(fx, invoiceId, 5_000_00);
    expect((await request(app.getHttpServer()).get(PUB(a.token, `/bank-transfer/claims/${g.claimId}`))).status).toBe(404);
    // the same Idempotency-Key on two links never replays the other's claim
    const coB = await request(app.getHttpServer()).post(PUB(b.token, "/bank-transfer/checkout")).send({});
    const sharedKey = randomUUID();
    const when = new Date(Date.now() - 100_000).toISOString();
    const c1 = await pubSubmit(a.token, (await request(app.getHttpServer()).post(PUB(a.token, "/bank-transfer/checkout")).send({})).body.id, { amountKobo: 70_000, transferredAt: when }, { key: sharedKey });
    expect([201, 409]).toContain(c1.status); // A already has a pending claim on this checkout
    const c2 = await pubSubmit(b.token, coB.body.id, { amountKobo: 70_000, transferredAt: when }, { key: sharedKey });
    expect(c2.status).toBe(201);
    expect(c2.body.id).not.toBe(a.claimId);
    // link-bound receipt: B cannot pull A's receipt
    await approve(fx.owner, a.claimId, approveBody(100_000_00));
    expect((await request(app.getHttpServer()).get(PUB(b.token, `/claims/${a.claimId}/receipt.pdf`))).status).toBe(404);
    expect((await request(app.getHttpServer()).get(PUB(a.token, `/claims/${a.claimId}/receipt.pdf`))).status).toBe(200);
  });

  it("claims through one link are capped per day, and a superseded checkout needs the 'already paid' statement here too", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const link = (await makeLink(fx, invoiceId)).body;
    const co = await request(app.getHttpServer()).post(PUB(link.token, "/bank-transfer/checkout")).send({});
    for (let i = 0; i < 10; i += 1) {
      const cl = await pubSubmit(link.token, co.body.id, { amountKobo: 1_000 + i });
      expect(cl.status, `claim ${i}`).toBe(201);
      await reject(fx.owner, cl.body.id, { reasonCode: "NOT_RECEIVED" });
    }
    const eleventh = await pubSubmit(link.token, co.body.id, { amountKobo: 5_000 });
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.error.code).toBe("PUBLIC_LINK_LIMIT");

    const fx2 = await setupSchool();
    const i2 = await makeInvoice(fx2, 50_000_00);
    const l2 = (await makeLink(fx2, i2.invoiceId)).body;
    const c2 = await request(app.getHttpServer()).post(PUB(l2.token, "/bank-transfer/checkout")).send({});
    await request(app.getHttpServer()).put("/api/v1/finance/bank-transfer/settings").set(auth(fx2.owner)).send({ accountNumber: "5555555555", currentPassword: PASSWORD });
    const page = await request(app.getHttpServer()).get(PUB(l2.token));
    expect(page.body.openCheckout).toBeNull();
    expect(page.body.supersededCheckout).toMatchObject({ id: c2.body.id });
    expect(jsonOf(page.body)).not.toContain("0123456789");
    expect((await pubSubmit(l2.token, c2.body.id, { amountKobo: 50_000_00 })).body.error.code).toBe("BANK_TRANSFER_DESTINATION_CHANGED");
    expect((await pubSubmit(l2.token, c2.body.id, { amountKobo: 50_000_00 }, { paidToPreviousAccount: true })).status).toBe(201);
    const fresh = await request(app.getHttpServer()).post(PUB(l2.token, "/bank-transfer/checkout")).send({});
    expect(fresh.body.destination).toMatchObject({ accountNumber: "5555555555" });
  });

  it("method selection independently reflects current Paystack and bank-transfer availability", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    await withTenant(fx.schoolId, (db) =>
      db.paymentLink.create({
        data: {
          schoolId: fx.schoolId, invoiceId, amount: 50_000_00, status: "LIVE", createdBy: fx.ownerId,
          requestCode: `PRQ_${runId}${n}`, hostedUrl: "https://paystack.com/pay/existing-link", expiresAt: new Date(Date.now() + 86_400_000),
        },
      }),
    );
    const { token } = (await makeLink(fx, invoiceId)).body;
    expect((await request(app.getHttpServer()).get(PUB(token))).body.methods.paystack.available).toBe(false);
    await basePrisma.school.update({
      where: { id: fx.schoolId }, data: { paystackPaymentsEnabled: true, paystackSubaccountCode: "ACCT_fictional" },
    });
    let page = await request(app.getHttpServer()).get(PUB(token));
    expect(page.body.methods.paystack).toEqual({ available: true, url: null, startsOnDemand: true });
    expect(page.body.methods.bankTransfer.available).toBe(true);

    await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({});
    const links = await withTenant(fx.schoolId, (db) => db.paymentLink.findMany({ where: { schoolId: fx.schoolId } }));
    expect(links).toHaveLength(1); // untouched: same row, same status, same URL
    expect(links[0]).toMatchObject({ status: "LIVE", hostedUrl: "https://paystack.com/pay/existing-link" });
    expect(paystackStub.initializeTransaction).not.toHaveBeenCalled();

    await basePrisma.school.update({ where: { id: fx.schoolId }, data: { featureSwitches: {} } });
    page = await request(app.getHttpServer()).get(PUB(token));
    expect(page.body.methods.bankTransfer).toEqual({ available: false, unavailableReason: "FEATURE_OFF" });
    expect(page.body.methods.paystack.available).toBe(true);
    expect(page.body.targets).toEqual([expect.objectContaining({ payableKobo: 50_000_00 })]);
    await basePrisma.school.update({ where: { id: fx.schoolId }, data: { paystackPaymentsEnabled: false } });
    expect((await request(app.getHttpServer()).get(PUB(token))).body.methods.paystack.available).toBe(false);
    expect((await request(app.getHttpServer()).post(PUB(token, "/online")).send({ requestId: randomUUID() })).status).toBe(409);
    expect((await request(app.getHttpServer()).post(PUB(token, "/bank-transfer/checkout")).send({})).body.error.code).toBe("BANK_TRANSFER_UNAVAILABLE");
  });

  it("reserves one explicit online attempt, verifies the provider and scopes the receipt to its link", async () => {
    const fx = await setupSchool({ enabled: false });
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    await basePrisma.school.update({
      where: { id: fx.schoolId }, data: { paystackPaymentsEnabled: true, paystackSubaccountCode: "ACCT_fictional" },
    });
    const { token } = (await makeLink(fx, invoiceId)).body;
    const other = (await makeLink(fx, invoiceId)).body.token;
    let reference = "";
    paystackStub.initializeTransaction.mockClear().mockImplementation(async (input) => {
      reference = input.reference;
      return { reference, authorization_url: "https://checkout.paystack.com/fictional" };
    });
    const body = { requestId: randomUUID(), amountKobo: 20_000_00 };
    const attempts = await Promise.all([0, 1].map(() => request(app.getHttpServer()).post(PUB(token, "/online")).send(body)));
    expect(attempts.map((r) => r.status)).toEqual([200, 200]);
    const id = attempts[0]!.body.attemptId;
    expect(attempts[1]!.body.attemptId).toBe(id);
    expect(paystackStub.initializeTransaction).toHaveBeenCalledTimes(1);
    expect(paystackStub.initializeTransaction).toHaveBeenCalledWith(expect.objectContaining({
      subaccount: "ACCT_fictional", amount: body.amountKobo, callbackUrl: expect.stringMatching(/\/pay\/return$/),
    }));
    const verify = `/online/${id}/verify`;
    const receipt = `/online/${id}/receipt.pdf`;
    expect((await request(app.getHttpServer()).post(PUB(other, verify))).status).toBe(404);
    expect((await request(app.getHttpServer()).get(PUB(token, receipt))).status).toBe(404);
    paystackStub.verifyTransaction.mockResolvedValue({ reference, status: "pending" });
    expect((await request(app.getHttpServer()).post(PUB(token, verify))).body.status).toBe("PENDING");
    paystackStub.verifyTransaction.mockResolvedValue({
      reference, status: "success", amount: body.amountKobo, currency: "NGN", paid_at: new Date().toISOString(),
    });
    const verified = await request(app.getHttpServer()).post(PUB(token, verify));
    expect(verified.body).toMatchObject({ status: "SUCCESS", allocatedKobo: body.amountKobo });
    expect(await inv(fx, invoiceId)).toEqual({ status: "PARTIALLY_PAID", totalPaid: body.amountKobo });
    expect((await request(app.getHttpServer()).get(PUB(other, receipt))).status).toBe(404);
    expect((await request(app.getHttpServer()).get(PUB(token, receipt))).headers["content-type"]).toContain("application/pdf");
  });

  it("does not repeat initialization after an ambiguous provider response", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    await basePrisma.school.update({
      where: { id: fx.schoolId }, data: { paystackPaymentsEnabled: true, paystackSubaccountCode: "ACCT_fictional" },
    });
    const { token } = (await makeLink(fx, invoiceId)).body;
    paystackStub.initializeTransaction.mockClear().mockRejectedValueOnce(new Error("Timeout"));
    const body = { requestId: randomUUID() };
    const first = await request(app.getHttpServer()).post(PUB(token, "/online")).send(body);
    expect(first.body).toMatchObject({ status: "PENDING", authorizationUrl: null });
    expect((await request(app.getHttpServer()).post(PUB(token, "/online")).send(body)).body).toEqual(first.body);
    expect(paystackStub.initializeTransaction).toHaveBeenCalledTimes(1);
    expect((await request(app.getHttpServer()).post(PUB(token, "/online")).send({ requestId: randomUUID() })).body.error.code)
      .toBe("PAYMENT_ALREADY_IN_PROGRESS");
  });

  it("binds online instalments and reconciles a late capture after bank credit and revocation", async () => {
    const fx = await setupSchool();
    const amount = 40_000_00;
    const { invoiceId, installmentIds } = await makeInvoice(fx, 100_000_00, { installments: [60_000_00, amount] });
    await basePrisma.school.update({
      where: { id: fx.schoolId }, data: { paystackPaymentsEnabled: true, paystackSubaccountCode: "ACCT_fictional" },
    });
    const link = (await makeLink(fx, invoiceId, { installmentId: installmentIds[1] })).body;
    const post = (body: object) => request(app.getHttpServer()).post(PUB(link.token, "/online")).send(body);
    expect((await post({ requestId: randomUUID(), installmentId: installmentIds[0] })).status).toBe(404);
    expect((await post({ requestId: randomUUID(), amountKobo: amount + 1 })).status).toBe(409);
    expect((await post({ requestId: randomUUID(), returnOrigin: "https://example.test" })).status).toBe(409);
    let reference = "";
    paystackStub.initializeTransaction.mockClear().mockImplementation(async (input) => {
      reference = input.reference;
      return { reference, authorization_url: "https://checkout.paystack.com/fixture" };
    });
    const started = await post({ requestId: randomUUID() });
    expect(started.body).toMatchObject({ status: "PENDING", amountKobo: amount });
    const transfer = await publicClaim(fx, invoiceId, amount, installmentIds[1]);
    const approved = await approve(fx.owner, transfer.claimId, approveBody(amount));
    expect(approved.status).toBe(200);
    const verify = `/online/${started.body.attemptId}/verify`;
    paystackStub.verifyTransaction.mockResolvedValue({ reference, status: "failed" });
    expect((await request(app.getHttpServer()).post(PUB(link.token, verify))).body.status).toBe("FAILED");
    await request(app.getHttpServer()).post(`/api/v1/finance/public-links/${link.id}/revoke`).set(auth(fx.bursar));
    expect((await request(app.getHttpServer()).post(PUB(link.token, verify))).status).toBe(410);
    const event = { event: "charge.success" as const,
      data: { reference, status: "success", amount, currency: "NGN", paid_at: new Date().toISOString() } };
    await Promise.all([payments.handleWebhook(event), payments.handleWebhook(event)]);
    const captured = await withTenant(fx.schoolId, (db) => db.payment.findUniqueOrThrow({ where: { id: started.body.attemptId } }));
    expect(captured).toMatchObject({ installmentId: installmentIds[1], status: "SUCCESS", allocatedKobo: 0, receiptNumber: null });
    expect(await inv(fx, invoiceId)).toEqual({ status: "PARTIALLY_PAID", totalPaid: amount });
    const exceptions = await withTenant(fx.schoolId, (db) => db.paystackPaymentException.findMany({
      where: { schoolId: fx.schoolId, invoiceId, reference },
    }));
    expect(exceptions).toMatchObject([{ reason: "INSTALLMENT_OVERPAYMENT", unappliedKobo: amount }]);
  });

  // ── P0: bank account security ───────────────────────────────────────────────

  it("PATCH /schools/me: changing the destination needs the password; identical values and other fields do not; the password is never stored", async () => {
    const fx = await setupSchool();
    const url = "/api/v1/schools/me";
    const patch = (body: Record<string, unknown>, token = fx.owner) => request(app.getHttpServer()).patch(url).set(auth(token)).send(body);
    const stored = () => basePrisma.school.findUniqueOrThrow({ where: { id: fx.schoolId }, select: { bankName: true, bankAccountName: true, bankAccountNumber: true, motto: true } });

    // each destination field, without / with a wrong password: refused, nothing written
    for (const body of [{ bankAccountNumber: "9999999999" }, { bankName: "Evil Bank" }, { bankAccountName: "Thief Ltd" }, { bankAccountNumber: null }]) {
      for (const extra of [{}, { currentPassword: "wrong-wrong-1" }]) {
        const r = await patch({ ...body, ...extra });
        expect([r.status, r.body.error?.code]).toEqual([403, "REAUTHENTICATION_REQUIRED"]);
      }
    }
    expect(await stored()).toMatchObject({ bankName: "GTBank", bankAccountNumber: "0123456789" });
    expect((await patch({ bankAccountNumber: "9999999999" }, fx.bursar)).status).toBe(403); // role gate, unchanged
    expect((await patch({ bankAccountNumber: "9999999999", currentPassword: PASSWORD }, fx.teacher)).status).toBe(403);

    // password alone is not a change; a non-bank field needs none; identical values need none
    expect((await patch({ currentPassword: PASSWORD })).status).toBe(400);
    expect((await patch({ motto: "Light" })).status).toBe(200);
    expect((await patch({ bankAccountNumber: "0123456789", bankName: "GTBank" })).status).toBe(200);
    expect((await patch({ bankDetailsEnabled: true })).status).toBe(200);

    // the right password makes the change, audited old → new, password nowhere
    const ok = await patch({ bankAccountNumber: "7777777777", currentPassword: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.body.bankAccountNumber).toBe("7777777777");
    expect(jsonOf(ok.body)).not.toContain(PASSWORD);
    const audits = await withTenant(fx.schoolId, (db) => db.auditLog.findMany({ where: { schoolId: fx.schoolId, action: "school.update" }, orderBy: { createdAt: "desc" } }));
    expect(audits[0]!.metadata).toMatchObject({ bankDetailsChange: { bankAccountNumber: { from: "0123456789", to: "7777777777" } } });
    expect(jsonOf(audits)).not.toContain(PASSWORD);
    expect(await stored()).toMatchObject({ bankAccountNumber: "7777777777", motto: "Light" });
  });

  it("a destination change supersedes every open checkout (A→B→A never revives one), audited with the count; unrelated edits do not", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const co = await checkout(fx, invoiceId);
    const patch = (body: Record<string, unknown>) => request(app.getHttpServer()).patch("/api/v1/schools/me").set(auth(fx.owner)).send(body);
    const supersededAt = () => withTenant(fx.schoolId, (db) => db.bankTransferCheckout.findUniqueOrThrow({ where: { id: co.body.id }, select: { supersededAt: true } }));

    expect((await patch({ motto: "unrelated" })).status).toBe(200);
    expect((await supersededAt()).supersededAt).toBeNull();

    expect((await patch({ bankAccountNumber: "8888888888", currentPassword: PASSWORD })).status).toBe(200);
    expect((await supersededAt()).supersededAt).not.toBeNull();
    const a = await withTenant(fx.schoolId, (db) => db.auditLog.findFirstOrThrow({ where: { schoolId: fx.schoolId, action: "bank-transfer.checkouts.superseded" } }));
    expect(a.metadata).toMatchObject({ count: 1, via: "patch-schools-me" });

    // back to the ORIGINAL account: the old checkout stays superseded
    expect((await patch({ bankAccountNumber: "0123456789", currentPassword: PASSWORD })).status).toBe(200);
    const av = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(fx.parent));
    expect(av.body.openCheckout).toBeNull();
    expect(av.body.supersededCheckout.id).toBe(co.body.id);
    expect(jsonOf(av.body)).not.toContain("0123456789");
    const fresh = await checkout(fx, invoiceId);
    expect(fresh.body.id).not.toBe(co.body.id);
    expect(fresh.body.superseded).toBe(false);

    // the settings endpoint supersedes through the same helper
    expect((await request(app.getHttpServer()).put("/api/v1/finance/bank-transfer/settings").set(auth(fx.owner)).send({ bankName: "Zenith", currentPassword: PASSWORD })).status).toBe(200);
    expect((await withTenant(fx.schoolId, (db) => db.bankTransferCheckout.findUniqueOrThrow({ where: { id: fresh.body.id }, select: { supersededAt: true } }))).supersededAt).not.toBeNull();
    // already-submitted claims and public links are untouched
    expect(await withTenant(fx.schoolId, (db) => db.publicPaymentLink.count({ where: { schoolId: fx.schoolId, revokedAt: { not: null } } }))).toBe(0);
  });

  // ── P0: receipts ────────────────────────────────────────────────────────────

  async function pdfOf(url: string, token?: string) {
    let r = request(app.getHttpServer()).get(url);
    if (token) r = r.set(auth(token));
    return r.buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
  }

  it("guardian receipt PDF: linked guardian only, scoped to the student AND the payment, any method; everything else is 404", async () => {
    const a = await setupSchool();
    const b = await setupSchool();
    const { invoiceId } = await makeInvoice(a, 100_000_00);
    const cash = await payments.recordManual({ sessionId: "s", userId: a.ownerId, schoolId: a.schoolId }, { invoiceId, amount: 40_000_00, method: "CASH", paidAt: new Date().toISOString() }, reqCtx);
    expect(cash.receiptNumber).toBeTruthy();
    const url = (studentId: string, paymentId: string) => `/api/v1/portal/students/${studentId}/payments/${paymentId}/receipt.pdf`;

    const ok = await pdfOf(url(a.studentId, cash.id), a.parent);
    expect(ok.status).toBe(200);
    expect(ok.headers["content-type"]).toBe("application/pdf");
    expect(ok.headers["content-disposition"]).toContain("attachment");
    const text = assertValidPdf(ok.body as Buffer);
    expect(text).toContain(cash.receiptNumber!);
    expect(text).toContain("NGN 40,000.00");
    expect(text).toContain("Balance");

    expect((await pdfOf(url(a.studentId, cash.id))).status).toBe(401);
    expect((await pdfOf(url(a.studentId, cash.id), a.owner)).status).toBe(401); // a staff token is not a guardian's
    expect((await pdfOf(url(a.studentId, cash.id), a.otherParent)).status).toBe(404); // same school, not linked
    expect((await pdfOf(url(a.studentId, cash.id), b.parent)).status).toBe(404); // other school
    expect((await pdfOf(url(b.studentId, cash.id), b.parent)).status).toBe(404); // own child, someone else's payment
    expect((await pdfOf(url(a.studentId, randomUUID()), a.parent)).status).toBe(404);

    // cross-STUDENT inside one family: a second linked child's payment through the first child's path
    const sibling = await withTenant(a.schoolId, async (db) => {
      const s = await db.student.create({ data: { schoolId: a.schoolId, admissionNumber: `SIB-${runId}${n}`, firstName: "Obi", lastName: "Junior", dateOfBirth: new Date("2017-01-01"), gender: "MALE" }, select: { id: true } });
      await db.studentGuardian.create({ data: { schoolId: a.schoolId, studentId: s.id, guardianId: a.guardianId, isPrimary: false, canPickup: true } });
      const y = await db.academicYear.create({ data: { schoolId: a.schoolId, label: `SY${runId}${n}`, startDate: new Date("2021-09-01"), endDate: new Date("2022-07-31") }, select: { id: true } });
      const t = await db.term.create({ data: { schoolId: a.schoolId, academicYearId: y.id, sequence: 1, name: "T", startDate: new Date("2021-09-01"), endDate: new Date("2021-12-15") }, select: { id: true } });
      const i = await db.invoice.create({ data: { schoolId: a.schoolId, studentId: s.id, termId: t.id, academicYearId: y.id, status: "ISSUED", items: [], totalAmount: 10_000_00, totalDiscount: 0, totalDue: 10_000_00, totalPaid: 0, issuedAt: new Date() }, select: { id: true } });
      return { studentId: s.id, invoiceId: i.id };
    });
    const sibPay = await payments.recordManual({ sessionId: "s", userId: a.ownerId, schoolId: a.schoolId }, { invoiceId: sibling.invoiceId, amount: 10_000_00, method: "CASH", paidAt: new Date().toISOString() }, reqCtx);
    expect((await pdfOf(url(sibling.studentId, sibPay.id), a.parent)).status).toBe(200); // linked to both children
    expect((await pdfOf(url(a.studentId, sibPay.id), a.parent)).status).toBe(404); // right guardian, wrong child for that payment
    expect((await pdfOf(url(sibling.studentId, cash.id), a.parent)).status).toBe(404);

    // a payment with no issued receipt yet is "not ready", a pending/failed one does not exist
    await withTenant(a.schoolId, (db) => db.payment.update({ where: { id: cash.id }, data: { receiptNumber: null, receiptUrl: null } }));
    const notReady = await pdfOf(url(a.studentId, cash.id), a.parent);
    expect(notReady.status).toBe(409);
    expect((notReady.body as unknown as { error?: { code?: string } }).error?.code ?? JSON.parse((notReady.body as Buffer).toString()).error.code).toBe("RECEIPT_NOT_AVAILABLE");
  });

  it("receipts are refused for reversed and for fully-unapplied payments", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 100_000_00);
    const ok = await approve(fx.owner, claimId, approveBody(100_000_00));
    const url = `/api/v1/portal/students/${fx.studentId}/payments/${ok.body.paymentId}/receipt.pdf`;
    expect((await pdfOf(url, fx.parent)).status).toBe(200);

    // refund it (full reversal): receipt goes away, claim stays APPROVED history with paymentStatus REVERSED
    const refund = await request(app.getHttpServer()).post("/api/v1/refunds").set(auth(fx.owner)).send({ paymentId: ok.body.paymentId, amount: 100_000_00, reason: "returned to payer" });
    expect(refund.status, jsonOf(refund.body)).toBe(201);
    expect((await pdfOf(url, fx.parent)).status).toBe(404);
    const staff = await request(app.getHttpServer()).get(S(`/${claimId}`)).set(auth(fx.owner));
    expect(staff.body).toMatchObject({ status: "APPROVED", decision: { paymentStatus: "REVERSED" } });
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${claimId}`)).set(auth(fx.parent))).body.receiptAvailable).toBe(false);
    // …and the bank transaction id stays used: a refunded transfer cannot be posted again
    const dup = await pendingClaim(fx, (await makeInvoice(fx, 30_000_00)).invoiceId, 30_000_00);
    const again = await approve(fx.owner, dup.claimId, approveBody(30_000_00, { bankTransactionId: staff.body.decision.bankTransactionId }));
    expect(again.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");

    // entirely unapplied (cancelled invoice): money held, no receipt to download
    const fx2 = await setupSchool();
    const i2 = await makeInvoice(fx2, 50_000_00);
    const c2 = await pendingClaim(fx2, i2.invoiceId, 50_000_00);
    await withTenant(fx2.schoolId, (db) => db.invoice.update({ where: { id: i2.invoiceId }, data: { status: "CANCELLED" } }));
    const held = await approve(fx2.owner, c2.claimId, approveBody(50_000_00, { confirmUnapplied: true }));
    expect((await pdfOf(`/api/v1/portal/students/${fx2.studentId}/payments/${held.body.paymentId}/receipt.pdf`, fx2.parent)).status).toBe(404);
  });

  // ── P1: unapplied funds through reconciliation, recovery and reporting ──────

  it("unapplied bank-transfer funds appear in reconciliation, can be reviewed, are counted in reporting, and are closed by a refund", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 130_000_00);
    const ok = await approve(fx.owner, claimId, approveBody(130_000_00, { confirmUnapplied: true }));
    expect(ok.body).toMatchObject({ appliedKobo: 100_000_00, unappliedKobo: 30_000_00 });
    const ref = `BTX-${ok.body.paymentId}`;

    // school-side reconciliation (existing endpoints) lists it, including for the bursar
    const list = await request(app.getHttpServer()).get(`/api/v1/payments/invoice/${invoiceId}/reconciliation`).set(auth(fx.bursar));
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ reference: ref, reason: "INVOICE_OVERPAYMENT", unappliedKobo: 30_000_00, reviewStatus: "OPEN", invoiceId });
    expect((await request(app.getHttpServer()).get(`/api/v1/payments/invoice/${invoiceId}/reconciliation`).set(auth(fx.teacher))).status).toBe(403);

    // reporting: gross, applied and unapplied all agree (the existing KPI split)
    const term = await withTenant(fx.schoolId, (db) => db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { termId: true } }));
    const rev = await request(app.getHttpServer()).get(`/api/v1/finance/revenue-trajectory?termId=${term.termId}`).set(auth(fx.owner));
    expect(rev.status, jsonOf(rev.body)).toBe(200);
    expect(jsonOf(rev.body)).toMatch(/"grossCashCollected":13000000/);
    expect(jsonOf(rev.body)).toMatch(/"unappliedCashCollected":3000000/);

    // review (owner/admin only) is audited and does not close the money
    const review = (token: string) =>
      request(app.getHttpServer()).post(`/api/v1/payments/invoice/${invoiceId}/reconciliation/review`).set(auth(token))
        .send({ reference: ref, reason: "INVOICE_OVERPAYMENT", status: "ACKNOWLEDGED", evidenceRef: "stmt-2026-12-01" });
    expect((await review(fx.bursar)).status).toBe(403);
    expect((await review(fx.owner)).status).toBe(200);
    expect((await request(app.getHttpServer()).get(`/api/v1/payments/invoice/${invoiceId}/reconciliation`).set(auth(fx.owner))).body.items[0].reviewStatus).toBe("ACKNOWLEDGED");

    // recovery: returning the money (full reversal) closes the row and never touches other rows
    const other = await makeInvoice(fx, 20_000_00);
    const oc = await pendingClaim(fx, other.invoiceId, 25_000_00);
    await approve(fx.owner, oc.claimId, approveBody(25_000_00, { confirmUnapplied: true }));
    const refund = await request(app.getHttpServer()).post("/api/v1/refunds").set(auth(fx.owner)).send({ paymentId: ok.body.paymentId, amount: 130_000_00, reason: "overpayment returned" });
    expect(refund.status, jsonOf(refund.body)).toBe(201);
    const rows = await withTenant(fx.schoolId, (db) => db.paystackPaymentException.findMany({ where: { schoolId: fx.schoolId }, orderBy: { createdAt: "asc" } }));
    expect(rows.find((r) => r.reference === ref)).toMatchObject({ reviewStatus: "RESOLVED_BY_REFUND" });
    expect(rows.filter((r) => r.reference !== ref).every((r) => r.reviewStatus === "OPEN")).toBe(true);
    expect(await inv(fx, invoiceId)).toEqual({ status: "REFUNDED", totalPaid: 0 });
    expect(await withTenant(fx.schoolId, (db) => db.auditLog.count({ where: { schoolId: fx.schoolId, action: "payment.reconciliation.review", entityId: ref } }))).toBeGreaterThanOrEqual(2);
  });

  // ── P1: proof scanning, quarantine, safe download ───────────────────────────

  const pdfWith = (body: string) => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${body} >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);

  it("static scan: structurally broken or active files are flagged; ordinary files and random stream bytes are not", async () => {
    const { deflateSync } = await import("node:zlib");
    const flagged = (b: Buffer, k: "png" | "jpg" | "pdf") => staticScan(b, k);

    expect(flagged(PNG, "png")).toEqual({ verdict: "CLEAN" });
    expect(flagged(JPEG, "jpg")).toEqual({ verdict: "CLEAN" });
    expect(flagged(PDF, "pdf")).toEqual({ verdict: "CLEAN" });

    for (const [name, buf, kind] of [
      ["png with data after IEND", Buffer.concat([PNG, Buffer.from("MZ...payload")]), "png"],
      ["png cut off", PNG.subarray(0, PNG.length - 20), "png"],
      ["png with a script comment chunk", Buffer.concat([PNG.subarray(0, 8), chunk("IHDR", Buffer.alloc(13)), chunk("tEXt", Buffer.from("Comment\0<script>alert(1)</script>")), chunk("IEND", Buffer.alloc(0))]), "png"],
      ["jpeg without end marker", JPEG.subarray(0, JPEG.length - 2), "jpg"],
      ["jpeg with php", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("<?php system($_GET[1]); ?>"), Buffer.from([0xff, 0xd9])]), "jpg"],
      ["pdf with JavaScript", pdfWith("/OpenAction << /S /JavaScript /JS (app.alert(1)) >>"), "pdf"],
      ["pdf with Launch", pdfWith("/AA << /O << /S /Launch /F (cmd.exe) >> >>"), "pdf"],
      ["pdf with an embedded file", pdfWith("/Names << /EmbeddedFiles 2 0 R >>"), "pdf"],
      ["pdf with a form post", pdfWith("/A << /S /SubmitForm /F (http://x) >>"), "pdf"],
      ["pdf with an obfuscated name", pdfWith("/Java#53cript 3 0 R"), "pdf"],
      ["pdf encrypted", pdfWith("/Encrypt 9 0 R"), "pdf"],
      ["pdf without an end marker", Buffer.from("%PDF-1.4\n1 0 obj\n<< >>\nendobj\n"), "pdf"],
    ] as const) {
      expect(flagged(buf, kind).verdict, name).toBe("MALICIOUS");
    }

    // dangerous names hidden in a Flate-compressed object stream are found
    const hidden = deflateSync(Buffer.from("<< /Type /Catalog /OpenAction << /S /JavaScript /JS (x) >> >>"));
    const withStream = Buffer.concat([Buffer.from("%PDF-1.5\n5 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length " + hidden.length + " >>\nstream\n"), hidden, Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")]);
    expect(flagged(withStream, "pdf").verdict).toBe("MALICIOUS");

    // random binary inside a stream (which may contain "/JS " by chance) is never matched raw
    const noise = Buffer.concat([Buffer.from("/JS /Launch #41 /AA "), Buffer.alloc(4096, 0x2f)]);
    const benign = Buffer.concat([Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length " + noise.length + " >>\nstream\n"), noise, Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")]);
    expect(flagged(benign, "pdf")).toEqual({ verdict: "CLEAN" });
    // a decompression bomb is held (ERROR → quarantine), never inflated past the cap
    const bomb = deflateSync(Buffer.alloc(40 * 1024 * 1024, 0x20));
    const bombPdf = Buffer.concat([Buffer.from("%PDF-1.5\n5 0 obj\n<< /Filter /FlateDecode /Length " + bomb.length + " >>\nstream\n"), bomb, Buffer.from("\nendstream\nendobj\n%%EOF\n")]);
    expect(flagged(bombPdf, "pdf").verdict).toBe("ERROR");
  });

  it("a malicious proof is refused at upload: nothing stored, no claim, a security audit row without the bytes", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const co = await checkout(fx, invoiceId);
    const bad = pdfWith("/OpenAction << /S /JavaScript /JS (app.alert(1)) >>");
    const r = await submit(fx.parent, co.body.id, { amountKobo: 50_000_00 }, { file: { buf: bad, name: "statement.pdf", type: "application/pdf" } });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: "INVALID_PROOF_FILE", details: { reason: "SCAN" } });
    expect(await withTenant(fx.schoolId, (db) => db.bankTransferClaim.count({ where: { schoolId: fx.schoolId } }))).toBe(0);
    const a = await withTenant(fx.schoolId, (db) => db.auditLog.findFirstOrThrow({ where: { schoolId: fx.schoolId, action: "bank-transfer.proof.blocked" } }));
    expect(a.metadata).toMatchObject({ ext: "pdf" });
    expect(jsonOf(a.metadata)).not.toContain("alert");
    // the same through a public link
    const link = (await makeLink(fx, invoiceId)).body;
    const pco = await request(app.getHttpServer()).post(PUB(link.token, "/bank-transfer/checkout")).send({});
    expect((await pubSubmit(link.token, pco.body.id, { amountKobo: 50_000_00 }, { file: { buf: bad, name: "s.pdf", type: "application/pdf" } })).status).toBe(400);
    // …while a clean retry with the same key and no file still works
    expect((await submit(fx.parent, co.body.id, { amountKobo: 50_000_00 })).status).toBe(201);
  });

  describe("ClamAV and quarantine", () => {
    let server: Server;
    let mode: "ok" | "found" | "silent" = "ok";
    let port = 0;
    const scannerState = () => scanner as unknown as { host?: string; port: number };

    beforeAll(async () => {
      server = createServer((socket) => {
        let buf = Buffer.alloc(0);
        socket.on("data", (d) => {
          buf = Buffer.concat([buf, d]);
          if (!buf.subarray(0, 10).equals(Buffer.from("zINSTREAM\0")) && buf.length >= 10) return socket.destroy();
          let pos = 10;
          for (;;) {
            if (buf.length < pos + 4) return;
            const len = buf.readUInt32BE(pos);
            if (len === 0) break;
            pos += 4 + len;
            if (buf.length < pos) return;
          }
          if (mode === "silent") return;
          socket.end(mode === "found" ? "stream: Eicar-Test-Signature FOUND\0" : "stream: OK\0");
        });
      });
      await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
      port = (server.address() as { port: number }).port;
    });
    afterAll(async () => {
      scannerState().host = undefined;
      await new Promise<void>((res) => server.close(() => res()));
    });

    it("clean → CLEAN; signature → refused; unreachable or silent scanner → QUARANTINED (held, not openable) until re-scanned", async () => {
      const fx = await setupSchool();
      const s = scannerState();
      s.host = "127.0.0.1";
      s.port = port;

      mode = "ok";
      const i1 = await makeInvoice(fx, 50_000_00);
      const ok = await pendingClaim(fx, i1.invoiceId, 50_000_00);
      expect((await request(app.getHttpServer()).get(S(`/${ok.claimId}`)).set(auth(fx.owner))).body.proofStatus).toBe("CLEAN");

      mode = "found";
      const i2 = await makeInvoice(fx, 50_000_00);
      const co2 = await checkout(fx, i2.invoiceId);
      const hit = await submit(fx.parent, co2.body.id, { amountKobo: 50_000_00 }, { file: { buf: PNG } });
      expect([hit.status, hit.body.error.details]).toEqual([400, { reason: "SCAN" }]);

      // scanner unreachable: the claim is accepted, the proof is held
      s.port = 1;
      const i3 = await makeInvoice(fx, 50_000_00);
      const co3 = await checkout(fx, i3.invoiceId);
      const held = await submit(fx.parent, co3.body.id, { amountKobo: 50_000_00 }, { file: { buf: JPEG, name: "a.jpg", type: "image/jpeg" } });
      expect(held.status).toBe(201);
      expect(held.body).toMatchObject({ hasProof: true, proofStatus: "QUARANTINED" });
      const id = held.body.id as string;
      expect((await request(app.getHttpServer()).get(S(`/${id}/proof`)).set(auth(fx.owner))).body.error.code).toBe("PROOF_QUARANTINED");
      expect((await request(app.getHttpServer()).get(S(`/${id}/proof/download`)).set(auth(fx.owner))).body.error.code).toBe("PROOF_QUARANTINED");
      // the claim can still be decided from the bank statement
      expect((await approve(fx.owner, id, approveBody(50_000_00))).status).toBe(200);

      // re-scan: still unreachable → stays held; clean → opens; signature → deleted
      s.port = port;
      mode = "silent";
      const stay = await request(app.getHttpServer()).post(S(`/${id}/proof/rescan`)).set(auth(fx.bursar)).timeout({ deadline: 30_000 });
      expect(stay.body).toEqual({ proofStatus: "QUARANTINED", removed: false });
      mode = "ok";
      expect((await request(app.getHttpServer()).post(S(`/${id}/proof/rescan`)).set(auth(fx.teacher))).status).toBe(403);
      expect((await request(app.getHttpServer()).post(S(`/${id}/proof/rescan`)).set(auth(fx.bursar))).body).toEqual({ proofStatus: "CLEAN", removed: false });
      expect((await request(app.getHttpServer()).get(S(`/${id}/proof`)).set(auth(fx.owner))).status).toBe(200);

      s.host = undefined; // static scan only again
      const i4 = await makeInvoice(fx, 50_000_00);
      const q = await pendingClaim(fx, i4.invoiceId, 50_000_00);
      await withTenant(fx.schoolId, (db) => db.bankTransferClaim.update({ where: { id: q.claimId }, data: { proofStatus: "QUARANTINED" } }));
      s.host = "127.0.0.1";
      mode = "found";
      expect((await request(app.getHttpServer()).post(S(`/${q.claimId}/proof/rescan`)).set(auth(fx.owner))).body).toEqual({ proofStatus: null, removed: true });
      const gone = await withTenant(fx.schoolId, (db) => db.bankTransferClaim.findUniqueOrThrow({ where: { id: q.claimId } }));
      expect([gone.proofExt, gone.proofStatus, gone.proofMime]).toEqual([null, null, null]);
      await expect(storage.get(fx.schoolId, { kind: "bank-transfer-proof", claimId: q.claimId, ext: "png" })).rejects.toBeTruthy();
      s.host = undefined;
    }, 60_000);
  });

  it("proof download streams with safe headers, is audited and is staff-only; a claim without proof has none", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const co = await checkout(fx, invoiceId);
    const cl = await submit(fx.parent, co.body.id, { amountKobo: 50_000_00 }, { file: { buf: PDF, name: "../../etc/passwd.html", type: "text/html" } });
    expect(cl.status).toBe(201);
    const dl = await pdfOf(S(`/${cl.body.id}/proof/download`), fx.bursar);
    expect(dl.status).toBe(200);
    expect(dl.headers).toMatchObject({
      "content-type": "application/pdf",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "content-security-policy": "sandbox",
    });
    expect(dl.headers["content-disposition"]).toMatch(/^attachment; filename="transfer-proof-[0-9a-f]{8}\.pdf"$/);
    expect((dl.body as Buffer).equals(PDF)).toBe(true);
    expect(await withTenant(fx.schoolId, (db) => db.auditLog.count({ where: { schoolId: fx.schoolId, action: "bank-transfer.proof.view", entityId: cl.body.id } }))).toBe(1);
    expect((await pdfOf(S(`/${cl.body.id}/proof/download`), fx.teacher)).status).toBe(403);
    expect((await pdfOf(S(`/${cl.body.id}/proof/download`), fx.parent)).status).toBe(401);
    expect((await pdfOf(S(`/${cl.body.id}/proof/download`))).status).toBe(401);
    const other = await setupSchool();
    expect((await pdfOf(S(`/${cl.body.id}/proof/download`), other.owner)).status).toBe(404);
    const i2 = await makeInvoice(fx, 10_000_00);
    const c2 = await checkout(fx, i2.invoiceId);
    const none = await submit(fx.parent, c2.body.id, { amountKobo: 10_000_00 });
    expect((await pdfOf(S(`/${none.body.id}/proof/download`), fx.bursar)).status).toBe(404);
  });

  // ── v1.1.1: paymentId on approved guardian claims (whole-invoice receipt downloads) ──

  it("an approved guardian claim carries its paymentId, so a whole-invoice claim can download its receipt; pending and rejected carry null", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 150_000_00);
    const claimOf = async (id: string) => (await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${id}`)).set(auth(fx.parent))).body;
    const receipt = (paymentId: string, token = fx.parent, studentId = fx.studentId) =>
      pdfOf(`/api/v1/portal/students/${studentId}/payments/${paymentId}/receipt.pdf`, token);

    // pending and rejected: no payment to hand out
    const first = await pendingClaim(fx, invoiceId, 150_000_00);
    expect(await claimOf(first.claimId)).toMatchObject({ status: "PENDING", paymentId: null });
    await reject(fx.bursar, first.claimId, { reasonCode: "NOT_RECEIVED" });
    expect(await claimOf(first.claimId)).toMatchObject({ status: "REJECTED", paymentId: null });
    const listed = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(fx.parent));
    expect(listed.body.claims.every((c: { paymentId: string | null }) => c.paymentId === null)).toBe(true);

    // resubmit (a WHOLE-invoice claim, no instalment) → approve → the claim now names the payment
    const again = await submit(fx.parent, "", { amountKobo: 150_000_00 }, { file: { buf: PNG } }, `/bank-transfer/claims/${first.claimId}/resubmit`);
    expect(again.status).toBe(201);
    expect(again.body.paymentId).toBeNull();
    const ok = await approve(fx.owner, again.body.id, approveBody(150_000_00));
    const claim = await claimOf(again.body.id);
    expect(claim).toMatchObject({ status: "APPROVED", installmentId: null, paymentId: ok.body.paymentId, receiptAvailable: true });
    const relisted = await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(fx.parent));
    expect(relisted.body.claims).toHaveLength(2);
    expect(relisted.body.claims.find((c: { id: string }) => c.id === again.body.id).paymentId).toBe(ok.body.paymentId);

    // …and that id works against the EXISTING guardian receipt endpoint
    const pdf = await receipt(claim.paymentId);
    expect(pdf.status).toBe(200);
    const text = assertValidPdf(pdf.body as Buffer);
    expect(text).toContain(ok.body.receiptNumber);
    expect(text).toContain("NGN 150,000.00");

    // authorization is unchanged: not another guardian, school, or child
    const other = await setupSchool();
    expect((await receipt(claim.paymentId, fx.otherParent)).status).toBe(404); // same school, not linked
    expect((await receipt(claim.paymentId, other.parent, other.studentId)).status).toBe(404); // other school
    expect((await receipt(claim.paymentId, fx.parent, other.studentId)).status).toBe(404); // right guardian, someone else's child
    expect((await receipt(claim.paymentId, "")).status).toBe(401);
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${again.body.id}`)).set(auth(fx.otherParent))).status).toBe(404);
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${again.body.id}`)).set(auth(other.parent))).status).toBe(404);
    expect(JSON.stringify((await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices/${invoiceId}/bank-transfer`)).set(auth(fx.otherParent))).body)).not.toContain(claim.paymentId);
  });

  it("partial payments: each approved claim names its own payment, and each receipt shows its own running balance", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const a = await pendingClaim(fx, invoiceId, 40_000_00);
    const okA = await approve(fx.owner, a.claimId, approveBody(40_000_00));
    const b = await pendingClaim(fx, invoiceId, 60_000_00);
    const okB = await approve(fx.owner, b.claimId, approveBody(60_000_00));
    const view = (id: string) => request(app.getHttpServer()).get(P(`/bank-transfer/claims/${id}`)).set(auth(fx.parent)).then((r) => r.body);
    const [ca, cb] = [await view(a.claimId), await view(b.claimId)];
    expect([ca.paymentId, cb.paymentId]).toEqual([okA.body.paymentId, okB.body.paymentId]);
    expect(ca.paymentId).not.toBe(cb.paymentId);

    const dl = (paymentId: string) => pdfOf(`/api/v1/portal/students/${fx.studentId}/payments/${paymentId}/receipt.pdf`, fx.parent);
    const ta = assertValidPdf((await dl(ca.paymentId)).body as Buffer);
    expect(ta).toContain("NGN 40,000.00");
    expect(ta).toContain("NGN 60,000.00"); // balance after the first payment
    const tb = assertValidPdf((await dl(cb.paymentId)).body as Buffer);
    expect(tb).toContain("NGN 60,000.00");
    expect(tb).toContain("NGN 100,000.00"); // paid to date after the second
    // a refunded payment's id is still returned (history) but its receipt is gone
    await request(app.getHttpServer()).post("/api/v1/refunds").set(auth(fx.owner)).send({ paymentId: ca.paymentId, amount: 40_000_00, reason: "returned" });
    const after = await view(a.claimId);
    expect(after).toMatchObject({ status: "APPROVED", paymentId: ca.paymentId, receiptAvailable: false });
    expect((await dl(ca.paymentId)).status).toBe(404);
  });

  it("public-link claim DTOs never carry paymentId or invoiceId, approved or not", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const pc = await publicClaim(fx, invoiceId, 50_000_00);
    const check = async (expectStatus: string) => {
      const claimRes = await request(app.getHttpServer()).get(PUB(pc.token, `/bank-transfer/claims/${pc.claimId}`));
      const pageRes = await request(app.getHttpServer()).get(PUB(pc.token));
      for (const dto of [claimRes.body, pageRes.body.claims[0]]) {
        expect(dto.status).toBe(expectStatus);
        expect(Object.keys(dto)).not.toContain("paymentId");
        expect(Object.keys(dto)).not.toContain("invoiceId");
      }
      expect(jsonOf(pageRes.body)).not.toContain(paymentIdOf);
    };
    let paymentIdOf = "none";
    await check("PENDING");
    const ok = await approve(fx.owner, pc.claimId, approveBody(50_000_00));
    paymentIdOf = ok.body.paymentId;
    await check("APPROVED");
    // the public receipt route still works by claim id, and the guardian view of the same claim DOES have the id
    expect((await request(app.getHttpServer()).get(PUB(pc.token, `/claims/${pc.claimId}/receipt.pdf`))).status).toBe(200);
    expect((await request(app.getHttpServer()).get(P(`/bank-transfer/claims/${pc.claimId}`)).set(auth(fx.parent))).body.paymentId).toBe(ok.body.paymentId);
    const sub = await pubSubmit(pc.token, "", { amountKobo: 1_000 }, {}, `/bank-transfer/claims/${pc.claimId}/resubmit`);
    expect(Object.keys(sub.body)).not.toContain("paymentId");
  });

  // ═══ v1.2 (issue #581): optional transaction id, duplicate review, receipts, finance reads ═════════════

  const credited = (minutesAgo = 30) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  /** An approve body with NO bank identifier. */
  const noIdBody = (verified: number, extra: Record<string, unknown> = {}) => ({
    verifiedAmountKobo: verified,
    bankCreditedAt: credited(),
    statementVerified: true,
    ...extra,
  });
  const claimRow = (fx: Fx, id: string) => withTenant(fx.schoolId, (db) => db.bankTransferClaim.findUniqueOrThrow({ where: { id } }));
  const paymentCount = (fx: Fx) => withTenant(fx.schoolId, (db) => db.payment.count({ where: { schoolId: fx.schoolId, method: "BANK_TRANSFER" } }));

  it("v1.2: a claim can be approved with NO bank transaction id, but only with an explicit statement check; the claim's own id is never the identifier", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 80_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 80_000_00);

    const refused = await approve(fx.bursar, claimId, { verifiedAmountKobo: 80_000_00, bankCreditedAt: credited() });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("BANK_TRANSFER_STATEMENT_VERIFICATION_REQUIRED");
    expect(await paymentCount(fx)).toBe(0);
    expect((await claimRow(fx, claimId)).status).toBe("PENDING");

    const ok = await approve(fx.bursar, claimId, noIdBody(80_000_00));
    expect(ok.status, jsonOf(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ invoiceStatus: "PAID", receiptIssued: true });
    expect(ok.body.claim.decision.evidence).toEqual({
      identifierKind: "NONE", identifierSource: null, statementVerified: true, duplicateCandidatesReviewed: 0, duplicateReviewConfirmed: false,
    });
    const row = await claimRow(fx, claimId);
    expect([row.bankTxnId, row.bankTxnNorm, row.identifierKind]).toEqual([null, null, "NONE"]);
    const pay = await withTenant(fx.schoolId, (db) => db.payment.findFirstOrThrow({ where: { invoiceId } }));
    expect(pay.reference).toBeNull(); // nothing invented
    expect(pay.paystackReference).toBeNull();
    expect(pay.idempotencyKey).toBe(`btc:${claimId}`); // claim-scoped and stable — an idempotency key, not a bank identifier
    const audit = await withTenant(fx.schoolId, (db) => db.auditLog.findFirstOrThrow({ where: { schoolId: fx.schoolId, action: "bank-transfer.claim.approve" } }));
    expect(audit.metadata).toMatchObject({ identifierKind: "NONE", statementVerified: true, bankTransactionId: null });
  });

  it("v1.2: a statement id typed by the officer needs no extra confirmation; a generic one is kept as a note, never a unique key", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 50_000_00);
    const ok = await approve(fx.owner, claimId, { verifiedAmountKobo: 50_000_00, bankCreditedAt: credited(), bankTransactionId: "Transfer" });
    expect(ok.status, jsonOf(ok.body)).toBe(200);
    const row = await claimRow(fx, claimId);
    expect(row).toMatchObject({ bankTxnId: "Transfer", bankTxnNorm: null, identifierKind: "WEAK_REFERENCE", identifierSource: "STATEMENT", statementVerified: true });
  });

  it("v1.2: two GENUINE credits of the same amount are both postable — the second needs the officer to confirm it is separate; different amounts never ask", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 60_000_00);
    const b = await makeInvoice(fx, 60_000_00);
    const c = await makeInvoice(fx, 70_000_00);
    const ca = await pendingClaim(fx, a.invoiceId, 60_000_00);
    const cb = await pendingClaim(fx, b.invoiceId, 60_000_00);
    const cc = await pendingClaim(fx, c.invoiceId, 70_000_00);

    expect((await approve(fx.owner, ca.claimId, noIdBody(60_000_00))).status).toBe(200);

    // preview shows the first credit as a candidate and what is required
    const preview = await request(app.getHttpServer()).post(S(`/${cb.claimId}/duplicate-review`)).set(auth(fx.bursar)).send({ verifiedAmountKobo: 60_000_00, bankCreditedAt: credited(20) });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ identifierKind: "NONE", hardConflict: null, requiresStatementVerification: true, requiresConfirmNoDuplicate: true });
    expect(preview.body.candidates).toHaveLength(1);
    expect(preview.body.candidates[0]).toMatchObject({ kind: "CLAIM", claimId: ca.claimId, amountKobo: 60_000_00, studentName: "Ada Obi", matchedOn: expect.arrayContaining(["AMOUNT_AND_TIME"]) });
    expect((await claimRow(fx, cb.claimId)).status).toBe("PENDING"); // read-only

    const asked = await approve(fx.owner, cb.claimId, noIdBody(60_000_00, { bankCreditedAt: credited(20) }));
    expect(asked.status).toBe(409);
    expect(asked.body.error.code).toBe("BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED");
    expect(asked.body.error.details.candidates[0].claimId).toBe(ca.claimId);
    expect(await paymentCount(fx)).toBe(1);

    const confirmed = await approve(fx.owner, cb.claimId, noIdBody(60_000_00, { bankCreditedAt: credited(20), confirmNoDuplicate: true }));
    expect(confirmed.status, jsonOf(confirmed.body)).toBe(200);
    expect(confirmed.body.claim.decision.evidence).toMatchObject({ duplicateCandidatesReviewed: 1, duplicateReviewConfirmed: true });
    expect(await paymentCount(fx)).toBe(2);
    expect((await inv(fx, a.invoiceId)).status).toBe("PAID");
    expect((await inv(fx, b.invoiceId)).status).toBe("PAID");

    // a different amount is not a candidate, and a credit a week apart is not either
    expect((await approve(fx.owner, cc.claimId, noIdBody(70_000_00))).status).toBe(200);
    const d = await makeInvoice(fx, 60_000_00);
    const cd = await pendingClaim(fx, d.invoiceId, 60_000_00);
    const weekLater = await approve(fx.owner, cd.claimId, noIdBody(60_000_00, { bankCreditedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() }));
    expect(weekLater.status, jsonOf(weekLater.body)).toBe(200);
  });

  it("v1.2: a SPECIFIC identifier is still a hard conflict that returns the existing record and posts nothing — across invoices, terms, and manual payments", async () => {
    const fx = await setupSchool();
    const old = await makeInvoice(fx, 40_000_00); // an older term's invoice
    const recent = await makeInvoice(fx, 40_000_00);
    const c1 = await pendingClaim(fx, recent.invoiceId, 40_000_00);
    const c2 = await pendingClaim(fx, old.invoiceId, 40_000_00);
    const specific = { bankTransactionId: `NIP2026${runId}A1B2C3`, bankCreditedAt: credited() };
    const first = await approve(fx.owner, c1.claimId, { verifiedAmountKobo: 40_000_00, ...specific });
    expect(first.status).toBe(200);

    const dup = await approve(fx.bursar, c2.claimId, { verifiedAmountKobo: 40_000_00, ...specific, bankTransactionId: ` nip2026${runId.toLowerCase()} a1b2c3 ` });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    expect(dup.body.error.details.existing).toMatchObject({
      kind: "CLAIM", claimId: c1.claimId, paymentId: first.body.paymentId, invoiceId: recent.invoiceId,
      studentName: "Ada Obi", amountKobo: 40_000_00, matchedOn: ["IDENTIFIER"], receiptNumber: first.body.receiptNumber,
    });
    expect((await claimRow(fx, c2.claimId)).status).toBe("PENDING");
    expect((await inv(fx, old.invoiceId)).totalPaid).toBe(0);
    expect(await paymentCount(fx)).toBe(1); // nothing posted, nothing deleted

    // the same specific id recorded by hand earlier blocks too, and says so
    const fx2 = await setupSchool();
    const i2 = await makeInvoice(fx2, 30_000_00);
    const i3 = await makeInvoice(fx2, 30_000_00);
    await payments.recordManual({ sessionId: "s", userId: fx2.ownerId, schoolId: fx2.schoolId }, { invoiceId: i2.invoiceId, amount: 30_000_00, method: "BANK_TRANSFER", reference: "NIP 2026 5550 1234", paidAt: new Date().toISOString() }, reqCtx);
    const c3 = await pendingClaim(fx2, i3.invoiceId, 30_000_00);
    const viaManual = await approve(fx2.owner, c3.claimId, { verifiedAmountKobo: 30_000_00, bankCreditedAt: credited(), bankTransactionId: "nip2026555012 34" });
    expect(viaManual.body.error.code).toBe("DUPLICATE_BANK_TRANSACTION");
    expect(viaManual.body.error.details.existing).toMatchObject({ kind: "PAYMENT", invoiceId: i2.invoiceId, method: "BANK_TRANSFER", claimId: null });
  });

  it("v1.2 (production scenario): older invoices, prior manual entries with generic references and reused text no longer block a genuine credit", async () => {
    const fx = await setupSchool();
    const current = await makeInvoice(fx, 90_000_00);
    const arrears = await makeInvoice(fx, 55_000_00, { installments: [30_000_00, 25_000_00] }); // an older term, with a plan
    // a bursar's earlier manual entries, with the kind of reference people actually type
    for (const [i, ref] of ["TRANSFER", "bank transfer", "FIRSTBANK"].entries()) {
      await payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId: current.invoiceId, amount: 1_000_00 + i, method: "BANK_TRANSFER", reference: ref, paidAt: new Date().toISOString() }, reqCtx);
    }
    // the same generic text on an earlier APPROVED claim
    const prior = await makeInvoice(fx, 10_000_00);
    const pc = await pendingClaim(fx, prior.invoiceId, 10_000_00);
    expect((await approve(fx.owner, pc.claimId, { verifiedAmountKobo: 10_000_00, bankCreditedAt: credited(300), bankTransactionId: "TRANSFER" })).status).toBe(200);

    // now the arrears invoice: whole-invoice and instalment claims, partial, with the SAME generic text
    const whole = await pendingClaim(fx, arrears.invoiceId, 20_000_00);
    const r1 = await approve(fx.bursar, whole.claimId, { verifiedAmountKobo: 20_000_00, bankCreditedAt: credited(), bankTransactionId: "TRANSFER" });
    expect(r1.status, jsonOf(r1.body)).toBe(200);
    expect(r1.body).toMatchObject({ invoiceStatus: "PARTIALLY_PAID", unappliedKobo: 0 });
    const inst = await pendingClaim(fx, arrears.invoiceId, 25_000_00, arrears.installmentIds[1]);
    const r2 = await approve(fx.bursar, inst.claimId, { verifiedAmountKobo: 25_000_00, bankCreditedAt: credited(), bankTransactionId: "bank transfer" });
    expect(r2.status, jsonOf(r2.body)).toBe(200);
    expect((await inv(fx, arrears.invoiceId)).totalPaid).toBe(45_000_00);
    const flags = await withTenant(fx.schoolId, (db) => db.paymentPlanInstallment.findMany({ where: { id: { in: arrears.installmentIds } }, orderBy: { dueDate: "asc" }, select: { paid: true } }));
    expect(flags).toHaveLength(2);
    // and no genuine unique constraint was tripped
    expect((await claimRow(fx, whole.claimId)).identifierKind).toBe("WEAK_REFERENCE");
  });

  it("v1.2: the parent's reference can be used as the identifier, but only after the officer checks the statement", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 20_000_00);
    const b = await makeInvoice(fx, 20_000_00);
    const c = await makeInvoice(fx, 20_000_00);
    const withRef = await pendingClaim(fx, a.invoiceId, 20_000_00, undefined, `NIP20261201${runId}`);
    const weakRef = await pendingClaim(fx, b.invoiceId, 20_000_00, undefined, "school fees");
    const noRef = await pendingClaim(fx, c.invoiceId, 20_000_00);

    expect((await approve(fx.owner, withRef.claimId, { verifiedAmountKobo: 20_000_00, bankCreditedAt: credited(), useParentReference: true })).body.error.code).toBe("BANK_TRANSFER_STATEMENT_VERIFICATION_REQUIRED");
    expect((await approve(fx.owner, noRef.claimId, { verifiedAmountKobo: 20_000_00, bankCreditedAt: credited(), useParentReference: true, statementVerified: true })).body.error.code).toBe("BANK_TRANSFER_PARENT_REFERENCE_MISSING");
    expect((await approve(fx.owner, withRef.claimId, { verifiedAmountKobo: 20_000_00, bankCreditedAt: credited(), bankTransactionId: "ABCDEFGH1234", useParentReference: true, statementVerified: true })).status).toBe(400);

    const ok = await approve(fx.owner, withRef.claimId, { verifiedAmountKobo: 20_000_00, bankCreditedAt: credited(), useParentReference: true, statementVerified: true });
    expect(ok.status, jsonOf(ok.body)).toBe(200);
    expect(ok.body.claim.decision.evidence).toMatchObject({ identifierKind: "BANK_REFERENCE", identifierSource: "PARENT_REFERENCE", statementVerified: true });
    expect((await claimRow(fx, withRef.claimId)).bankTxnNorm).toBe(`NIP20261201${runId}`.toUpperCase());

    const weak = await approve(fx.owner, weakRef.claimId, { verifiedAmountKobo: 20_000_00, confirmNoDuplicate: true, bankCreditedAt: credited(), useParentReference: true, statementVerified: true });
    expect(weak.status).toBe(200);
    expect(weak.body.claim.decision.evidence.identifierKind).toBe("WEAK_REFERENCE");
  });

  it("v1.2: same-claim replay is idempotent; a different replay returns the existing record; racing approvals post once", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 50_000_00);
    const body = noIdBody(50_000_00, { bankCreditedAt: credited(15) });
    const rs = await Promise.all([approve(fx.owner, claimId, body), approve(fx.bursar, claimId, body), approve(fx.owner, claimId, body)]);
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(rs.filter((r) => !r.body.replayed)).toHaveLength(1);
    expect(new Set(rs.map((r) => r.body.paymentId)).size).toBe(1);
    expect(await paymentCount(fx)).toBe(1);

    const again = await approve(fx.owner, claimId, body);
    expect([again.status, again.body.replayed]).toEqual([200, true]);
    const different = await approve(fx.owner, claimId, noIdBody(49_000_00, { bankCreditedAt: credited(15) }));
    expect(different.status).toBe(409);
    expect(different.body.error.code).toBe("BANK_TRANSFER_CLAIM_NOT_PENDING");
    expect(different.body.error.details.existing).toMatchObject({ claimId, paymentId: rs[0]!.body.paymentId, invoiceId });
    // an id typed after the fact is a different request, not a replay
    expect((await approve(fx.owner, claimId, { ...body, bankTransactionId: `NIP2026${runId}ZZ99` })).body.error.code).toBe("BANK_TRANSFER_CLAIM_NOT_PENDING");
  });

  it("v1.2: two DIFFERENT claims racing for what may be the same credit are serialised — the second always sees the first", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 45_000_00);
    const b = await makeInvoice(fx, 45_000_00);
    const ca = await pendingClaim(fx, a.invoiceId, 45_000_00);
    const cb = await pendingClaim(fx, b.invoiceId, 45_000_00);
    const at = credited(10);
    const rs = await Promise.all([approve(fx.owner, ca.claimId, noIdBody(45_000_00, { bankCreditedAt: at })), approve(fx.bursar, cb.claimId, noIdBody(45_000_00, { bankCreditedAt: at }))]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)!.body.error.code).toBe("BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED");
    expect(await paymentCount(fx)).toBe(1);
  });

  it("v1.2: an UNRELATED unique violation is not reported as a duplicate bank transaction; nothing is posted", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 50_000_00);
    const { claimId } = await pendingClaim(fx, invoiceId, 50_000_00);
    // A stale payment row already holds this claim's idempotency key (a different unique index than the bank id's).
    await withTenant(fx.schoolId, (db) =>
      db.payment.create({ data: { schoolId: fx.schoolId, invoiceId, studentId: fx.studentId, amount: 1_00, method: "CASH", status: "FAILED", idempotencyKey: `btc:${claimId}` } }),
    );
    const r = await approve(fx.owner, claimId, { verifiedAmountKobo: 50_000_00, bankCreditedAt: credited(), bankTransactionId: `NIP2026${runId}UNREL1` });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("BANK_TRANSFER_APPROVAL_CONFLICT");
    expect(r.body.error.code).not.toBe("DUPLICATE_BANK_TRANSACTION");
    expect((await claimRow(fx, claimId)).status).toBe("PENDING");
    expect(await inv(fx, invoiceId)).toEqual({ status: "ISSUED", totalPaid: 0 });
  });

  it("v1.2: duplicate review is school-scoped, role-gated and read-only", async () => {
    const a = await setupSchool();
    const b = await setupSchool();
    const ia = await makeInvoice(a, 33_000_00);
    const ib = await makeInvoice(b, 33_000_00);
    const ca = await pendingClaim(a, ia.invoiceId, 33_000_00);
    const cb = await pendingClaim(b, ib.invoiceId, 33_000_00);
    expect((await approve(a.owner, ca.claimId, noIdBody(33_000_00))).status).toBe(200);
    // school B sees nothing of school A's identical credit
    const pb = await request(app.getHttpServer()).post(S(`/${cb.claimId}/duplicate-review`)).set(auth(b.owner)).send({ verifiedAmountKobo: 33_000_00, bankCreditedAt: credited() });
    expect(pb.body.candidates).toEqual([]);
    expect((await approve(b.owner, cb.claimId, noIdBody(33_000_00))).status).toBe(200); // no cross-tenant block
    const body = { verifiedAmountKobo: 33_000_00, bankCreditedAt: credited() };
    const review = (token: string, id: string) => request(app.getHttpServer()).post(S(`/${id}/duplicate-review`)).set(auth(token)).send(body);
    expect((await review(a.teacher, ca.claimId)).status).toBe(403);
    expect((await review(b.owner, ca.claimId)).status).toBe(404);
    expect((await request(app.getHttpServer()).post(S(`/${ca.claimId}/duplicate-review`)).send(body)).status).toBe(401);
    expect((await request(app.getHttpServer()).post(S(`/${ca.claimId}/duplicate-review`)).set(auth(a.owner)).send({ ...body, extra: 1 })).status).toBe(400);
  });

  // ── v1.2 receipts: automatic, retried, visible ──────────────────────────────

  const later = () => new Date(Date.now() + 3 * 3_600_000); // past the grace period and any backoff
  const payRow = (fx: Fx, id: string) => withTenant(fx.schoolId, (db) => db.payment.findUniqueOrThrow({ where: { id } }));
  const cashPay = (fx: Fx, invoiceId: string, amount: number) =>
    payments.recordManual({ sessionId: "s", userId: fx.ownerId, schoolId: fx.schoolId }, { invoiceId, amount, method: "CASH", paidAt: new Date().toISOString() }, reqCtx);
  const listPayment = async (fx: Fx, id: string, token = fx.owner) =>
    (await request(app.getHttpServer()).get(`/api/v1/payments/${id}`).set(auth(token))).body;
  async function paystackSuccess(fx: Fx, invoiceId: string, amount: number): Promise<string> {
    const psk = await withTenant(fx.schoolId, (db) =>
      db.payment.create({ data: { schoolId: fx.schoolId, invoiceId, studentId: fx.studentId, amount, method: "PAYSTACK", status: "PENDING" }, select: { id: true } }),
    );
    const reference = `PSK-${fx.schoolId}-${psk.id}`;
    await withTenant(fx.schoolId, (db) => db.payment.update({ where: { id: psk.id }, data: { paystackReference: reference } }));
    paystackStub.verifyTransaction.mockResolvedValue({ status: "success", reference, amount, currency: "NGN", paid_at: new Date().toISOString() });
    await payments.verifyAndApply(fx.schoolId, reference);
    return psk.id;
  }

  it("v1.2 receipts: a storage outage never rolls money back — the payment is PENDING with an attempt on record, and the retry job issues exactly one receipt, for manual, Paystack and bank-transfer payments alike", async () => {
    const fx = await setupSchool();
    const ids: string[] = [];
    const i3 = await makeInvoice(fx, 32_000_00);
    const c3 = await pendingClaim(fx, i3.invoiceId, 32_000_00); // the proof upload happens before the outage
    const outage = vi.spyOn(storage, "put").mockRejectedValue(new Error("storage is down"));
    try {
      const i1 = await makeInvoice(fx, 30_000_00);
      ids.push((await cashPay(fx, i1.invoiceId, 30_000_00)).id); // manual
      const i2 = await makeInvoice(fx, 31_000_00);
      ids.push(await paystackSuccess(fx, i2.invoiceId, 31_000_00)); // Paystack
      const ok = await approve(fx.owner, c3.claimId, noIdBody(32_000_00)); // direct transfer
      expect(ok.status, jsonOf(ok.body)).toBe(200);
      expect(ok.body).toMatchObject({ invoiceStatus: "PAID", receiptIssued: false, receiptNumber: null });
      ids.push(ok.body.paymentId);
    } finally {
      outage.mockRestore();
    }

    for (const id of ids) {
      const row = await payRow(fx, id);
      expect(row).toMatchObject({ status: "SUCCESS", receiptNumber: null, receiptUrl: null, receiptAttempts: 1, receiptLastErrorClass: "STORAGE" });
      const dto = await listPayment(fx, id);
      expect(dto).toMatchObject({ receiptStatus: "PENDING", receiptAttempts: 1, receiptLastErrorClass: "STORAGE", receiptNumber: null });
      expect(jsonOf(dto)).not.toContain("storage is down"); // a class, never the raw error
    }
    for (const invoice of await withTenant(fx.schoolId, (db) => db.invoice.findMany({ where: { schoolId: fx.schoolId }, select: { status: true } }))) {
      expect(invoice.status).toBe("PAID"); // the money stands
    }

    // the retry job, once storage is back; two runs racing issue one number each
    const [r1, r2] = await Promise.all([retry.runOnce(later(), [fx.schoolId]), retry.runOnce(later(), [fx.schoolId])]);
    expect(r1.issued + r2.issued).toBeGreaterThanOrEqual(3);
    const numbers: string[] = [];
    for (const id of ids) {
      const row = await payRow(fx, id);
      expect(row.receiptNumber).toMatch(/^RCP\//);
      expect(row.receiptUrl).toBeTruthy();
      expect(row.receiptLastErrorClass).toBeNull();
      numbers.push(row.receiptNumber!);
      expect(await listPayment(fx, id)).toMatchObject({ receiptStatus: "ISSUED", receiptNumber: row.receiptNumber });
    }
    expect(new Set(numbers).size).toBe(3); // no duplicate numbers
    expect(await retry.runOnce(later(), [fx.schoolId])).toEqual({ issued: 0, attempted: 0 }); // nothing left to do
  });

  it("v1.2 receipts: the job finds a payment whose process stopped between commit and issue (no attempt on record), but waits out the grace period and the backoff", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 20_000_00);
    // a confirmed payment with no receipt and no attempt — as if the process died after the commit
    const lost = await withTenant(fx.schoolId, (db) =>
      db.payment.create({ data: { schoolId: fx.schoolId, invoiceId, studentId: fx.studentId, amount: 20_000_00, allocatedKobo: 20_000_00, method: "CASH", status: "SUCCESS", paidAt: new Date() }, select: { id: true } }),
    );
    expect(await retry.runOnce(new Date(), [fx.schoolId])).toEqual({ issued: 0, attempted: 0 }); // inside the 45 s grace
    const first = await retry.runOnce(later(), [fx.schoolId]);
    expect(first.issued).toBe(1);
    expect((await payRow(fx, lost.id)).receiptNumber).toMatch(/^RCP\//);

    // backoff: one failure, then not due again until the delay passes
    const i2 = await makeInvoice(fx, 21_000_00);
    const p2 = await withTenant(fx.schoolId, (db) =>
      db.payment.create({ data: { schoolId: fx.schoolId, invoiceId: i2.invoiceId, studentId: fx.studentId, amount: 21_000_00, allocatedKobo: 21_000_00, method: "CASH", status: "SUCCESS", paidAt: new Date() }, select: { id: true } }),
    );
    const down = vi.spyOn(storage, "put").mockRejectedValue(new Error("down"));
    expect(await retry.runOnce(later(), [fx.schoolId])).toEqual({ issued: 0, attempted: 1 });
    expect((await payRow(fx, p2.id)).receiptAttempts).toBe(1);
    down.mockRestore();
    expect(await retry.runOnce(new Date(Date.now() + 3 * 3_600_000), [fx.schoolId])).toEqual({ issued: 1, attempted: 1 });
  });

  it("v1.2 receipts: no false receipts — pending, rejected-claim, reversed and fully-unapplied payments are not issued, and say why", async () => {
    const fx = await setupSchool();
    const a = await makeInvoice(fx, 40_000_00);
    const pending = await withTenant(fx.schoolId, (db) =>
      db.payment.create({ data: { schoolId: fx.schoolId, invoiceId: a.invoiceId, studentId: fx.studentId, amount: 40_000_00, method: "PAYSTACK", status: "PENDING" }, select: { id: true } }),
    );
    const rejected = await pendingClaim(fx, a.invoiceId, 40_000_00);
    await reject(fx.owner, rejected.claimId, { reasonCode: "NOT_RECEIVED" });

    const b = await makeInvoice(fx, 50_000_00);
    const cb = await pendingClaim(fx, b.invoiceId, 50_000_00);
    await withTenant(fx.schoolId, (db) => db.invoice.update({ where: { id: b.invoiceId }, data: { status: "CANCELLED" } }));
    const held = await approve(fx.owner, cb.claimId, noIdBody(50_000_00, { confirmUnapplied: true }));

    const c = await makeInvoice(fx, 25_000_00);
    const cash = await cashPay(fx, c.invoiceId, 25_000_00);
    await request(app.getHttpServer()).post("/api/v1/refunds").set(auth(fx.owner)).send({ paymentId: cash.id, amount: 25_000_00, reason: "returned" });

    expect(await retry.runOnce(later(), [fx.schoolId])).toEqual({ issued: 0, attempted: 0 });
    expect((await listPayment(fx, pending.id)).receiptStatus).toBe("NOT_APPLICABLE");
    expect(await listPayment(fx, held.body.paymentId)).toMatchObject({ receiptStatus: "UNAPPLIED", receiptNumber: null, receiptAttempts: 0 });
    expect(await listPayment(fx, cash.id)).toMatchObject({ receiptStatus: "VOID" });
    expect(await withTenant(fx.schoolId, (db) => db.payment.count({ where: { schoolId: fx.schoolId, receiptNumber: { not: null }, status: "PENDING" } }))).toBe(0);
    // a partly applied payment still gets a receipt that shows applied and held
    const d = await makeInvoice(fx, 10_000_00);
    const cd = await pendingClaim(fx, d.invoiceId, 14_000_00);
    const partly = await approve(fx.owner, cd.claimId, noIdBody(14_000_00, { confirmUnapplied: true, bankCreditedAt: credited(5000) }));
    expect(partly.body).toMatchObject({ appliedKobo: 10_000_00, unappliedKobo: 4_000_00, receiptIssued: true });
  });

  it("v1.2 receipts: FAILED after the automatic attempts, a staff retry issues it once (idempotent), other roles and schools cannot; old payments are left to staff", async () => {
    const fx = await setupSchool();
    const other = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 30_000_00);
    const p = await withTenant(fx.schoolId, (db) =>
      db.payment.create({ data: { schoolId: fx.schoolId, invoiceId, studentId: fx.studentId, amount: 30_000_00, allocatedKobo: 30_000_00, method: "POS", status: "SUCCESS", paidAt: new Date(), receiptAttempts: 8, receiptLastErrorClass: "STORAGE" }, select: { id: true } }),
    );
    expect(await retry.runOnce(later(), [fx.schoolId])).toEqual({ issued: 0, attempted: 0 }); // exhausted: left to staff
    expect(await listPayment(fx, p.id)).toMatchObject({ receiptStatus: "FAILED", receiptAttempts: 8 });

    const retryCall = (token: string, id = p.id) => request(app.getHttpServer()).post(`/api/v1/payments/${id}/receipt/retry`).set(auth(token));
    expect((await retryCall(fx.teacher)).status).toBe(403);
    expect((await retryCall(other.owner)).status).toBe(404);
    expect((await request(app.getHttpServer()).post(`/api/v1/payments/${p.id}/receipt/retry`)).status).toBe(401);
    const ok = await retryCall(fx.bursar);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ paymentId: p.id, receiptStatus: "ISSUED", receiptLastErrorClass: null });
    const again = await retryCall(fx.owner);
    expect(again.body.receiptNumber).toBe(ok.body.receiptNumber); // never a second number

    // a payment older than the window is not touched by the job, but staff can retry it
    const j = await makeInvoice(fx, 12_000_00);
    const old = await withTenant(fx.schoolId, (db) =>
      db.payment.create({ data: { schoolId: fx.schoolId, invoiceId: j.invoiceId, studentId: fx.studentId, amount: 12_000_00, allocatedKobo: 12_000_00, method: "CASH", status: "SUCCESS", paidAt: new Date(), createdAt: new Date(Date.now() - 20 * 86_400_000) }, select: { id: true } }),
    );
    expect(await retry.runOnce(later(), [fx.schoolId])).toEqual({ issued: 0, attempted: 0 });
    expect((await retryCall(fx.owner, old.id)).body.receiptStatus).toBe("ISSUED");
  });

  it("v1.2 receipts: the guardian's invoice list shows every confirmed payment's receipt status — whole-invoice included — and only that guardian can download it", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 100_000_00);
    const cash = await cashPay(fx, invoiceId, 30_000_00); // whole-invoice, not an instalment
    const claim = await pendingClaim(fx, invoiceId, 70_000_00);
    const outage = vi.spyOn(storage, "put").mockRejectedValue(new Error("down"));
    const ok = await approve(fx.owner, claim.claimId, noIdBody(70_000_00));
    outage.mockRestore();
    const list = () => request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices`)).set(auth(fx.parent));
    let inv0 = (await list()).body.data[0];
    expect(inv0.pendingBankTransferClaims).toBe(0);
    const byId = (id: string) => inv0.receipts.find((r: { paymentId: string }) => r.paymentId === id);
    expect(byId(cash.id)).toMatchObject({ receiptStatus: "ISSUED", receiptAvailable: true, method: "CASH", amountKobo: 30_000_00, appliedKobo: 30_000_00, unappliedKobo: 0 });
    expect(byId(ok.body.paymentId)).toMatchObject({ receiptStatus: "PENDING", receiptAvailable: false, receiptNumber: null, method: "BANK_TRANSFER" });

    await retry.runOnce(later(), [fx.schoolId]);
    inv0 = (await list()).body.data[0];
    expect(byId(ok.body.paymentId)).toMatchObject({ receiptStatus: "ISSUED", receiptAvailable: true });
    for (const id of [cash.id, ok.body.paymentId]) {
      expect((await pdfOf(`/api/v1/portal/students/${fx.studentId}/payments/${id}/receipt.pdf`, fx.parent)).status).toBe(200);
      expect((await pdfOf(`/api/v1/portal/students/${fx.studentId}/payments/${id}/receipt.pdf`, fx.otherParent)).status).toBe(404);
    }
    // another family never sees these entries
    expect((await request(app.getHttpServer()).get(P(`/students/${fx.studentId}/invoices`)).set(auth(fx.otherParent))).status).toBe(403);
  });

  // ── v1.2 finance reads ──────────────────────────────────────────────────────

  it("v1.2: pending-claim summary and counts are finance-only, school-scoped and carry actionable invoice ids", async () => {
    const a = await setupSchool();
    const b = await setupSchool();
    const i1 = await makeInvoice(a, 20_000_00);
    const i2 = await makeInvoice(a, 21_000_00);
    const i3 = await makeInvoice(a, 22_000_00);
    const c1 = await pendingClaim(a, i1.invoiceId, 20_000_00);
    await new Promise((r) => setTimeout(r, 15));
    await pendingClaim(a, i2.invoiceId, 21_000_00);
    await pendingClaim(b, (await makeInvoice(b, 5_000_00)).invoiceId, 5_000_00);

    const sum = await request(app.getHttpServer()).get(S("/summary")).set(auth(a.bursar));
    expect(sum.status).toBe(200);
    expect(sum.body.pendingCount).toBe(2);
    expect(sum.body.invoices.map((i: { invoiceId: string }) => i.invoiceId)).toEqual([i1.invoiceId, i2.invoiceId]); // oldest first
    expect(sum.body.invoices[0]).toMatchObject({ studentId: a.studentId, studentName: "Ada Obi", pendingCount: 1 });
    expect(sum.body.truncated).toBe(false);
    expect(jsonOf(sum.body)).not.toContain(b.studentId);
    expect((await request(app.getHttpServer()).get(S("/summary")).set(auth(b.owner))).body.pendingCount).toBe(1);

    const ids = [i1.invoiceId, i3.invoiceId, randomUUID()].join(",");
    const counts = await request(app.getHttpServer()).get(S(`/pending-counts?invoiceIds=${ids}`)).set(auth(a.owner));
    expect(counts.body.counts).toMatchObject({ [i1.invoiceId]: 1, [i3.invoiceId]: 0 });
    // another school's counts for this school's invoice ids are zero, never leaked
    expect(Object.values((await request(app.getHttpServer()).get(S(`/pending-counts?invoiceIds=${i1.invoiceId}`)).set(auth(b.owner))).body.counts)).toEqual([0]);
    for (const bad of ["", "nope", Array.from({ length: 101 }, () => randomUUID()).join(",")]) {
      expect((await request(app.getHttpServer()).get(S(`/pending-counts?invoiceIds=${bad}`)).set(auth(a.owner))).status).toBe(400);
    }
    expect((await request(app.getHttpServer()).get(S("/summary")).set(auth(a.teacher))).status).toBe(403);
    expect((await request(app.getHttpServer()).get(S("/summary"))).status).toBe(401);
    expect((await request(app.getHttpServer()).get(S("/summary")).set(auth(a.parent))).status).toBe(401);

    // decided claims leave the count; and the finance overview carries it only for finance viewers
    await reject(a.owner, c1.claimId, { reasonCode: "NOT_RECEIVED" });
    expect((await request(app.getHttpServer()).get(S("/summary")).set(auth(a.owner))).body.pendingCount).toBe(1);
    const term = await withTenant(a.schoolId, (db) => db.invoice.findUniqueOrThrow({ where: { id: i1.invoiceId }, select: { termId: true } }));
    const fin = await request(app.getHttpServer()).get(`/api/v1/finance/dashboard?termId=${term.termId}`).set(auth(a.bursar));
    expect(fin.status, jsonOf(fin.body)).toBe(200);
    expect(fin.body.pendingBankTransfers).toMatchObject({ pendingCount: 1, href: "/finance/bank-transfers" });
    // canonical totals unchanged by the new field
    expect(fin.body).toMatchObject({ totalInvoiced: 20_000_00, totalCollected: 0, outstandingBalance: 20_000_00 });
  });

  it("v1.2: student finance search — prefix match on names and admission number, students without invoices, current vs arrears, no cleared or cancelled history", async () => {
    const fx = await setupSchool();
    const other = await setupSchool();
    await withTenant(fx.schoolId, (db) => db.term.update({ where: { id: fx.termId }, data: { isCurrent: true } }));
    const search = (q: string, extra = "", token = fx.bursar) =>
      request(app.getHttpServer()).get(`/api/v1/finance/student-balances?q=${encodeURIComponent(q)}${extra}`).set(auth(token));
    const mk = (first: string, last: string, adm: string) =>
      withTenant(fx.schoolId, (db) =>
        db.student.create({ data: { schoolId: fx.schoolId, admissionNumber: adm, firstName: first, lastName: last, dateOfBirth: new Date("2014-01-01"), gender: "MALE" }, select: { id: true } }),
      );
    await mk("Zainab", "Bello", `ZB-${runId}1`);
    const paid = await mk("Zainab", "Paidup", `ZP-${runId}2`);
    const partial = await mk("Zainab", "Partial", `ZR-${runId}3`);
    const clearedOld = await mk("Zainab", "Cleared", `ZC-${runId}4`);
    const owesOld = await mk("Zainab", "Arrears", `ZA-${runId}5`);
    const cancelledOnly = await mk("Zainab", "Cancelled", `ZX-${runId}6`);
    const year2020 = await withTenant(fx.schoolId, (db) => db.academicYear.create({ data: { schoolId: fx.schoolId, label: `SY2020-${runId}`, startDate: new Date("2020-09-01"), endDate: new Date("2021-07-31") }, select: { id: true } }));
    const term2020 = await withTenant(fx.schoolId, (db) => db.term.create({ data: { schoolId: fx.schoolId, academicYearId: year2020.id, sequence: 1, name: "Old Term", startDate: new Date("2020-09-01"), endDate: new Date("2020-12-15") }, select: { id: true } }));
    const inv = (studentId: string, termId: string, yearId: string, status: "ISSUED" | "PARTIALLY_PAID" | "PAID" | "CANCELLED", due: number, paidAmt: number) =>
      withTenant(fx.schoolId, (db) =>
        db.invoice.create({ data: { schoolId: fx.schoolId, studentId, termId, academicYearId: yearId, status, items: [], totalAmount: due, totalDiscount: 0, totalDue: due, totalPaid: paidAmt, issuedAt: new Date() }, select: { id: true } }),
      );
    await inv(paid.id, fx.termId, fx.yearId, "PAID", 10_000_00, 10_000_00);
    await inv(partial.id, fx.termId, fx.yearId, "PARTIALLY_PAID", 10_000_00, 4_000_00);
    await inv(clearedOld.id, term2020.id, year2020.id, "PAID", 8_000_00, 8_000_00);
    await inv(owesOld.id, term2020.id, year2020.id, "PARTIALLY_PAID", 9_000_00, 2_000_00);
    await inv(owesOld.id, fx.termId, fx.yearId, "ISSUED", 5_000_00, 0);
    await inv(cancelledOnly.id, fx.termId, fx.yearId, "CANCELLED", 7_000_00, 0);
    await inv(cancelledOnly.id, term2020.id, year2020.id, "CANCELLED", 7_000_00, 0);
    const pend = await pendingClaim(fx, (await inv(fx.studentId, fx.termId, fx.yearId, "ISSUED", 6_000_00, 0)).id, 6_000_00).catch(() => null);
    expect(pend === null || typeof pend.claimId === "string").toBe(true);

    const r = await search("zainab");
    expect(r.status, jsonOf(r.body)).toBe(200);
    expect(r.body.currentTerm).toMatchObject({ id: fx.termId, name: "First Term" });
    const by = (last: string) => r.body.data.find((s: { name: string }) => s.name.endsWith(last));
    expect(r.body.total).toBe(6);
    expect(by("Bello")).toMatchObject({ currentTermState: "NO_INVOICE", currentInvoices: [], arrears: [], outstandingKobo: 0, hasOpenInvoices: false });
    expect(by("Paidup")).toMatchObject({ currentTermState: "PAID", outstandingKobo: 0, hasOpenInvoices: false });
    expect(by("Paidup").currentInvoices[0]).toMatchObject({ status: "PAID", balanceKobo: 0 });
    expect(by("Partial")).toMatchObject({ currentTermState: "PARTIAL", outstandingKobo: 6_000_00, hasOpenInvoices: true });
    expect(by("Cleared")).toMatchObject({ currentTermState: "NO_INVOICE", arrears: [], hasOpenInvoices: false }); // historical cleared: not listed
    expect(by("Arrears")).toMatchObject({ currentTermState: "UNPAID", outstandingKobo: 12_000_00 });
    expect(by("Arrears").arrears).toHaveLength(1);
    expect(by("Arrears").arrears[0]).toMatchObject({ termName: "Old Term", balanceKobo: 7_000_00, status: "PARTIALLY_PAID" });
    expect(by("Cancelled")).toMatchObject({ currentTermState: "NO_INVOICE", currentInvoices: [], arrears: [], outstandingKobo: 0 });
    expect(jsonOf(r.body)).not.toContain("CANCELLED");

    // match the START of a name or the admission number, any case, multi-token; wildcards are not wildcards
    expect((await search("ZAINAB ARR")).body.data.map((s: { name: string }) => s.name)).toEqual(["Zainab Arrears"]);
    expect((await search(`za-${runId.toLowerCase()}5`)).body.data).toHaveLength(1);
    expect((await search("ainab")).body.total).toBe(0); // prefix, not substring
    expect((await search("%")).body.total).toBe(0);
    expect((await search("_")).body.total).toBe(0);
    expect((await search("zainab' OR 1=1 --")).body.total).toBe(0);
    // bounded and paginated
    expect((await search("zainab", "&limit=51")).status).toBe(400);
    expect((await search("zainab", "&limit=0")).status).toBe(400);
    const page1 = await search("zainab", "&limit=4&page=1");
    const page2 = await search("zainab", "&limit=4&page=2");
    expect([page1.body.data.length, page2.body.data.length, page1.body.total]).toEqual([4, 2, 6]);
    expect(new Set([...page1.body.data, ...page2.body.data].map((s: { studentId: string }) => s.studentId)).size).toBe(6);
    // empty q lists alphabetically (bounded)
    expect((await search("", "&limit=3")).body.data).toHaveLength(3);
    // tenancy and roles
    expect((await request(app.getHttpServer()).get("/api/v1/finance/student-balances?q=zainab").set(auth(other.owner))).body.total).toBe(0);
    expect((await search("zainab", "", fx.teacher)).status).toBe(403);
    expect((await search("zainab", "", fx.parent)).status).toBe(401);
    // the other school's matching student is not visible here either
    await withTenant(other.schoolId, (db) => db.student.create({ data: { schoolId: other.schoolId, admissionNumber: `ZO-${runId}`, firstName: "Zainab", lastName: "Elsewhere", dateOfBirth: new Date("2014-01-01"), gender: "FEMALE" } }));
    expect((await search("zainab")).body.total).toBe(6);
  });

  it("v1.2: with no current term the search says so and still shows arrears; a school's current term is authoritative", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 15_000_00);
    const r = await request(app.getHttpServer()).get("/api/v1/finance/student-balances?q=ada").set(auth(fx.owner));
    expect(r.body.currentTerm).toBeNull();
    expect(r.body.data[0]).toMatchObject({ currentTermState: "NO_CURRENT_TERM", currentInvoices: [], outstandingKobo: 15_000_00, hasOpenInvoices: true });
    expect(r.body.data[0].arrears[0].invoiceId).toBe(invoiceId);
  });

  // ── v1.2 guardian payment options ───────────────────────────────────────────

  it("v1.2: payment options list every invoice with money owing — current and arrears, instalments — with the methods the SERVER allows, for the linked guardian only", async () => {
    const fx = await setupSchool();
    const other = await setupSchool();
    await withTenant(fx.schoolId, (db) => db.term.update({ where: { id: fx.termId }, data: { isCurrent: true } }));
    const current = await makeInvoice(fx, 100_000_00);
    const arrears = await makeInvoice(fx, 60_000_00, { installments: [35_000_00, 25_000_00] }); // an older term
    const paidUp = await makeInvoice(fx, 5_000_00);
    await withTenant(fx.schoolId, (db) => db.invoice.update({ where: { id: paidUp.invoiceId }, data: { status: "PAID", totalPaid: 5_000_00 } }));
    const cancelled = await makeInvoice(fx, 9_000_00);
    await withTenant(fx.schoolId, (db) => db.invoice.update({ where: { id: cancelled.invoiceId }, data: { status: "CANCELLED" } }));
    await cashPay(fx, arrears.invoiceId, 10_000_00);

    const url = `/api/v1/portal/students/${fx.studentId}/payment-options`;
    const r = await request(app.getHttpServer()).get(url).set(auth(fx.parent));
    expect(r.status, jsonOf(r.body)).toBe(200);
    const ids = r.body.invoices.map((i: { invoiceId: string }) => i.invoiceId).sort();
    expect(ids).toEqual([current.invoiceId, arrears.invoiceId].sort()); // paid and cancelled are not offered
    const cur = r.body.invoices.find((i: { invoiceId: string }) => i.invoiceId === current.invoiceId);
    const old = r.body.invoices.find((i: { invoiceId: string }) => i.invoiceId === arrears.invoiceId);
    expect(cur).toMatchObject({ isCurrentTerm: true, balanceKobo: 100_000_00, methods: { paystack: { available: false, unavailableReason: "PAYSTACK_NOT_ENABLED" }, bankTransfer: { available: true, unavailableReason: null } } });
    expect(old).toMatchObject({ isCurrentTerm: false, balanceKobo: 50_000_00, status: "PARTIALLY_PAID" });
    expect(old.targets.map((t: { payableKobo: number }) => t.payableKobo)).toEqual([50_000_00, 25_000_00, 25_000_00]);
    expect(jsonOf(r.body)).not.toContain("0123456789"); // options never carry bank details

    // the server decides: switch each method and watch the answer move
    await basePrisma.school.update({ where: { id: fx.schoolId }, data: { paystackPaymentsEnabled: true, paystackSubaccountCode: "ACCT_test", featureSwitches: {} } });
    const r2 = await request(app.getHttpServer()).get(url).set(auth(fx.parent));
    expect(r2.body.invoices[0].methods).toEqual({ paystack: { available: true, unavailableReason: null }, bankTransfer: { available: false, unavailableReason: "FEATURE_OFF" } });
    // …and the bank-transfer entry point agrees for the OLD invoice once re-enabled
    await basePrisma.school.update({ where: { id: fx.schoolId }, data: { featureSwitches: { "direct-bank-transfer": true } } });
    expect((await checkout(fx, arrears.invoiceId, arrears.installmentIds[0])).status).toBe(201);

    expect((await request(app.getHttpServer()).get(url).set(auth(fx.otherParent))).status).toBe(404);
    expect((await request(app.getHttpServer()).get(url).set(auth(other.parent))).status).toBe(404);
    expect((await request(app.getHttpServer()).get(url)).status).toBe(401);
  });

  it("v1.2: the main dashboard's finance block carries the pending bank-transfer count for finance viewers only", async () => {
    const fx = await setupSchool();
    const { invoiceId } = await makeInvoice(fx, 20_000_00);
    await withTenant(fx.schoolId, (db) => db.term.update({ where: { id: fx.termId }, data: { isCurrent: true } }));
    const claim = await pendingClaim(fx, invoiceId, 20_000_00);
    const termId = (await withTenant(fx.schoolId, (db) => db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { termId: true } }))).termId;
    const dash = (token: string) => request(app.getHttpServer()).get(`/api/v1/dashboard?termId=${termId}`).set(auth(token));
    const asOwner = await dash(fx.owner);
    expect(asOwner.status, jsonOf(asOwner.body)).toBe(200);
    expect(asOwner.body.bankTransfers).toMatchObject({ pendingCount: 1, href: "/finance/bank-transfers" });
    expect(asOwner.body.needsYouToday.map((a: { type: string }) => a.type)).not.toContain("pending_bank_transfers"); // a separate field, not a new alert type
    expect(typeof asOwner.body.bankTransfers.oldestPendingAt).toBe("string");
    // a viewer without a finance role gets null (or is refused outright)
    const asTeacher = await dash(fx.teacher);
    expect(asTeacher.status === 403 || asTeacher.body.bankTransfers === null).toBe(true);
    await reject(fx.owner, claim.claimId, { reasonCode: "NOT_RECEIVED" });
    expect((await dash(fx.owner)).body.bankTransfers.pendingCount).toBe(0);
  });

  // ── v1.2 financial-integrity review (PR #583): lock coverage and mixed references ───────────────────────

  /** `n` invoices of one amount and a pending claim on each. */
  async function claimsOf(fx: Fx, amount: number, n: number) {
    const out: { invoiceId: string; claimId: string }[] = [];
    for (let i = 0; i < n; i += 1) {
      const inv0 = await makeInvoice(fx, amount);
      out.push({ invoiceId: inv0.invoiceId, claimId: (await pendingClaim(fx, inv0.invoiceId, amount)).claimId });
    }
    return out;
  }
  const specificId = (tag: string) => `NIP2026${runId}${tag}${(txn += 1)}`.toUpperCase();

  it("v1.2 lock: approvals of the same amount serialise even when the officers typed DIFFERENT credit times (minutes and hours apart)", async () => {
    // Repeated, because a missing lock shows up as a race, not every time.
    for (const gapMinutes of [7, 61, 20 * 60]) {
      const fx = await setupSchool();
      const [a, b] = await claimsOf(fx, 44_000_00, 2);
      const rs = await Promise.all([
        approve(fx.owner, a!.claimId, noIdBody(44_000_00, { bankCreditedAt: credited(40) })),
        approve(fx.bursar, b!.claimId, noIdBody(44_000_00, { bankCreditedAt: credited(40 + gapMinutes) })),
      ]);
      expect(rs.map((r) => r.status).sort(), `gap ${gapMinutes} min`).toEqual([200, 409]);
      expect(rs.find((r) => r.status === 409)!.body.error.code).toBe("BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED");
      expect(await paymentCount(fx)).toBe(1);
      // the loser can still be approved once the officer confirms it is a separate credit
      const loser = rs[0]!.status === 409 ? a! : b!;
      const gap = rs[0]!.status === 409 ? 40 : 40 + gapMinutes;
      expect((await approve(fx.owner, loser.claimId, noIdBody(44_000_00, { bankCreditedAt: credited(gap), confirmNoDuplicate: true }))).status).toBe(200);
      expect(await paymentCount(fx)).toBe(2);
    }
  });

  it("v1.2 lock: a larger crowd of same-amount approvals admits them one at a time; each later one sees every earlier one", async () => {
    const fx = await setupSchool();
    const claims = await claimsOf(fx, 36_000_00, 4);
    const rs = await Promise.all(
      claims.map((c, i) => approve(fx.owner, c.claimId, noIdBody(36_000_00, { bankCreditedAt: credited(10 + i * 90) }))),
    );
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1); // exactly one gets through unconfirmed
    expect(rs.filter((r) => r.status === 409).every((r) => r.body.error.code === "BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED")).toBe(true);
    expect(await paymentCount(fx)).toBe(1);
  });

  it("v1.2 mixed references: a credit approved WITHOUT an id is a candidate for a later approval WITH a specific id (and the reverse)", async () => {
    const fx = await setupSchool();
    const [none1, id1, none2] = await claimsOf(fx, 52_000_00, 3);

    // earlier: no id. later: a specific id, same amount, near in time → must be reviewed
    expect((await approve(fx.owner, none1!.claimId, noIdBody(52_000_00, { bankCreditedAt: credited(300) }))).status).toBe(200);
    const withId = { verifiedAmountKobo: 52_000_00, bankCreditedAt: credited(290), bankTransactionId: specificId("MX") };
    const preview = await request(app.getHttpServer()).post(S(`/${id1!.claimId}/duplicate-review`)).set(auth(fx.bursar)).send(withId);
    expect(preview.body).toMatchObject({ identifierKind: "BANK_REFERENCE", hardConflict: null, requiresConfirmNoDuplicate: true, requiresStatementVerification: false });
    expect(preview.body.candidates.map((c: { claimId: string }) => c.claimId)).toEqual([none1!.claimId]);
    const asked = await approve(fx.owner, id1!.claimId, withId);
    expect(asked.status).toBe(409);
    expect(asked.body.error.code).toBe("BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED");
    expect(await paymentCount(fx)).toBe(1);
    const ok = await approve(fx.owner, id1!.claimId, { ...withId, confirmNoDuplicate: true });
    expect(ok.status, jsonOf(ok.body)).toBe(200);
    expect(ok.body.claim.decision.evidence).toMatchObject({ identifierKind: "BANK_REFERENCE", duplicateCandidatesReviewed: 1, duplicateReviewConfirmed: true });

    // reverse order: a specific id first, an id-less approval after → the id-carrying credit is a candidate
    const late = await approve(fx.owner, none2!.claimId, noIdBody(52_000_00, { bankCreditedAt: credited(288) }));
    expect(late.status).toBe(409);
    expect(late.body.error.details.candidates.length).toBeGreaterThanOrEqual(2); // the id-less one and the id-carrying one
    expect((await approve(fx.owner, none2!.claimId, noIdBody(52_000_00, { bankCreditedAt: credited(288), confirmNoDuplicate: true }))).status).toBe(200);
    expect(await paymentCount(fx)).toBe(3);

    // a DIFFERENT specific id is provably a different credit: with no id-less credit around, no review is needed, however close
    const [p, q] = await claimsOf(fx, 53_000_00, 2);
    expect((await approve(fx.owner, p!.claimId, { verifiedAmountKobo: 53_000_00, bankCreditedAt: credited(60), bankTransactionId: specificId("PA") })).status).toBe(200);
    expect((await approve(fx.owner, q!.claimId, { verifiedAmountKobo: 53_000_00, bankCreditedAt: credited(59), bankTransactionId: specificId("PB") })).status).toBe(200);
  });

  it("v1.2 mixed references: an id-less approval and an id-carrying approval of the same amount RACING cannot both pass unreviewed", async () => {
    for (let i = 0; i < 3; i += 1) {
      const fx = await setupSchool();
      const [a, b] = await claimsOf(fx, 47_000_00, 2);
      const rs = await Promise.all([
        approve(fx.owner, a!.claimId, noIdBody(47_000_00, { bankCreditedAt: credited(100) })),
        approve(fx.bursar, b!.claimId, { verifiedAmountKobo: 47_000_00, bankCreditedAt: credited(93), bankTransactionId: specificId("RC") }),
      ]);
      expect(rs.map((r) => r.status).sort(), `round ${i}`).toEqual([200, 409]);
      expect(rs.find((r) => r.status === 409)!.body.error.code).toBe("BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED");
      expect(await paymentCount(fx)).toBe(1);
    }
  });

  it("v1.2: two GENUINE separate credits of the same amount remain approvable — concurrently, with distinct ids or with an explicit confirmation", async () => {
    const fx = await setupSchool();
    const [a, b, c, d] = await claimsOf(fx, 39_000_00, 4);
    // two specific, DIFFERENT ids racing: both succeed with nothing to confirm
    const ids = await Promise.all([
      approve(fx.owner, a!.claimId, { verifiedAmountKobo: 39_000_00, bankCreditedAt: credited(30), bankTransactionId: specificId("G1") }),
      approve(fx.bursar, b!.claimId, { verifiedAmountKobo: 39_000_00, bankCreditedAt: credited(29), bankTransactionId: specificId("G2") }),
    ]);
    expect(ids.map((r) => r.status)).toEqual([200, 200]);
    // two id-less credits racing, each confirming it is separate: both succeed, each audited as confirmed
    const confirmed = await Promise.all([
      approve(fx.owner, c!.claimId, noIdBody(39_000_00, { bankCreditedAt: credited(28), confirmNoDuplicate: true })),
      approve(fx.bursar, d!.claimId, noIdBody(39_000_00, { bankCreditedAt: credited(27), confirmNoDuplicate: true })),
    ]);
    expect(confirmed.map((r) => r.status), jsonOf(confirmed.map((r) => r.body.error))).toEqual([200, 200]);
    expect(await paymentCount(fx)).toBe(4);
    // different amounts never contend
    const e = await claimsOf(fx, 11_000_00, 1);
    const f = await claimsOf(fx, 12_000_00, 1);
    const apart = await Promise.all([
      approve(fx.owner, e[0]!.claimId, noIdBody(11_000_00)),
      approve(fx.bursar, f[0]!.claimId, noIdBody(12_000_00)),
    ]);
    expect(apart.map((r) => r.status)).toEqual([200, 200]);
  });

  it("v1.2 old-release compatibility: the claims CHECK accepts exactly what v1.1 wrote and still rejects incoherent rows", async () => {
    const fx = await setupSchool();
    const [c] = await claimsOf(fx, 15_000_00, 1);
    const ok = await approve(fx.owner, c!.claimId, { verifiedAmountKobo: 15_000_00, bankCreditedAt: credited(), bankTransactionId: specificId("CK") });
    expect(ok.status).toBe(200);
    const shape = (kind: string | null, norm: string | null) =>
      withTenant(fx.schoolId, (db) =>
        db.$executeRaw`UPDATE bank_transfer_claims SET identifier_kind = ${kind}, bank_txn_norm = ${norm} WHERE id = ${c!.claimId}`,
      );
    await expect(shape(null, `V11${runId}CLAIM1`)).resolves.toBeDefined(); // exactly what v1.1 wrote: no kind, a norm
    await expect(shape("WEAK_REFERENCE", null)).resolves.toBeDefined();
    await expect(shape("NONE", null)).resolves.toBeDefined();
    await expect(shape("BANK_REFERENCE", `V11${runId}CLAIM2`)).resolves.toBeDefined();
    for (const [kind, norm] of [[null, null], ["NONE", "X1234567"], ["WEAK_REFERENCE", "X1234567"], ["BANK_REFERENCE", null]] as const) {
      await expect(shape(kind, norm), `${kind}/${norm}`).rejects.toThrow();
    }
    // a claim written the v1.1 way is READ as a specific, officer-typed identifier
    await shape(null, `V11${runId}CLAIM3`);
    const dto = (await request(app.getHttpServer()).get(S(`/${c!.claimId}`)).set(auth(fx.owner))).body;
    expect(dto.decision.evidence).toMatchObject({ identifierKind: "BANK_REFERENCE", identifierSource: "STATEMENT", statementVerified: true });
  });

});
