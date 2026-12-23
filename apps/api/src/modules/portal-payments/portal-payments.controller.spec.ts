import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Test } from "@nestjs/testing";
import { ConfigModule } from "@nestjs/config";
import { APP_FILTER } from "@nestjs/core";
import { Global, INestApplication, Module } from "@nestjs/common";
import request from "supertest";

import { basePrisma, withTenant } from "@school-kit/db";

import { HttpExceptionFilter } from "../../common/http-exception.filter";
import { createGuardianSession } from "../../common/auth/guardian-sessions";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider";
import { PaystackService } from "../../common/paystack/paystack.service";
import { StorageModule } from "../../common/storage/storage.module";
import { PortalPaymentsModule } from "./portal-payments.module";

// This module tree doesn't route through the staff AuthGuard at all (this
// spec's routes go through GuardianAuthGuard) — but AuthGuard is still
// globally registered as APP_GUARD in production wiring, and Nest's DI
// discovers/constructs every provider it can reach, so its REDIS_AUTH_CLIENT
// dependency (added 2026-07-31 for the session cache) still needs to
// resolve here even though nothing in this spec exercises it. get always
// misses (null); set/del are no-ops — same pattern as the controller specs
// that DO route through AuthGuard.
const mockRedis = {
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn().mockResolvedValue("OK"),
  del: vi.fn().mockResolvedValue(1),
};
@Global()
@Module({
  providers: [{ provide: REDIS_AUTH_CLIENT, useValue: mockRedis }],
  exports: [REDIS_AUTH_CLIENT],
})
class MockRedisAuthModule {}

// Phase 4 / Slice 5 — same real-HTTP-through-GuardianAuthGuard discipline
// as Slices 3/4, plus payment-specific correctness this slice's plan-first
// named explicitly: kobo-exact server-computed amount, can't pay an
// already-fully-paid invoice, can't pay another family's invoice, and
// webhook idempotency for a guardian-initiated row (the shared webhook
// code is unchanged — this test is what actually proves that claim rather
// than just asserting it in a comment).

interface InitCallArgs {
  amount: number;
  email: string;
  reference: string;
  callbackUrl?: string;
}

function makePaystackStub() {
  return {
    initializeTransaction: vi.fn(async ({ reference }: InitCallArgs) => ({
      authorization_url: `https://checkout.paystack.com/${reference}`,
      access_code: `ac_${reference}`,
      reference,
    })),
    // Default: "abandoned", not "success" — the realistic state for a
    // checkout that was initiated but not (yet, or ever) completed.
    // verifyAndApply treats anything other than "success" as a failure,
    // so this is the default outcome for any test that doesn't
    // specifically mock a completed payment.
    verifyTransaction: vi.fn(async (reference: string) => ({
      status: "abandoned",
      currency: "NGN",
      reference,
      amount: 0,
      paid_at: null as string | null,
    })),
  };
}

describe("PortalPaymentsController (Phase 4 / Slice 5)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const schoolIdsToCleanup = new Set<string>();
  let app: INestApplication;
  const paystackStub = makePaystackStub();

  let schoolA: string;
  let schoolB: string;
  let guardianA1: string; // linked to studentA1 (ISSUED invoice, real balance)
  let guardianA2: string; // linked to studentA2 (fully PAID invoice)
  let guardianB1: string; // school B
  let studentA1: string;
  let studentA2: string;
  let studentB1: string;
  let invoiceA1: string; // balance = 500_000_00
  let invoiceA1Due: number;
  let invoiceA2Paid: string; // already fully paid
  let invoiceB1: string;
  let tokenA1: string;
  let tokenA2: string;
  let tokenB1: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      // ConfigModule.forRoot + StorageModule weren't needed before this
      // slice's PaymentsModule import — PaymentsModule pulls in
      // PayrollModule, whose PayrollService constructor requires the real
      // (globally-registered) StorageService. PaymentsService itself also
      // needs a genuinely working StorageService: verifyAndApply's
      // success path generates a real receipt on disk, exercised by this
      // spec's own concurrency tests below. Mirrors AppModule's own
      // ConfigModule.forRoot + StorageModule wiring (see app.module.ts).
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        MockRedisAuthModule,
        StorageModule,
        PortalPaymentsModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    })
      .overrideProvider(PaystackService)
      .useValue(paystackStub)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api/v1");
    await app.init();

    // Paystack subaccount routing (compressed plan-first, 2026-07-31) —
    // every school defaults to manual-only, so this spec's fixture schools
    // (which exercise the guardian-facing Paystack checkout flow) need it
    // pre-enabled directly via basePrisma. The gate that rejects a
    // manual-only school is covered separately below (schoolC).
    const schoolRowA = await basePrisma.school.create({
      data: {
        name: `Portal Payments Spec A ${runId}`,
        slug: `portal-payments-a-${runId}`,
        paystackPaymentsEnabled: true,
        paystackSubaccountCode: `ACCT_test_ppay_a_${runId}`,
      },
      select: { id: true },
    });
    schoolA = schoolRowA.id;
    schoolIdsToCleanup.add(schoolA);

    const schoolRowB = await basePrisma.school.create({
      data: {
        name: `Portal Payments Spec B ${runId}`,
        slug: `portal-payments-b-${runId}`,
        paystackPaymentsEnabled: true,
        paystackSubaccountCode: `ACCT_test_ppay_b_${runId}`,
      },
      select: { id: true },
    });
    schoolB = schoolRowB.id;
    schoolIdsToCleanup.add(schoolB);

    await withTenant(schoolA, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId: schoolA, label: `2025/2026-ppay-${runId}`, startDate: new Date("2025-09-01"), endDate: new Date("2026-07-31") },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId: schoolA, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2025-12-15") },
        select: { id: true },
      });

      const gA1 = await db.guardian.create({
        data: { schoolId: schoolA, firstName: "Ada", lastName: `GuardianA1-${runId}`, relationship: "MOTHER", phone: `+234803${runId}1`, email: `guardian-a1-${runId}@example.test` },
        select: { id: true },
      });
      const gA2 = await db.guardian.create({
        data: { schoolId: schoolA, firstName: "Bola", lastName: `GuardianA2-${runId}`, relationship: "FATHER", phone: `+234803${runId}2` },
        select: { id: true },
      });
      guardianA1 = gA1.id;
      guardianA2 = gA2.id;

      const sA1 = await db.student.create({
        data: { schoolId: schoolA, admissionNumber: `ADM-PP-A1-${runId}`, firstName: "Student", lastName: `A1-${runId}`, dateOfBirth: new Date("2015-01-01"), gender: "FEMALE" },
        select: { id: true },
      });
      const sA2 = await db.student.create({
        data: { schoolId: schoolA, admissionNumber: `ADM-PP-A2-${runId}`, firstName: "Student", lastName: `A2-${runId}`, dateOfBirth: new Date("2016-01-01"), gender: "MALE" },
        select: { id: true },
      });
      studentA1 = sA1.id;
      studentA2 = sA2.id;

      await db.studentGuardian.create({ data: { schoolId: schoolA, studentId: studentA1, guardianId: guardianA1, isPrimary: true, canPickup: true } });
      await db.studentGuardian.create({ data: { schoolId: schoolA, studentId: studentA2, guardianId: guardianA2, isPrimary: true, canPickup: true } });

      invoiceA1Due = 500_000_00;
      const invA1 = await db.invoice.create({
        data: {
          schoolId: schoolA, studentId: studentA1, termId: term.id, academicYearId: year.id,
          status: "ISSUED", items: [], totalAmount: invoiceA1Due, totalDiscount: 0,
          totalDue: invoiceA1Due, totalPaid: 0, issuedAt: new Date(),
        },
        select: { id: true },
      });
      invoiceA1 = invA1.id;

      const invA2 = await db.invoice.create({
        data: {
          schoolId: schoolA, studentId: studentA2, termId: term.id, academicYearId: year.id,
          status: "PAID", items: [], totalAmount: 200_000_00, totalDiscount: 0,
          totalDue: 200_000_00, totalPaid: 200_000_00, issuedAt: new Date(),
        },
        select: { id: true },
      });
      invoiceA2Paid = invA2.id;
    });

    await withTenant(schoolB, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId: schoolB, label: `2025/2026-ppay-b-${runId}`, startDate: new Date("2025-09-01"), endDate: new Date("2026-07-31") },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId: schoolB, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2025-12-15") },
        select: { id: true },
      });

      const gB1 = await db.guardian.create({
        data: { schoolId: schoolB, firstName: "Dupe", lastName: `GuardianB1-${runId}`, relationship: "MOTHER", phone: `+234803${runId}3` },
        select: { id: true },
      });
      guardianB1 = gB1.id;

      const sB1 = await db.student.create({
        data: { schoolId: schoolB, admissionNumber: `ADM-PP-B1-${runId}`, firstName: "Student", lastName: `B1-${runId}`, dateOfBirth: new Date("2015-06-01"), gender: "OTHER" },
        select: { id: true },
      });
      studentB1 = sB1.id;

      await db.studentGuardian.create({ data: { schoolId: schoolB, studentId: studentB1, guardianId: guardianB1, isPrimary: true, canPickup: true } });

      const invB1 = await db.invoice.create({
        data: {
          schoolId: schoolB, studentId: studentB1, termId: term.id, academicYearId: year.id,
          status: "ISSUED", items: [], totalAmount: 100_000_00, totalDiscount: 0,
          totalDue: 100_000_00, totalPaid: 0, issuedAt: new Date(),
        },
        select: { id: true },
      });
      invoiceB1 = invB1.id;
    });

    ({ rawToken: tokenA1 } = await createGuardianSession(schoolA, guardianA1, { ipAddress: "127.0.0.1", userAgent: "vitest" }));
    ({ rawToken: tokenA2 } = await createGuardianSession(schoolA, guardianA2, { ipAddress: "127.0.0.1", userAgent: "vitest" }));
    ({ rawToken: tokenB1 } = await createGuardianSession(schoolB, guardianB1, { ipAddress: "127.0.0.1", userAgent: "vitest" }));
  });

  afterAll(async () => {
    await app.close();
    for (const id of schoolIdsToCleanup) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  // ---------------------------------------------------------------------
  // POST /portal/students/:id/invoices/:invoiceId/pay
  // ---------------------------------------------------------------------

  it("happy path: creates a PENDING payment for the exact outstanding balance, kobo-precise, and calls Paystack with it", async () => {
    // Distinct portal and staff bases, so the callback assertion below proves
    // WHICH base the checkout returns a parent to — not merely the path.
    const originalEnv = { portal: process.env.PORTAL_BASE_URL, web: process.env.WEB_BASE_URL };
    process.env.PORTAL_BASE_URL = "https://portal.prod.example.test";
    process.env.WEB_BASE_URL = "https://staff.prod.example.test";
    let res: request.Response;
    try {
      res = await request(app.getHttpServer())
        .post(`/api/v1/portal/students/${studentA1}/invoices/${invoiceA1}/pay`)
        .set("Authorization", `Bearer ${tokenA1}`);
    } finally {
      for (const [key, value] of [["PORTAL_BASE_URL", originalEnv.portal], ["WEB_BASE_URL", originalEnv.web]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(res.status).toBe(200);
    expect(res.body.authorizationUrl).toContain("checkout.paystack.com");
    expect(res.body.reference).toMatch(/^PSK-[0-9a-f-]{36}-[0-9a-f-]{36}$/);
    expect(res.body.paymentId).toBeTruthy();

    const payment = await withTenant(schoolA, (db) =>
      db.payment.findUniqueOrThrow({
        where: { id: res.body.paymentId },
        select: { status: true, method: true, amount: true, paystackReference: true, recordedBy: true },
      }),
    );
    expect(payment.status).toBe("PENDING");
    expect(payment.method).toBe("PAYSTACK");
    expect(payment.amount).toBe(invoiceA1Due); // kobo-exact — no partial amount possible
    expect(payment.paystackReference).toBe(res.body.reference);
    expect(payment.recordedBy).toBeNull(); // no staff actor

    const initCall = paystackStub.initializeTransaction.mock.calls.at(-1)?.[0];
    expect(initCall).toBeDefined();
    if (!initCall) throw new Error("unreachable — asserted above");
    expect(initCall.amount).toBe(invoiceA1Due);
    expect(initCall.email).toBe(`guardian-a1-${runId}@example.test`); // the CALLING guardian's own email
    // Exact, not toContain: Paystack sends the parent's browser here after
    // checkout, and the staff app has no /payments/callback for a guardian.
    expect(initCall.callbackUrl).toBe("https://portal.prod.example.test/payments/callback");
  });

  it("returnTo \"app\" sends Paystack to the portal page that hands back to the app", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("app-return");
    const original = process.env.PORTAL_BASE_URL;
    process.env.PORTAL_BASE_URL = "https://portal.prod.example.test";
    let res: request.Response;
    try {
      res = await request(app.getHttpServer())
        .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
        .set("Authorization", `Bearer ${token}`)
        .send({ returnTo: "app" });
    } finally {
      if (original === undefined) delete process.env.PORTAL_BASE_URL;
      else process.env.PORTAL_BASE_URL = original;
    }
    expect(res.status).toBe(200);
    expect(paystackStub.initializeTransaction.mock.calls.at(-1)?.[0].callbackUrl).toBe(
      "https://portal.prod.example.test/payments/callback/app",
    );
  });

  it("returnTo accepts only the fixed choices: a URL or an unknown field is a 400 and starts no payment", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("bad-return");
    const callsBefore = paystackStub.initializeTransaction.mock.calls.length;
    for (const body of [{ returnTo: "https://evil.example/steal" }, { returnTo: "app", callbackUrl: "https://evil.example" }]) {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
        .set("Authorization", `Bearer ${token}`)
        .send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect(paystackStub.initializeTransaction.mock.calls.length).toBe(callsBefore);
  });

  it("cannot pay an already-fully-paid invoice → INVOICE_ALREADY_PAID", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA2}/invoices/${invoiceA2Paid}/pay`)
      .set("Authorization", `Bearer ${tokenA2}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("INVOICE_ALREADY_PAID");
  });

  it("a second attempt while one is already in-flight → PAYMENT_ALREADY_IN_PROGRESS", async () => {
    const { schoolId, studentId, invoiceId, guardianId, token } = await seedFreshInvoice("inflight");

    const first = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`);
    expect(first.status).toBe(200);

    const second = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("PAYMENT_ALREADY_IN_PROGRESS");

    void schoolId;
    void guardianId;
  });

  it("SAME-SCHOOL cross-guardian block: guardian A1 cannot pay A2's child's invoice", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA2}/invoices/${invoiceA2Paid}/pay`)
      .set("Authorization", `Bearer ${tokenA1}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("CROSS-TENANT block: guardian A1 cannot pay school B's child's invoice", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentB1}/invoices/${invoiceB1}/pay`)
      .set("Authorization", `Bearer ${tokenA1}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("guardian B1 (school B) cannot pay school A's invoice either, symmetrically", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA1}/invoices/${invoiceA1}/pay`)
      .set("Authorization", `Bearer ${tokenB1}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("no bearer token → 401", async () => {
    const res = await request(app.getHttpServer()).post(
      `/api/v1/portal/students/${studentA1}/invoices/${invoiceA1}/pay`,
    );
    expect(res.status).toBe(401);
  });

  it("PAYSTACK_NOT_ENABLED: a manual-only school (the real default) rejects the pay endpoint server-side", async () => {
    // Fresh school WITHOUT the fixture's paystackPaymentsEnabled override —
    // this is what every real school looks like until an owner/admin
    // configures + enables a subaccount (compressed plan-first, 2026-07-31).
    const schoolC = await basePrisma.school.create({
      data: { name: `Portal Payments Spec C ${runId}`, slug: `portal-payments-c-${runId}` },
      select: { id: true },
    });
    schoolIdsToCleanup.add(schoolC.id);

    const { studentId, invoiceId, guardianId } = await withTenant(schoolC.id, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId: schoolC.id, label: `2025/2026-ppay-c-${runId}`, startDate: new Date("2025-09-01"), endDate: new Date("2026-07-31") },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId: schoolC.id, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2025-12-15") },
        select: { id: true },
      });
      const guardian = await db.guardian.create({
        data: { schoolId: schoolC.id, firstName: "Chika", lastName: `GuardianC-${runId}`, relationship: "MOTHER", phone: `+234805${runId}9` },
        select: { id: true },
      });
      const student = await db.student.create({
        data: { schoolId: schoolC.id, admissionNumber: `ADM-PP-C-${runId}`, firstName: "Student", lastName: `C-${runId}`, dateOfBirth: new Date("2015-01-01"), gender: "MALE" },
        select: { id: true },
      });
      await db.studentGuardian.create({
        data: { schoolId: schoolC.id, studentId: student.id, guardianId: guardian.id, isPrimary: true, canPickup: true },
      });
      const invoice = await db.invoice.create({
        data: {
          schoolId: schoolC.id, studentId: student.id, termId: term.id, academicYearId: year.id,
          status: "ISSUED", items: [], totalAmount: 75_000_00, totalDiscount: 0,
          totalDue: 75_000_00, totalPaid: 0, issuedAt: new Date(),
        },
        select: { id: true },
      });
      return { studentId: student.id, invoiceId: invoice.id, guardianId: guardian.id };
    });

    const { rawToken: tokenC } = await createGuardianSession(schoolC.id, guardianId, {
      ipAddress: "127.0.0.1",
      userAgent: "vitest",
    });

    const callsBefore = paystackStub.initializeTransaction.mock.calls.length;
    const res = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${tokenC}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("PAYSTACK_NOT_ENABLED");
    // Rejected before ever calling Paystack, and no dangling PENDING row.
    expect(paystackStub.initializeTransaction.mock.calls.length).toBe(callsBefore);
    const rows = await withTenant(schoolC.id, (db) =>
      db.payment.findMany({ where: { invoiceId }, select: { id: true } }),
    );
    expect(rows).toHaveLength(0);
  });

  it("keeps a lost initialization response recoverable and never initializes a replay twice", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("apifail");
    const before = paystackStub.initializeTransaction.mock.calls.length;
    paystackStub.initializeTransaction.mockRejectedValueOnce(new Error("Paystack API down"));
    const body = { requestId: "a3100000-0000-4000-8000-000000000001" };
    const submit = () => request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`).send(body);
    const first = await submit();
    expect(first.status).toBe(409);
    expect(first.body.error.code).toBe("GUARDIAN_CHECKOUT_RECOVER");
    const [payment] = await withTenant(schoolA, (db) =>
      db.payment.findMany({ where: { invoiceId }, select: { id: true, status: true, paystackReference: true } }),
    );
    expect(payment?.status).toBe("PENDING");
    expect(first.body.error.details).toEqual({ paymentId: payment?.id, reference: payment?.paystackReference });
    const replay = await submit();
    expect(replay.body.error.details).toEqual(first.body.error.details);
    expect(paystackStub.initializeTransaction.mock.calls).toHaveLength(before + 1);
  });

  it("replays an initialized guardian checkout with the same URL and reference", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("idempotent");
    const before = paystackStub.initializeTransaction.mock.calls.length;
    const body = { requestId: "a3100000-0000-4000-8000-000000000002" };
    const submit = () => request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`).send(body);
    const attempts = await Promise.all([submit(), submit()]);
    const first = attempts.find((response) => response.status === 200);
    expect(first).toBeDefined();
    for (const response of attempts) {
      if (response.status === 200) expect(response.body).toEqual(first?.body);
      else {
        expect(response.status).toBe(409);
        expect(response.body.error.details.reference).toBe(first?.body.reference);
      }
    }
    expect((await submit()).body).toEqual(first?.body);
    expect(paystackStub.initializeTransaction.mock.calls).toHaveLength(before + 1);
  });

  // ---------------------------------------------------------------------
  // GET /portal/payments/:reference — active verify-and-apply
  //
  // This is no longer a passive read: it delegates to the same
  // PaymentsService.verifyAndApply the staff endpoint uses, so every poll
  // genuinely calls Paystack and applies whatever it reports. See
  // payments.service.spec.ts for verifyAndApply's own unit coverage
  // (terminal short-circuit, atomic claim) — these tests cover the
  // guardian-facing wrapper: authorization-before-Paystack-call, DTO
  // shape, and the two real outcomes (confirmed vs. not-yet-completed).
  // ---------------------------------------------------------------------

  it("verify: actively confirms a completed payment against Paystack (PENDING → SUCCESS)", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("verify-success");
    const init = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`);
    expect(init.status).toBe(200);

    paystackStub.verifyTransaction.mockResolvedValueOnce({
      status: "success",
      currency: "NGN",
      reference: init.body.reference,
      amount: invoiceA1Due,
      paid_at: new Date().toISOString(),
    });

    const res = await request(app.getHttpServer())
      .get(`/api/v1/portal/payments/${init.body.reference}`)
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(init.body.paymentId);
    expect(res.body.status).toBe("SUCCESS");
    expect(res.body.method).toBe("PAYSTACK");

    const invoice = await withTenant(schoolA, (db) =>
      db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { totalPaid: true, status: true } }),
    );
    expect(invoice.totalPaid).toBe(invoiceA1Due);
    expect(invoice.status).toBe("PAID");
  });

  it("verify: reports FAILED when Paystack has nothing successful to confirm yet", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("verify-not-yet");
    const init = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`);
    expect(init.status).toBe(200);

    // Default stub resolves "abandoned" — the guardian never completed
    // checkout (or Paystack hasn't finished processing it).
    const res = await request(app.getHttpServer())
      .get(`/api/v1/portal/payments/${init.body.reference}`)
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(init.body.paymentId);
    expect(res.body.status).toBe("FAILED");
  });

  it("verify: SAME-SCHOOL cross-guardian block — rejected before any Paystack call", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA1}/invoices/${invoiceA1}/pay`)
      .set("Authorization", `Bearer ${tokenA1}`);
    // invoiceA1 already has an in-flight payment from an earlier test in
    // this file — that's fine, this test only needs SOME reference minted
    // for guardian A1, whether this call succeeds or 409s.
    const reference =
      res.status === 200
        ? res.body.reference
        : (
            await withTenant(schoolA, (db) =>
              db.payment.findFirstOrThrow({ where: { invoiceId: invoiceA1 }, select: { paystackReference: true } }),
            )
          ).paystackReference;

    const callsBefore = paystackStub.verifyTransaction.mock.calls.length;
    const readAsWrongGuardian = await request(app.getHttpServer())
      .get(`/api/v1/portal/payments/${reference}`)
      .set("Authorization", `Bearer ${tokenA2}`);
    expect(readAsWrongGuardian.status).toBe(403);
    expect(readAsWrongGuardian.body.error.code).toBe("FORBIDDEN");
    // Authorization runs before verifyAndApply — a guardian with no
    // business polling this reference never causes a Paystack API call.
    expect(paystackStub.verifyTransaction.mock.calls.length).toBe(callsBefore);
  });

  it("verify: an unrecognized/malformed reference → 404, not a crash", async () => {
    const res = await request(app.getHttpServer())
      .get(`/api/v1/portal/payments/not-a-real-reference`)
      .set("Authorization", `Bearer ${tokenA1}`);
    expect(res.status).toBe(404);
  });

  it("response contains exactly the narrow portal field set — no schoolId/recordedBy leak through", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("shape");
    const init = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`);

    const res = await request(app.getHttpServer())
      .get(`/api/v1/portal/payments/${init.body.reference}`)
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(
      ["id", "invoiceId", "purpose", "studentId", "installmentId", "receiptStatus", "amount", "method", "status", "paidAt", "createdAt", "updatedAt"].sort(),
    );
  });

  // ---------------------------------------------------------------------
  // verifyAndApply concurrency — two independent triggers (guardian poll
  // + webhook) can now race to apply the same result. Proving it, not
  // just asserting it, mirrors the existing webhook-replay test's own
  // discipline below.
  // ---------------------------------------------------------------------

  it("two concurrent guardian polls of the same reference apply the success exactly once", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("verify-concurrent-poll");
    const init = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`);
    expect(init.status).toBe(200);
    const { reference, paymentId } = init.body;

    paystackStub.verifyTransaction.mockResolvedValue({
      status: "success",
      currency: "NGN",
      reference,
      amount: invoiceA1Due,
      paid_at: new Date().toISOString(),
    });

    const [first, second] = await Promise.all([
      request(app.getHttpServer()).get(`/api/v1/portal/payments/${reference}`).set("Authorization", `Bearer ${token}`),
      request(app.getHttpServer()).get(`/api/v1/portal/payments/${reference}`).set("Authorization", `Bearer ${token}`),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.status).toBe("SUCCESS");
    expect(second.body.status).toBe("SUCCESS");

    const invoice = await withTenant(schoolA, (db) =>
      db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { totalPaid: true, status: true } }),
    );
    // Not doubled — proves the atomic claim, not just that both responses
    // happened to look right.
    expect(invoice.totalPaid).toBe(invoiceA1Due);
    expect(invoice.status).toBe("PAID");

    const confirmRows = await withTenant(schoolA, (db) =>
      db.auditLog.findMany({ where: { action: "payment.paystack-confirm", entityId: paymentId } }),
    );
    expect(confirmRows).toHaveLength(1);
  });

  it("a guardian poll racing the webhook for the same payment applies once, not twice", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("verify-race-webhook");
    const init = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`);
    expect(init.status).toBe(200);
    const { reference, paymentId } = init.body;

    paystackStub.verifyTransaction.mockResolvedValue({
      status: "success",
      currency: "NGN",
      reference,
      amount: invoiceA1Due,
      paid_at: new Date().toISOString(),
    });

    const os = await import("node:os");
    const path = await import("node:path");
    const { PaymentsService } = await import("../payments/payments.service.js");
    const { StorageService } = await import("../../common/storage/storage.service.js");
    const { FilesystemStorageDriver } = await import("../../common/storage/filesystem-storage.driver.js");
    const { PaymentPlanService } = await import("../payments/payment-plan.service.js");

    const storage = new StorageService(
      new FilesystemStorageDriver(path.join(os.tmpdir(), `sk-portal-pay-race-${runId}`), {
        baseUrl: "http://localhost:4000/api/v1",
        secret: "test-secret",
      }),
    );
    const paymentsSvc = new PaymentsService(storage, paystackStub as never, new PaymentPlanService());

    const event = {
      event: "charge.success",
      data: { reference, status: "success", amount: invoiceA1Due, currency: "NGN", paid_at: new Date().toISOString() },
    };

    const [pollRes] = await Promise.all([
      request(app.getHttpServer()).get(`/api/v1/portal/payments/${reference}`).set("Authorization", `Bearer ${token}`),
      paymentsSvc.handleWebhook(event),
    ]);
    expect(pollRes.status).toBe(200);
    expect(pollRes.body.status).toBe("SUCCESS");

    const invoice = await withTenant(schoolA, (db) =>
      db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { totalPaid: true, status: true } }),
    );
    expect(invoice.totalPaid).toBe(invoiceA1Due);
    expect(invoice.status).toBe("PAID");

    const confirmRows = await withTenant(schoolA, (db) =>
      db.auditLog.findMany({ where: { action: "payment.paystack-confirm", entityId: paymentId } }),
    );
    expect(confirmRows).toHaveLength(1);
  });

  // ---------------------------------------------------------------------
  // Webhook idempotency — the shared, unchanged code path, exercised
  // against a guardian-initiated row specifically (see this file's own
  // header comment for why this matters more than a comment claiming it).
  // ---------------------------------------------------------------------

  it("a duplicate charge.success webhook for a guardian-initiated payment applies once, not twice", async () => {
    const { studentId, invoiceId, token } = await seedFreshInvoice("webhook");
    const init = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentId}/invoices/${invoiceId}/pay`)
      .set("Authorization", `Bearer ${token}`);
    expect(init.status).toBe(200);
    const { reference, paymentId } = init.body;
    paystackStub.verifyTransaction.mockResolvedValueOnce({ status: "abandoned", currency: "NGN", reference, amount: 0, paid_at: null });
    const firstPoll = await request(app.getHttpServer())
      .get(`/api/v1/portal/payments/${reference}`)
      .set("Authorization", `Bearer ${token}`);
    expect(firstPoll.body.status).toBe("FAILED");

    const os = await import("node:os");
    const path = await import("node:path");
    const { PaymentsService } = await import("../payments/payments.service.js");
    const { StorageService } = await import("../../common/storage/storage.service.js");
    const { FilesystemStorageDriver } = await import("../../common/storage/filesystem-storage.driver.js");
    const { PaymentPlanService } = await import("../payments/payment-plan.service.js");

    const storage = new StorageService(
      new FilesystemStorageDriver(path.join(os.tmpdir(), `sk-portal-pay-webhook-${runId}`), {
        baseUrl: "http://localhost:4000/api/v1",
        secret: "test-secret",
      }),
    );
    const paymentsSvc = new PaymentsService(storage, makePaystackStub() as never, new PaymentPlanService());

    const event = {
      event: "charge.success",
      data: { reference, status: "success", amount: invoiceA1Due, currency: "NGN", paid_at: new Date().toISOString() },
    };

    await paymentsSvc.handleWebhook(event);
    const afterFirst = await withTenant(schoolA, (db) =>
      db.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { status: true } }),
    );
    expect(afterFirst.status).toBe("SUCCESS");

    const invoiceAfterFirst = await withTenant(schoolA, (db) =>
      db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { totalPaid: true, status: true } }),
    );

    // Replay the SAME event a second time.
    await paymentsSvc.handleWebhook(event);

    const invoiceAfterSecond = await withTenant(schoolA, (db) =>
      db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { totalPaid: true, status: true } }),
    );
    expect(invoiceAfterSecond.totalPaid).toBe(invoiceAfterFirst.totalPaid);
    expect(invoiceAfterSecond.status).toBe(invoiceAfterFirst.status);
  });

  // ---------------------------------------------------------------------
  // Student wallet top-up (docs/modules/student-credit.md): any amount,
  // purpose = WALLET, no invoice; verified success grants the ledger.
  // ---------------------------------------------------------------------

  it("wallet top-up: any amount, replay resumes, verified success grants once", async () => {
    await basePrisma.school.update({
      where: { id: schoolA },
      data: { featureSwitches: { "student-credit": true } },
    });
    const requestId = "123e4567-e89b-42d3-a456-426614174000";
    const amountKobo = 123_456; // ₦1,234.56 — deliberately not an invoice balance
    const init = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA1}/wallet/top-up`)
      .set("Authorization", `Bearer ${tokenA1}`)
      .send({ amountKobo, requestId });
    expect(init.status).toBe(200);
    expect(init.body.authorizationUrl).toContain("checkout.paystack.com");
    const { reference, paymentId } = init.body;

    const payment = await withTenant(schoolA, (db) =>
      db.payment.findUniqueOrThrow({
        where: { id: paymentId },
        select: { status: true, purpose: true, invoiceId: true, amount: true, studentId: true },
      }),
    );
    expect(payment).toMatchObject({
      status: "PENDING", purpose: "WALLET", invoiceId: null,
      amount: amountKobo, studentId: studentA1,
    });
    const initCall = paystackStub.initializeTransaction.mock.calls.at(-1)?.[0];
    expect(initCall?.amount).toBe(amountKobo);

    // Same requestId + amount replays the same checkout, no second charge.
    const replay = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA1}/wallet/top-up`)
      .set("Authorization", `Bearer ${tokenA1}`)
      .send({ amountKobo, requestId });
    expect(replay.status).toBe(200);
    expect(replay.body.paymentId).toBe(paymentId);
    expect(replay.body.reference).toBe(reference);

    // Same requestId, different amount: conflict, never a silent second top-up.
    const conflict = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA1}/wallet/top-up`)
      .set("Authorization", `Bearer ${tokenA1}`)
      .send({ amountKobo: amountKobo + 100, requestId });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("IDEMPOTENCY_CONFLICT");

    // Verified success grants the full amount to the wallet ledger.
    paystackStub.verifyTransaction.mockResolvedValue({
      status: "success", currency: "NGN", reference, amount: amountKobo,
      paid_at: new Date().toISOString(),
    });
    const verified = await request(app.getHttpServer())
      .get(`/api/v1/portal/payments/${reference}`)
      .set("Authorization", `Bearer ${tokenA1}`);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      status: "SUCCESS", purpose: "WALLET", invoiceId: null,
      amount: amountKobo, allocatedKobo: 0, creditGrantedKobo: amountKobo,
      receiptStatus: "NOT_APPLICABLE",
    });

    const entries = await withTenant(schoolA, (db) =>
      db.studentCreditEntry.findMany({ where: { schoolId: schoolA, sourcePaymentId: paymentId } }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "GRANT", amountKobo, studentId: studentA1,
      reference: `wallet-topup:${paymentId}`, reason: "Parent wallet top-up",
    });

    // Webhook replay after verify: still one grant, one confirm audit.
    const os = await import("node:os");
    const path = await import("node:path");
    const { PaymentsService } = await import("../payments/payments.service.js");
    const { StorageService } = await import("../../common/storage/storage.service.js");
    const { FilesystemStorageDriver } = await import("../../common/storage/filesystem-storage.driver.js");
    const { PaymentPlanService } = await import("../payments/payment-plan.service.js");
    const { StudentCreditService } = await import("../payments/student-credit.service.js");
    const { FeatureSwitchesService } = await import("../../common/features/feature-switches.service.js");
    const { ConfigService } = await import("@nestjs/config");
    const storage = new StorageService(
      new FilesystemStorageDriver(path.join(os.tmpdir(), `school-kit-wallet-spec-${runId}`), {
        baseUrl: "http://localhost:4000/api/v1",
        secret: "wallet-spec-secret",
      }),
    );
    const paymentsSvc = new PaymentsService(
      storage, makePaystackStub() as never, new PaymentPlanService(),
      undefined, undefined, undefined,
      new StudentCreditService(new FeatureSwitchesService(new ConfigService()), new PaymentPlanService()),
    );
    await paymentsSvc.handleWebhook({
      event: "charge.success",
      data: { reference, status: "success", amount: amountKobo, currency: "NGN", paid_at: new Date().toISOString() },
    });
    const entriesAfter = await withTenant(schoolA, (db) =>
      db.studentCreditEntry.findMany({ where: { schoolId: schoolA, sourcePaymentId: paymentId } }),
    );
    expect(entriesAfter).toHaveLength(1);
    const confirmRows = await withTenant(schoolA, (db) =>
      db.auditLog.findMany({ where: { action: "payment.paystack-confirm", entityId: paymentId } }),
    );
    expect(confirmRows).toHaveLength(1);
  });

  it("wallet top-up is refused while the wallet is switched off, and for another family's child", async () => {
    // School B never enabled student-credit.
    const off = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentB1}/wallet/top-up`)
      .set("Authorization", `Bearer ${tokenB1}`)
      .send({ amountKobo: 50_000 });
    expect(off.status).toBe(403);
    expect(off.body.error.code).toBe("STUDENT_CREDIT_DISABLED");
    const rows = await withTenant(schoolB, (db) =>
      db.payment.findMany({ where: { schoolId: schoolB, purpose: "WALLET" } }),
    );
    expect(rows).toHaveLength(0);

    // Guardian A2 is not linked to student A1.
    const foreign = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA1}/wallet/top-up`)
      .set("Authorization", `Bearer ${tokenA2}`)
      .send({ amountKobo: 50_000 });
    expect([403, 404]).toContain(foreign.status);

    // Below the ₦1 minimum is a validation error, never a checkout.
    const tiny = await request(app.getHttpServer())
      .post(`/api/v1/portal/students/${studentA1}/wallet/top-up`)
      .set("Authorization", `Bearer ${tokenA1}`)
      .send({ amountKobo: 50 });
    expect(tiny.status).toBe(400);
  });

  // ---------------------------------------------------------------------
  // Shared fixture — a fresh ISSUED invoice + guardian + student, isolated
  // per test so the in-flight/webhook tests don't collide with each other
  // or with the beforeAll-seeded fixtures.
  // ---------------------------------------------------------------------

  async function seedFreshInvoice(suffix: string) {
    const seeded = await withTenant(schoolA, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId: schoolA, label: `2025/2026-ppay-${suffix}-${runId}`, startDate: new Date("2025-09-01"), endDate: new Date("2026-07-31") },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId: schoolA, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2025-12-15") },
        select: { id: true },
      });
      const guardian = await db.guardian.create({
        data: { schoolId: schoolA, firstName: "Extra", lastName: `Guardian-${suffix}-${runId}`, relationship: "MOTHER", phone: `+234804${runId}${suffix.length}` },
        select: { id: true },
      });
      const student = await db.student.create({
        data: { schoolId: schoolA, admissionNumber: `ADM-PP-${suffix}-${runId}`, firstName: "Student", lastName: `${suffix}-${runId}`, dateOfBirth: new Date("2015-01-01"), gender: "FEMALE" },
        select: { id: true },
      });
      await db.studentGuardian.create({
        data: { schoolId: schoolA, studentId: student.id, guardianId: guardian.id, isPrimary: true, canPickup: true },
      });
      const invoice = await db.invoice.create({
        data: {
          schoolId: schoolA, studentId: student.id, termId: term.id, academicYearId: year.id,
          status: "ISSUED", items: [], totalAmount: invoiceA1Due, totalDiscount: 0,
          totalDue: invoiceA1Due, totalPaid: 0, issuedAt: new Date(),
        },
        select: { id: true },
      });
      return { guardianId: guardian.id, studentId: student.id, invoiceId: invoice.id };
    });

    // createGuardianSession opens its own withTenant transaction — must run
    // AFTER the outer one above closes, not nested inside it. Nesting it
    // meant the inner transaction's guardian_sessions INSERT ran without
    // the outer transaction's app.current_school_id GUC in scope (each
    // withTenant call gets its own SET LOCAL, scoped to its own
    // transaction), which FORCE RLS correctly rejected. Found by actually
    // running this suite, not just typechecking it.
    const { rawToken } = await createGuardianSession(schoolA, seeded.guardianId, {
      ipAddress: "127.0.0.1",
      userAgent: "vitest",
    });

    return { schoolId: schoolA, ...seeded, token: rawToken };
  }
});
