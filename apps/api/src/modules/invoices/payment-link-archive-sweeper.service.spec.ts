import { Test } from "@nestjs/testing";
import { SchedulerRegistry } from "@nestjs/schedule";
import { ScheduleModule } from "@nestjs/schedule";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { basePrisma, withTenant, type InvoiceStatus, type PaymentLinkStatus } from "@school-kit/db";

import * as password from "../../common/auth/password.js";
import { createSession } from "../../common/auth/sessions.js";
import { PaymentPlanService } from "../payments/payment-plan.service.js";
import { PaymentsService } from "../payments/payments.service.js";
import { PaymentLinkArchiveSweeperService } from "./payment-link-archive-sweeper.service.js";
import { PaymentLinkInvalidationService } from "./payment-link-invalidation.service.js";
import { PaymentLinksService } from "./payment-links.service.js";

// PR #605 phase 2 — C7 stuck-link archival: the 15-minute sweeper, backoff,
// GET-verify-before-POST, manual retry, audited 24 h bypass, expiry
// end-of-block. Paystack is a vi.fn() stub throughout; the DB is real.
//
// Link validity is 7 days; backoff is 5/10/20/40/80 min … capped at 6 h
// (archiveRetryDelayMs). A link leaves ARCHIVE_PENDING only by provider
// confirmation, by a GET showing archived: true, or by its own expiry.

const runId = Math.random().toString(36).slice(2, 8);
const PASSWORD = "Correct-Horse-9";
const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };
const AMOUNT = 14_500_000; // ₦145,000 — the fictional incident figure

describe("PaymentLinkArchiveSweeperService (C7)", () => {
  const schools = new Set<string>();
  let n = 0;
  let linkSeq = 0;

  afterAll(async () => {
    for (const id of schools) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  // The sweeper is globally scoped: one run archives every backoff-eligible
  // ARCHIVE_PENDING link in the database, not just the current test's. A link
  // an earlier test left behind would be swept — and POSTed for — by a later
  // test's run (that is how C7-04 read two provider archive calls for one).
  // Each test therefore removes its own links when it finishes; audit rows
  // are per-link and stay, so no assertion loses its evidence.
  afterEach(async () => {
    for (const id of schools) {
      await withTenant(id, (db) => db.paymentLink.deleteMany({ where: { schoolId: id } })).catch(() => undefined);
    }
  });

  async function setupSchool() {
    n += 1;
    const tag = `${runId}${n}`;
    const school = await basePrisma.school.create({
      data: {
        name: `PL School ${tag}`,
        slug: `pl-${tag}`,
        status: "ACTIVE",
        paystackPaymentsEnabled: true,
        paystackSubaccountCode: `SUB_${tag}`,
        paystackSplitCode: `SPL_${tag}`,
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
      return { ownerId, bursarId, studentId: student.id, termId: term.id, yearId: year.id };
    });
    return {
      schoolId,
      ownerId: fx.ownerId,
      bursarId: fx.bursarId,
      ownerToken: (await createSession(schoolId, fx.ownerId, reqCtx)).rawToken,
      studentId: fx.studentId,
      termId: fx.termId,
      yearId: fx.yearId,
      splitCode: `SPL_${tag}`,
    };
  }

  function staffCtx(fx: { schoolId: string; ownerId: string }) {
    return { sessionId: "sess", userId: fx.ownerId, schoolId: fx.schoolId };
  }

  async function makeInvoice(fx: { schoolId: string; studentId: string; termId: string; yearId: string }, totalDue: number, status: InvoiceStatus = "ISSUED") {
    return withTenant(fx.schoolId, async (db) => {
      // Two invoices for one student+term collide on
      // invoices_school_id_student_id_term_id_sequence_key (sequence defaults
      // to 0): a test needing a second invoice in the same school gets a
      // fresh term for it — same pattern as the bank-transfer lifecycle spec.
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
      return db.invoice.create({
        data: {
          schoolId: fx.schoolId, studentId: fx.studentId, termId, academicYearId: yearId,
          status, items: [], totalAmount: totalDue, totalDiscount: 0, totalDue, totalPaid: 0, issuedAt: new Date(),
        },
        select: { id: true },
      });
    });
  }

  async function makeLink(
    fx: { schoolId: string; studentId: string; ownerId: string },
    invoiceId: string,
    extra: { status?: PaymentLinkStatus; requestCode?: string; retryCount?: number; lastAttemptAt?: Date | null; expiresAt?: Date | null; invalidatedAt?: Date | null; failureCode?: string | null; paidAt?: Date | null; archivedAt?: Date | null } = {},
  ) {
    return withTenant(fx.schoolId, (db) =>
      db.paymentLink.create({
        data: {
          schoolId: fx.schoolId,
          invoiceId,
          status: extra.status ?? "ARCHIVE_PENDING",
          amount: AMOUNT,
          // Globally unique per call: the old default `PRQ_TEST${runId}${n}`
          // only changed when setupSchool ran, so two links in one test
          // (C7-08's two schools) collided on
          // payment_links_request_code_key.
          requestCode: extra.requestCode ?? `PRQ_${runId}_L${++linkSeq}`,
          hostedUrl: null,
          createdBy: fx.ownerId,
          retryCount: extra.retryCount ?? 0,
          lastAttemptAt: extra.lastAttemptAt ?? new Date(Date.now() - 20 * 60_000),
          expiresAt: extra.expiresAt ?? new Date(Date.now() + 7 * 86_400_000),
          invalidatedAt: extra.invalidatedAt ?? new Date(Date.now() - 60_000),
          failureCode: extra.failureCode ?? "PAYSTACK_PAYMENT_REQUEST_ARCHIVE_FAILED",
          paidAt: extra.paidAt ?? null,
          archivedAt: extra.archivedAt ?? null,
        },
        select: { id: true, status: true, retryCount: true, requestCode: true },
      }),
    );
  }

  async function linkRow(fx: { schoolId: string }, linkId: string) {
    return withTenant(fx.schoolId, (db) =>
      db.paymentLink.findUniqueOrThrow({ where: { id: linkId } }),
    );
  }

  async function auditCount(fx: { schoolId: string }, entityId: string, action: string) {
    return withTenant(fx.schoolId, (db) =>
      db.auditLog.count({ where: { schoolId: fx.schoolId, entityId, action } }),
    );
  }

  /**
   * Paystack stub whose GET says "not archived" and whose POST succeeds.
   * create() verifies the created request by re-GETting it and comparing
   * request_code, amount, currency, split_code, customer and the routing
   * metadata — so GET echoes whatever createPaymentRequest stored.
   */
  function recoveredPaystack(requestCode: string, link: { invoiceId: string; schoolId: string }, splitCode: string) {
    let created: { request_code: string; metadata: Record<string, unknown> } | null = null;
    return {
      getPaymentRequest: vi.fn().mockImplementation(async () => {
        if (created) {
          return {
            id: 2, request_code: created.request_code, amount: AMOUNT, currency: "NGN", archived: false,
            split_code: splitCode, customer: { customer_code: "CUS_x", email: "parent@schoolkit.ng" },
            metadata: created.metadata,
          };
        }
        return {
          id: 1, request_code: requestCode, amount: AMOUNT, currency: "NGN", archived: false,
          split_code: splitCode, customer: { customer_code: "CUS_x", email: "parent@schoolkit.ng" },
          metadata: { schoolKitPaymentLinkId: "x", schoolId: link.schoolId, invoiceId: link.invoiceId },
        };
      }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
      createCustomer: vi.fn().mockResolvedValue({ customer_code: "CUS_x" }),
      createPaymentRequest: vi.fn().mockImplementation(async (params: { metadata: Record<string, unknown> }) => {
        created = { request_code: `PRQ_NEW${runId}_L${++linkSeq}`, metadata: params.metadata };
        return {
          id: 2, request_code: created.request_code, amount: AMOUNT, currency: "NGN", archived: false,
          split_code: splitCode, customer: { customer_code: "CUS_x", email: "parent@schoolkit.ng" }, metadata: params.metadata,
        };
      }),
    };
  }

  function downPaystack() {
    return {
      getPaymentRequest: vi.fn().mockRejectedValue(new Error("Paystack down")),
      archivePaymentRequest: vi.fn().mockRejectedValue(new Error("Paystack down")),
      createCustomer: vi.fn().mockRejectedValue(new Error("Paystack down")),
      createPaymentRequest: vi.fn().mockRejectedValue(new Error("Paystack down")),
    };
  }

  it("P2-C7-01: stuck link archived by the sweeper once Paystack recovers; replacement creatable", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const paystack = recoveredPaystack(link.requestCode!, { invoiceId, schoolId: fx.schoolId }, fx.splitCode);
    const sweeper = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    const attempted = await sweeper.sweepStuckLinks();
    expect(attempted).toBeGreaterThanOrEqual(1);
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVED");
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
    const links = new PaymentLinksService(paystack as never);
    expect(await links.get(staffCtx(fx), invoiceId)).toMatchObject({ state: "NOT_CREATED" });
    const created = await links.create(staffCtx(fx), invoiceId, reqCtx);
    expect(created.state).toBe("LIVE");
  });

  it("P2-C7-02: backoff is honoured — ineligible links are skipped, retryCount grows only on attempts", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    // lastAttemptAt 10 min ago: the 5-min backoff for retryCount 0 has
    // already elapsed at T0, so the first sweep attempts it.
    const link = await makeLink(fx, invoiceId, { retryCount: 0, lastAttemptAt: new Date(Date.now() - 10 * 60_000) });
    const paystack = downPaystack();
    const sweeper = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    const t0 = new Date();
    // Attempt 1 at T0: fails → retryCount 1, next retry at T0+10m.
    expect(await sweeper.sweepStuckLinks(t0)).toBe(1);
    expect((await linkRow(fx, link.id)).retryCount).toBe(1);
    // T0+4m: backoff (10m) not elapsed → skipped, no attempt, no audit growth.
    expect(await sweeper.sweepStuckLinks(new Date(t0.getTime() + 4 * 60_000))).toBe(0);
    expect((await linkRow(fx, link.id)).retryCount).toBe(1);
    expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(0);
    // T0+11m: eligible → fails → retryCount 2, next retry at T0+11m+20m.
    expect(await sweeper.sweepStuckLinks(new Date(t0.getTime() + 11 * 60_000))).toBe(1);
    expect((await linkRow(fx, link.id)).retryCount).toBe(2);
    // T0+15m: backoff (20m) not elapsed → skipped again.
    expect(await sweeper.sweepStuckLinks(new Date(t0.getTime() + 15 * 60_000))).toBe(0);
    expect((await linkRow(fx, link.id)).retryCount).toBe(2);
  });

  it("P2-C7-03: lost response — GET shows archived, no second POST", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const paystack = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: true }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const sweeper = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    await sweeper.sweepStuckLinks();
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVED");
    expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(0);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
  });

  it("P2-C7-04: restart between claim and POST — next run retries; exactly one successful archive, one audit row", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const paystack = {
      getPaymentRequest: vi.fn().mockRejectedValueOnce(new Error("connection reset")).mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const sweeper = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    // Run 1: the GET dies (the "restart") — failure accounting runs, no POST.
    await sweeper.sweepStuckLinks();
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVE_PENDING");
    expect((await linkRow(fx, link.id)).retryCount).toBe(2);
    expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(0);
    // Run 2 (after the 20-min backoff for retryCount 2): GET + POST succeed.
    await sweeper.sweepStuckLinks(new Date(Date.now() + 25 * 60_000));
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVED");
    // The sweeper is globally scoped — one run may legitimately archive
    // another school's eligible link alongside this one (that is how this
    // test used to read two provider archive calls: C7-02's leftover link
    // was still eligible). So "exactly one successful archive" is asserted
    // against THIS link's provider request code, not the stub's total call
    // count; fixtures are also isolated by the afterEach cleanup above.
    const callsForThisLink = paystack.archivePaymentRequest.mock.calls.filter(([code]) => code === link.requestCode);
    expect(callsForThisLink).toHaveLength(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
  });

  it("P2-C7-05: stuck link blocks create(); 24 h bypass creates the replacement, old link keeps retrying", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, {
      retryCount: 4,
      lastAttemptAt: new Date(Date.now() - 60_000),
      invalidatedAt: new Date(Date.now() - 25 * 3_600_000),
    });
    const down = downPaystack();
    const links = new PaymentLinksService(down as never);
    const blocked = await links.get(staffCtx(fx), invoiceId);
    expect(blocked).toMatchObject({ state: "CREATING", lifecycle: "INVALIDATION_PENDING", retryCount: 4 });
    await expect(links.create(staffCtx(fx), invoiceId, reqCtx)).resolves.toMatchObject({
      state: "CREATING", lifecycle: "INVALIDATION_PENDING",
    });
    // Bypass with Paystack recovered for the new link, old request still live.
    const recovered = recoveredPaystack(link.requestCode!, { invoiceId, schoolId: fx.schoolId }, fx.splitCode);
    recovered.getPaymentRequest.mockResolvedValueOnce({ archived: false } as never);
    const links2 = new PaymentLinksService(recovered as never);
    const created = await links2.createReplacementBypass(staffCtx(fx), invoiceId, { reason: "Family needs to pay today", confirm: true }, reqCtx);
    expect(created.state).toBe("LIVE");
    expect(await auditCount(fx, link.id, "payment-link.archive-bypass")).toBe(1);
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVE_PENDING");
    // The sweeper still retries the old link (Paystack down again → retryCount grows).
    const sweeper = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(down as never));
    await sweeper.sweepStuckLinks(new Date(Date.now() + 3 * 3_600_000));
    expect((await linkRow(fx, link.id)).retryCount).toBeGreaterThan(4);
  });

  it("P2-C7-06: obsolete link cannot initiate via SchoolKit — get() shows no URL, create() refuses a dead invoice", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT, "CANCELLED");
    await makeLink(fx, invoiceId, { retryCount: 2 });
    const links = new PaymentLinksService(downPaystack() as never);
    const state = await links.get(staffCtx(fx), invoiceId);
    expect(state).toMatchObject({ state: "CREATING", lifecycle: "INVALIDATION_PENDING" });
    expect(JSON.stringify(state)).not.toContain("paystack.com/pay");
    await expect(links.create(staffCtx(fx), invoiceId, reqCtx)).rejects.toMatchObject({ code: "PAYMENT_LINK_INVOICE_NOT_PAYABLE" });
  });

  it("P2-C7-07: manual retry — recovered archives in one call; still-down surfaces an error and increments once", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    // Recovered path.
    const link1 = await makeLink(fx, invoiceId, { requestCode: `PRQ_REC${runId}${n}` });
    const recovered = recoveredPaystack(`PRQ_REC${runId}${n}`, { invoiceId, schoolId: fx.schoolId }, fx.splitCode);
    const links1 = new PaymentLinksService(recovered as never);
    const done = await links1.archive(staffCtx(fx), invoiceId, reqCtx);
    expect(done).toMatchObject({ state: "NOT_CREATED" });
    expect((await linkRow(fx, link1.id)).status).toBe("ARCHIVED");
    // Still-down path: a second invoice + link.
    const { id: invoiceId2 } = await makeInvoice(fx, AMOUNT);
    const link2 = await makeLink(fx, invoiceId2, { requestCode: `PRQ_DOWN${runId}${n}`, retryCount: 1 });
    const links2 = new PaymentLinksService(downPaystack() as never);
    await expect(links2.archive(staffCtx(fx), invoiceId2, reqCtx)).rejects.toThrow();
    const after = await linkRow(fx, link2.id);
    expect(after.status).toBe("ARCHIVE_PENDING");
    expect(after.retryCount).toBe(2);
  });

  it("P2-C7-08: one school's failure does not abort the other schools; the cron is registered under ScheduleModule", async () => {
    const fxA = await setupSchool();
    const fxB = await setupSchool();
    const { id: invA } = await makeInvoice(fxA, AMOUNT);
    const { id: invB } = await makeInvoice(fxB, AMOUNT);
    const linkA = await makeLink(fxA, invA, { retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const _linkB = await makeLink(fxB, invB, { retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const calls: string[] = [];
    const flaky = {
      archivePending: vi.fn().mockImplementation(async (schoolId: string) => {
        calls.push(schoolId);
        if (schoolId === fxA.schoolId) throw new Error("school A database gone");
      }),
    };
    const sweeper = new PaymentLinkArchiveSweeperService(flaky as never);
    const attempted = await sweeper.sweepStuckLinks();
    expect(calls).toContain(fxA.schoolId);
    expect(calls).toContain(fxB.schoolId);
    expect(attempted).toBe(1);
    expect((await linkRow(fxA, linkA.id)).status).toBe("ARCHIVE_PENDING");
    // The cron itself is registered when ScheduleModule is imported (and not
    // when SCHEDULED_JOBS=off — see scheduled-jobs.spec.ts). The job carries
    // the explicit name "sweepStuckLinks": an unnamed @Cron registers under
    // a random UUID in @nestjs/schedule 6.x, so only a named job is
    // addressable in the registry at all.
    const moduleRef = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot()],
      providers: [PaymentLinkArchiveSweeperService, { provide: PaymentLinkInvalidationService, useValue: {} }],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    const names = [...app.get(SchedulerRegistry).getCronJobs().keys()];
    expect(names).toContain("sweepStuckLinks");
    await app.close();
  });

  it("P2-C7-09: expired ARCHIVE_PENDING no longer blocks create(); the sweeper still retries it", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, {
      retryCount: 3,
      lastAttemptAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() - 60_000),
    });
    const paystack = recoveredPaystack(link.requestCode!, { invoiceId, schoolId: fx.schoolId }, fx.splitCode);
    const links = new PaymentLinksService(paystack as never);
    const created = await links.create(staffCtx(fx), invoiceId, reqCtx);
    expect(created.state).toBe("LIVE");
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVE_PENDING");
    // …and the sweeper still retries the old link past expiry.
    const sweeper = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    await sweeper.sweepStuckLinks(new Date(Date.now() + 3 * 3_600_000));
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVED");
  });

  it("P2-C7-10: two concurrent sweepers → exactly one provider POST and one successful archival audit row", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const paystack = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    // Two sweeper instances racing the same eligible link, as two replicas
    // — or a restart overlapping a run — would. archivePending claims a link
    // with a conditional update on { id, schoolId, status, lastAttemptAt }:
    // exactly one claimant wins and the loser skips without POSTing or
    // auditing, so the provider sees one archive, the ledger one successful
    // archival, and the link ends ARCHIVED — never a duplicate financial
    // effect or a duplicate successful archival audit event.
    const sweeperA = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    const sweeperB = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    await Promise.all([sweeperA.sweepStuckLinks(), sweeperB.sweepStuckLinks()]);
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVED");
    const callsForThisLink = paystack.archivePaymentRequest.mock.calls.filter(([code]) => code === link.requestCode);
    expect(callsForThisLink).toHaveLength(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
  });

  it("P2-C7-11: PAID unarchived request is retried durably; failure then recovery preserves PAID", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT, "PAID");
    const paidAt = new Date(Date.now() - 3_600_000);
    const link = await makeLink(fx, invoiceId, {
      status: "PAID", paidAt, retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000),
    });
    // Provider down: attempt recorded, PAID untouched, no audit.
    const down = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(downPaystack() as never));
    await down.sweepStuckLinks();
    let row = await linkRow(fx, link.id);
    expect(row.status).toBe("PAID");
    expect(row.archivedAt).toBeNull();
    expect(row.retryCount).toBe(2);
    expect(row.paidAt?.getTime()).toBe(paidAt.getTime());
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(0);
    // Before backoff (retryCount 2 → 20 min): not attempted again.
    const early = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(downPaystack() as never));
    await early.sweepStuckLinks(new Date(Date.now() + 5 * 60_000));
    expect((await linkRow(fx, link.id)).retryCount).toBe(2);
    // Provider recovers (restart-safe: a fresh sweeper instance): archived,
    // PAID financial status and paidAt preserved, exactly one audit + POST.
    const paystack = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const recovered = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    await recovered.sweepStuckLinks(new Date(Date.now() + 21 * 60_000));
    row = await linkRow(fx, link.id);
    expect(row.status).toBe("PAID");
    expect(row.archivedAt).not.toBeNull();
    expect(row.paidAt?.getTime()).toBe(paidAt.getTime());
    expect(row.failureCode).toBeNull();
    expect(paystack.archivePaymentRequest.mock.calls.filter(([c]) => c === link.requestCode)).toHaveLength(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
    // Already-archived PAID and request-code-less PAID are never selected.
    const done = await makeLink(fx, invoiceId, { status: "PAID", paidAt, archivedAt: new Date(), retryCount: 0, lastAttemptAt: new Date(Date.now() - 60 * 60_000) });
    await recovered.sweepStuckLinks(new Date(Date.now() + 60 * 60_000));
    expect(paystack.archivePaymentRequest.mock.calls.filter(([c]) => c === done.requestCode)).toHaveLength(0);
  });

  it("P2-C7-12: retry-due selection precedes the batch limit — not-due blockers cannot starve due links", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const now = new Date();
    // 10 blockers in backoff (retryCount 7 → 6 h; attempted 2 h ago).
    const blockers: Awaited<ReturnType<typeof makeLink>>[] = [];
    for (let i = 0; i < 10; i += 1) {
      blockers.push(await makeLink(fx, invoiceId, {
        status: i % 2 ? "PAID" : "ARCHIVE_PENDING",
        paidAt: i % 2 ? new Date(now.getTime() - 7_200_000) : null,
        retryCount: 7, lastAttemptAt: new Date(now.getTime() - 2 * 3_600_000),
      }));
    }
    const duePaid = await makeLink(fx, invoiceId, {
      status: "PAID", paidAt: new Date(now.getTime() - 3_600_000),
      retryCount: 0, lastAttemptAt: new Date(now.getTime() - 10 * 60_000),
    });
    const duePending = await makeLink(fx, invoiceId, {
      retryCount: 0, lastAttemptAt: new Date(now.getTime() - 10 * 60_000),
    });
    const paystack = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const sweeper = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    await sweeper.sweepStuckLinks(now);
    // Both due links attempted in one run despite 10 older not-due rows.
    expect((await linkRow(fx, duePaid.id)).archivedAt).not.toBeNull();
    expect((await linkRow(fx, duePaid.id)).status).toBe("PAID");
    expect((await linkRow(fx, duePending.id)).status).toBe("ARCHIVED");
    for (const blocker of blockers) {
      const row = await linkRow(fx, blocker.id);
      expect(row.retryCount).toBe(7);
      expect(row.archivedAt).toBeNull();
      expect(paystack.archivePaymentRequest.mock.calls.filter(([c]) => c === blocker.requestCode)).toHaveLength(0);
    }
  });

  it("P2-C7-13: more than one batch drains across runs; concurrent PAID sweepers archive exactly once", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const links: Awaited<ReturnType<typeof makeLink>>[] = [];
    for (let i = 0; i < 25; i += 1) {
      links.push(await makeLink(fx, invoiceId, {
        status: i % 2 ? "PAID" : "ARCHIVE_PENDING",
        paidAt: i % 2 ? new Date() : null,
        retryCount: 0, lastAttemptAt: new Date(Date.now() - (60 - i) * 60_000),
      }));
    }
    const paystack = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const sweeper = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    await sweeper.sweepStuckLinks();
    await sweeper.sweepStuckLinks();
    await sweeper.sweepStuckLinks();
    for (const link of links) {
      const row = await linkRow(fx, link.id);
      expect(row.archivedAt).not.toBeNull();
      expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
    }
    expect(paystack.archivePaymentRequest.mock.calls).toHaveLength(25);
    // Concurrent sweepers on one PAID link: one POST, one audit, PAID kept.
    const paid = await makeLink(fx, invoiceId, {
      status: "PAID", paidAt: new Date(), retryCount: 0,
      lastAttemptAt: new Date(Date.now() - 20 * 60_000),
    });
    const a = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    const b = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    await Promise.all([a.sweepStuckLinks(), b.sweepStuckLinks()]);
    expect((await linkRow(fx, paid.id)).status).toBe("PAID");
    expect(paystack.archivePaymentRequest.mock.calls.filter(([c]) => c === paid.requestCode)).toHaveLength(1);
    expect(await auditCount(fx, paid.id, "payment-link.archive")).toBe(1);
  });

  it("P2-C7-14: global budget is allocated fairly — every school with due work progresses", async () => {
    // 11 schools × 10 due links = 110 due, global cap 100. Sequential
    // allocation would starve the tail school entirely; round-robin gives
    // every school 9–10. archivePending is stubbed to capture allocation
    // (provider behaviour is covered by C7-11…13).
    const captured = new Map<string, number>();
    const stub = {
      archivePending: vi.fn().mockImplementation(async (schoolId: string, _i: unknown, _e: unknown, ids: string[]) => {
        captured.set(schoolId, (captured.get(schoolId) ?? 0) + ids.length);
      }),
    };
    const seeded: string[] = [];
    for (let sIdx = 0; sIdx < 11; sIdx += 1) {
      const fx = await setupSchool();
      seeded.push(fx.schoolId);
      const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
      for (let i = 0; i < 10; i += 1) {
        await makeLink(fx, invoiceId, { retryCount: 0, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
      }
    }
    const sweeper = new PaymentLinkArchiveSweeperService(stub as never);
    const attempted = await sweeper.sweepStuckLinks();
    expect(attempted).toBe(100);
    for (const schoolId of seeded) {
      expect(captured.get(schoolId) ?? 0).toBeGreaterThanOrEqual(9);
      expect(captured.get(schoolId) ?? 0).toBeLessThanOrEqual(10);
    }
  });

  // Phase 10 — atomic archival ownership. The pre-fix claim was only a
  // lastAttemptAt stamp: a second caller that read the row AFTER the first
  // caller stamped it matched its own claim predicate and acquired the same
  // attempt. These tests hold caller A inside its provider call while
  // caller B (scheduled-path call, manual retry) tries to start.
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it("P2-C7-15: caller B cannot acquire an active attempt (scheduled path + manual retry)", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const getGate = deferred<{ archived: boolean }>();
    const paystackA = {
      getPaymentRequest: vi.fn().mockImplementation(() => getGate.promise),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const a = new PaymentLinkInvalidationService(paystackA as never);
    const runA = a.archivePending(fx.schoolId, invoiceId);
    await vi.waitFor(() => expect(paystackA.getPaymentRequest).toHaveBeenCalledTimes(1));

    // Scheduled path: exactly the call the sweeper makes with collected ids.
    const paystackB = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const b = new PaymentLinkInvalidationService(paystackB as never);
    await b.archivePending(fx.schoolId, undefined, undefined, [link.id]);
    expect(paystackB.getPaymentRequest).toHaveBeenCalledTimes(0);
    expect(paystackB.archivePaymentRequest).toHaveBeenCalledTimes(0);

    // Manual retry must respect the same active ownership.
    const manual = new PaymentLinksService(paystackB as never);
    await expect(manual.archive(staffCtx(fx), invoiceId, reqCtx)).rejects.toMatchObject({
      code: "PAYMENT_LINK_ARCHIVE_IN_PROGRESS",
    });
    expect(paystackB.archivePaymentRequest).toHaveBeenCalledTimes(0);

    getGate.resolve({ archived: false });
    await runA;
    expect((await linkRow(fx, link.id)).status).toBe("ARCHIVED");
    expect(paystackA.archivePaymentRequest.mock.calls.filter(([c]) => c === link.requestCode)).toHaveLength(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
  });

  it("P2-C7-16: expired claim is recovered; stale failure cannot overwrite completion (PAID preserved)", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT, "PAID");
    const paidAt = new Date(Date.now() - 3_600_000);
    const link = await makeLink(fx, invoiceId, {
      status: "PAID", paidAt, retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000),
    });
    const postGate = deferred<void>();
    const paystackA = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockImplementation(() => postGate.promise),
    };
    const a = new PaymentLinkInvalidationService(paystackA as never);
    const runA = a.archivePending(fx.schoolId, invoiceId);
    await vi.waitFor(() => expect(paystackA.archivePaymentRequest).toHaveBeenCalledTimes(1));

    // Worker A is presumed dead: its claim lease expires (backdated stamp).
    await withTenant(fx.schoolId, (db) =>
      db.paymentLink.update({ where: { id: link.id }, data: { lastAttemptAt: new Date(Date.now() - 10 * 60_000) } }),
    );
    // Worker B recovers the expired claim; provider already archived.
    const paystackB = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: true }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const b = new PaymentLinkInvalidationService(paystackB as never);
    await b.archivePending(fx.schoolId, invoiceId);
    const completed = await linkRow(fx, link.id);
    expect(completed.status).toBe("PAID");
    expect(completed.archivedAt).not.toBeNull();
    expect(completed.paidAt?.getTime()).toBe(paidAt.getTime());
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);

    // Duplicate completion attempt: no provider call, no second audit.
    await b.archivePending(fx.schoolId, invoiceId);
    expect(paystackB.getPaymentRequest).toHaveBeenCalledTimes(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);

    // Stale worker A finally fails: it must not increment retryCount, stamp
    // a failure, or move archivedAt after B completed archival.
    postGate.reject(new Error("provider connection lost"));
    await runA;
    const after = await linkRow(fx, link.id);
    expect(after.status).toBe("PAID");
    expect(after.archivedAt?.getTime()).toBe(completed.archivedAt?.getTime());
    expect(after.retryCount).toBe(completed.retryCount);
    expect(after.failureCode).toBeNull();
    expect(after.paidAt?.getTime()).toBe(paidAt.getTime());
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
  });

  it("P2-C7-17: stale success after recovery does not duplicate transition or audit", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 0, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const postGate = deferred<void>();
    const paystackA = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockImplementation(() => postGate.promise),
    };
    const a = new PaymentLinkInvalidationService(paystackA as never);
    const runA = a.archivePending(fx.schoolId, invoiceId);
    await vi.waitFor(() => expect(paystackA.archivePaymentRequest).toHaveBeenCalledTimes(1));
    await withTenant(fx.schoolId, (db) =>
      db.paymentLink.update({ where: { id: link.id }, data: { lastAttemptAt: new Date(Date.now() - 10 * 60_000) } }),
    );
    const paystackB = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    await new PaymentLinkInvalidationService(paystackB as never).archivePending(fx.schoolId, invoiceId);
    const completed = await linkRow(fx, link.id);
    expect(completed.status).toBe("ARCHIVED");
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
    // A finally succeeds provider-side; locally it is stale and must no-op.
    postGate.resolve(undefined);
    await runA;
    const after = await linkRow(fx, link.id);
    expect(after.archivedAt?.getTime()).toBe(completed.archivedAt?.getTime());
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
  });

  it("P2-C7-18: provider success with lost response recovers via GET, no second POST", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 0, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    let providerArchived = false;
    const paystack = {
      getPaymentRequest: vi.fn().mockImplementation(async () => ({ archived: providerArchived })),
      archivePaymentRequest: vi.fn().mockImplementation(async () => {
        providerArchived = true;
        throw new Error("response lost");
      }),
    };
    const svc = new PaymentLinkInvalidationService(paystack as never);
    await svc.archivePending(fx.schoolId, invoiceId);
    let row = await linkRow(fx, link.id);
    expect(row.status).toBe("ARCHIVE_PENDING");
    expect(row.retryCount).toBe(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(0);
    await svc.archivePending(fx.schoolId, invoiceId);
    row = await linkRow(fx, link.id);
    expect(row.status).toBe("ARCHIVED");
    expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
  });

  // Phase 10 — cross-run fairness. archivePending is stubbed to capture
  // allocation; links stay due (continuously eligible) across runs.
  async function seedDueSchool(linkCount: number): Promise<string> {
    n += 1;
    const tag = `${runId}f${n}`;
    const school = await basePrisma.school.create({
      data: { name: `Fair ${tag}`, slug: `fair-${tag}`, status: "ACTIVE" },
      select: { id: true },
    });
    schools.add(school.id);
    await withTenant(school.id, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId: school.id, label: `2026/2027-${tag}`, startDate: new Date("2026-09-01"), endDate: new Date("2027-07-31") },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId: school.id, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15") },
        select: { id: true },
      });
      const student = await db.student.create({
        data: { schoolId: school.id, admissionNumber: `ADM-${tag}`, firstName: "Ada", lastName: "Obi", dateOfBirth: new Date("2015-01-01"), gender: "FEMALE" },
        select: { id: true },
      });
      const invoice = await db.invoice.create({
        data: {
          schoolId: school.id, studentId: student.id, termId: term.id, academicYearId: year.id,
          status: "ISSUED", items: [], totalAmount: AMOUNT, totalDiscount: 0, totalDue: AMOUNT, totalPaid: 0,
          issuedAt: new Date(),
        },
        select: { id: true },
      });
      for (let i = 0; i < linkCount; i += 1) {
        await db.paymentLink.create({
          data: {
            schoolId: school.id, invoiceId: invoice.id, status: "ARCHIVE_PENDING", amount: AMOUNT,
            requestCode: `PRQ_${runId}_F${++linkSeq}`, hostedUrl: null, createdBy: "phase10-fixture",
            retryCount: 0, lastAttemptAt: new Date(Date.now() - 20 * 60_000),
            expiresAt: new Date(Date.now() + 7 * 86_400_000),
            invalidatedAt: new Date(Date.now() - 60_000),
            failureCode: "PAYSTACK_PAYMENT_REQUEST_ARCHIVE_FAILED",
          },
        });
      }
    });
    return school.id;
  }

  it("P2-C7-19: 101 continuously due schools — every school served within ceil(S/100) slots", async () => {
    const seeded: string[] = [];
    for (let i = 0; i < 101; i += 1) seeded.push(await seedDueSchool(1));
    // Bound is in total schools S (rotation window over the full school
    // list), so derive the run count from the actual DB, not just seeds.
    const totalSchools = await basePrisma.school.count();
    const runs = Math.ceil(totalSchools / 100);
    const slotMs = 15 * 60_000;
    const t0 = new Date(Math.floor(Date.now() / slotMs) * slotMs);
    const served = new Set<string>();
    for (let run = 0; run < runs; run += 1) {
      const captured = new Map<string, number>();
      const stub = {
        archivePending: vi.fn().mockImplementation(async (schoolId: string, _i: unknown, _e: unknown, ids: string[]) => {
          captured.set(schoolId, (captured.get(schoolId) ?? 0) + ids.length);
        }),
      };
      // Fresh instance per run: restart must not reset fairness. Each run
      // is the next 15-minute cron slot.
      const attempted = await new PaymentLinkArchiveSweeperService(stub as never)
        .sweepStuckLinks(new Date(t0.getTime() + run * slotMs));
      expect(attempted).toBe(100);
      for (const id of seeded) if ((captured.get(id) ?? 0) > 0) served.add(id);
    }
    expect(served.size).toBe(101);
  });

  it("P2-C7-20: overlapping sweeps share a window without starving tail; large backlog cannot monopolize", async () => {
    const big = await seedDueSchool(10);
    const seeded: string[] = [big];
    for (let i = 0; i < 100; i += 1) seeded.push(await seedDueSchool(1));
    const totalSchools = await basePrisma.school.count();
    const runs = Math.ceil(totalSchools / 100);
    const slotMs = 15 * 60_000;
    const t0 = new Date(Math.floor(Date.now() / slotMs) * slotMs);
    const served = new Set<string>();
    let bigTotal = 0;
    const capture = () => {
      const captured = new Map<string, number>();
      const stub = {
        archivePending: vi.fn().mockImplementation(async (schoolId: string, _i: unknown, _e: unknown, ids: string[]) => {
          captured.set(schoolId, (captured.get(schoolId) ?? 0) + ids.length);
        }),
      };
      return { captured, stub };
    };
    // Overlapping execution in the same slot: identical window/allocation,
    // per-school cap intact, no systematic tail starvation across slots.
    const first = capture();
    const second = capture();
    const [attemptedA, attemptedB] = await Promise.all([
      new PaymentLinkArchiveSweeperService(first.stub as never).sweepStuckLinks(t0),
      new PaymentLinkArchiveSweeperService(second.stub as never).sweepStuckLinks(t0),
    ]);
    expect(attemptedA).toBe(100);
    expect(attemptedB).toBe(100);
    for (const id of seeded) {
      expect(second.captured.get(id) ?? 0).toBe(first.captured.get(id) ?? 0);
      if ((first.captured.get(id) ?? 0) > 0) served.add(id);
    }
    bigTotal += first.captured.get(big) ?? 0;
    expect(first.captured.get(big) ?? 0).toBeLessThanOrEqual(10);
    for (let run = 1; run < runs; run += 1) {
      const { captured, stub } = capture();
      const attempted = await new PaymentLinkArchiveSweeperService(stub as never)
        .sweepStuckLinks(new Date(t0.getTime() + run * slotMs));
      expect(attempted).toBe(100);
      expect(captured.get(big) ?? 0).toBeLessThanOrEqual(10);
      bigTotal += captured.get(big) ?? 0;
      for (const id of seeded) if ((captured.get(id) ?? 0) > 0) served.add(id);
    }
    expect(served.size).toBe(101);
    expect(bigTotal).toBeLessThanOrEqual(10 * runs);
  });

  it("P2-C7-21: overlapping sweepers with provider down attempt once — backoff not bypassed", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const paystack = downPaystack();
    const a = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    const b = new PaymentLinkArchiveSweeperService(new PaymentLinkInvalidationService(paystack as never));
    await Promise.all([a.sweepStuckLinks(), b.sweepStuckLinks()]);
    expect(paystack.getPaymentRequest.mock.calls.filter(([c]) => c === link.requestCode)).toHaveLength(1);
    expect((await linkRow(fx, link.id)).retryCount).toBe(2);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(0);
  });

  // Phase 11 — webhook lease preservation + manual lost-response recovery.
  // The PAID webhook transition used to clear failureCode unconditionally,
  // erasing an active ARCHIVE_CLAIM lease while its holder's provider call
  // was in flight; manual archive() POSTed blind, so a lost-response retry
  // re-POSTed against an already-archived request.
  it("P2-C7-22: valid webhook during manual archival preserves the lease; holder completes exactly once", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { status: "LIVE", failureCode: null });
    const requestId = 991_001;
    await withTenant(fx.schoolId, async (db) => {
      await db.paymentLink.update({
        where: { id: link.id },
        data: {
          requestId: BigInt(requestId),
          paystackCustomerCode: "CUS_phase11",
          hostedUrl: `https://paystack.com/pay/${link.requestCode}`,
          failureCode: null,
        },
      });
      await db.$executeRaw`UPDATE payment_links SET invalidated_at = NULL WHERE id = ${link.id}`;
    });
    const reference = `P11-${runId}`;
    const metadata = { schoolKitPaymentLinkId: link.id, schoolId: fx.schoolId, invoiceId };
    const postGate = deferred<void>();
    let paidAt = new Date(Date.now() - 5 * 60_000);
    const paystack = {
      getPaymentRequest: vi.fn(async () => ({
        id: requestId,
        request_code: link.requestCode,
        amount: AMOUNT,
        currency: "NGN",
        status: "success",
        archived: false,
        split_code: fx.splitCode,
        metadata,
        customer: { customer_code: "CUS_phase11", email: "parent@schoolkit.ng" },
        transactions: [{ reference, status: "success", amount: AMOUNT, currency: "NGN" }],
      })),
      verifyTransaction: vi.fn(async () => ({
        status: "success",
        reference,
        amount: AMOUNT,
        currency: "NGN",
        paid_at: paidAt.toISOString(),
        split: { split_code: fx.splitCode },
      })),
      archivePaymentRequest: vi.fn().mockImplementation(() => postGate.promise),
    };
    const invalidation = new PaymentLinkInvalidationService(paystack as never);
    const manual = new PaymentLinksService(paystack as never);
    // Begin manual archival; hold the provider operation in flight after
    // lease acquisition.
    const manualRun = manual.archive(staffCtx(fx), invoiceId, reqCtx);
    await vi.waitFor(() => expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(1));
    const claimed = await linkRow(fx, link.id);
    expect(claimed.status).toBe("ARCHIVE_PENDING");
    expect(claimed.failureCode).toMatch(/^ARCHIVE_CLAIM:/);
    expect(claimed.invalidatedAt).not.toBeNull();
    const leaseToken = claimed.failureCode;
    const leaseStamp = claimed.lastAttemptAt;
    // Valid verified payment received before the invalidation cutoff.
    paidAt = new Date(claimed.invalidatedAt!.getTime() - 5 * 60_000);
    const payments = new PaymentsService(
      { put: vi.fn(async () => "receipts/p11.html") } as never,
      paystack as never,
      new PaymentPlanService(),
      invalidation,
    );
    const webhookRun = payments.handlePaymentRequestWebhook({
      event: "paymentrequest.success",
      data: {
        reference, status: "success", amount: AMOUNT,
        paid_at: paidAt.toISOString(), metadata, transaction: { reference },
      },
    } as never);
    // Mid-flight: link is PAID, original lease token + stamp preserved, and
    // the webhook's own post-commit archivePending could not re-claim.
    await vi.waitFor(async () => {
      expect((await linkRow(fx, link.id)).status).toBe("PAID");
    });
    const midFlight = await linkRow(fx, link.id);
    expect(midFlight.failureCode).toBe(leaseToken);
    expect(midFlight.lastAttemptAt?.getTime()).toBe(leaseStamp?.getTime());
    expect(midFlight.paidAt?.getTime()).toBe(paidAt.getTime());
    expect(midFlight.archivedAt).toBeNull();
    expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(1);
    // A second worker cannot acquire the active attempt.
    const paystackB = {
      getPaymentRequest: vi.fn().mockResolvedValue({ archived: false }),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    await new PaymentLinkInvalidationService(paystackB as never)
      .archivePending(fx.schoolId, undefined, undefined, [link.id]);
    expect(paystackB.getPaymentRequest).toHaveBeenCalledTimes(0);
    expect(paystackB.archivePaymentRequest).toHaveBeenCalledTimes(0);
    // Release the first provider operation: holder completes exactly once.
    postGate.resolve(undefined);
    await manualRun;
    await webhookRun;
    const done = await linkRow(fx, link.id);
    expect(done.status).toBe("PAID");
    expect(done.paidAt?.getTime()).toBe(paidAt.getTime());
    expect(done.archivedAt).not.toBeNull();
    expect(done.failureCode).toBeNull();
    expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
    expect(await auditCount(fx, link.id, "payment-link.paid")).toBe(1);
    const financial = await withTenant(fx.schoolId, async (db) => ({
      invoice: await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } }),
      payments: await db.payment.findMany({ where: { schoolId: fx.schoolId, invoiceId } }),
    }));
    expect(financial.invoice).toMatchObject({ totalPaid: AMOUNT, status: "PAID" });
    expect(financial.payments).toHaveLength(1);
    expect(financial.payments[0]).toMatchObject({
      amount: AMOUNT, allocatedKobo: AMOUNT, status: "SUCCESS", paystackReference: reference,
    });
  });

  it("P2-C7-23: webhook clears an ordinary failure code when no lease is held", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const lastAttemptAt = new Date(Date.now() - 20 * 60_000);
    const link = await makeLink(fx, invoiceId, { retryCount: 1, lastAttemptAt });
    const requestId = 991_002;
    const paidAt = new Date(Date.now() - 5 * 60_000);
    await withTenant(fx.schoolId, async (db) => {
      await db.paymentLink.update({
        where: { id: link.id },
        data: { requestId: BigInt(requestId), paystackCustomerCode: "CUS_phase11b" },
      });
      await db.$executeRaw`UPDATE payment_links SET invalidated_at = ${new Date()} WHERE id = ${link.id}`;
    });
    const reference = `P11B-${runId}`;
    const metadata = { schoolKitPaymentLinkId: link.id, schoolId: fx.schoolId, invoiceId };
    const paystack = {
      getPaymentRequest: vi.fn(async () => ({
        id: requestId, request_code: link.requestCode, amount: AMOUNT, currency: "NGN",
        status: "success", archived: false, split_code: fx.splitCode, metadata,
        customer: { customer_code: "CUS_phase11b", email: "parent@schoolkit.ng" },
        transactions: [{ reference, status: "success", amount: AMOUNT, currency: "NGN" }],
      })),
      verifyTransaction: vi.fn(async () => ({
        status: "success", reference, amount: AMOUNT, currency: "NGN",
        paid_at: paidAt.toISOString(), split: { split_code: fx.splitCode },
      })),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    // No invalidation service: isolates the PAID transition itself.
    const payments = new PaymentsService(
      { put: vi.fn(async () => "receipts/p11b.html") } as never,
      paystack as never,
      new PaymentPlanService(),
    );
    await payments.handlePaymentRequestWebhook({
      event: "paymentrequest.success",
      data: {
        reference, status: "success", amount: AMOUNT,
        paid_at: paidAt.toISOString(), metadata, transaction: { reference },
      },
    } as never);
    const row = await linkRow(fx, link.id);
    expect(row.status).toBe("PAID");
    expect(row.paidAt?.getTime()).toBe(paidAt.getTime());
    expect(row.failureCode).toBeNull();
    expect(row.lastAttemptAt?.getTime()).toBe(lastAttemptAt.getTime());
  });

  it("P2-C7-24: manual retry after lost response verifies via GET and does not re-POST", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 0, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    let providerArchived = false;
    const paystack = {
      getPaymentRequest: vi.fn().mockImplementation(async () => ({ archived: providerArchived })),
      archivePaymentRequest: vi.fn().mockImplementation(async () => {
        providerArchived = true;
        throw new Error("response lost");
      }),
    };
    const manual = new PaymentLinksService(paystack as never);
    await expect(manual.archive(staffCtx(fx), invoiceId, reqCtx)).rejects.toThrow("response lost");
    let row = await linkRow(fx, link.id);
    expect(row.status).toBe("ARCHIVE_PENDING");
    expect(row.retryCount).toBe(1);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(0);
    // Retry: GET shows archived → complete locally, no duplicate POST.
    const state = await manual.archive(staffCtx(fx), invoiceId, reqCtx);
    expect(state).toEqual({ state: "NOT_CREATED" });
    row = await linkRow(fx, link.id);
    expect(row.status).toBe("ARCHIVED");
    expect(row.archivedAt).not.toBeNull();
    expect(row.failureCode).toBeNull();
    expect(row.retryCount).toBe(1);
    expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(1);
    expect(paystack.getPaymentRequest).toHaveBeenCalledTimes(2);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(1);
  });

  it("P2-C7-25: manual archive GET failure fails closed — no POST, one guarded failure increment", async () => {
    const fx = await setupSchool();
    const { id: invoiceId } = await makeInvoice(fx, AMOUNT);
    const link = await makeLink(fx, invoiceId, { retryCount: 0, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
    const paystack = {
      getPaymentRequest: vi.fn().mockRejectedValue(new Error("Paystack down")),
      archivePaymentRequest: vi.fn().mockResolvedValue(undefined),
    };
    const manual = new PaymentLinksService(paystack as never);
    await expect(manual.archive(staffCtx(fx), invoiceId, reqCtx)).rejects.toThrow("Paystack down");
    const row = await linkRow(fx, link.id);
    expect(row.status).toBe("ARCHIVE_PENDING");
    expect(row.retryCount).toBe(1);
    expect(row.failureCode).toBe("PAYSTACK_PAYMENT_REQUEST_ARCHIVE_FAILED");
    expect(paystack.archivePaymentRequest).toHaveBeenCalledTimes(0);
    expect(await auditCount(fx, link.id, "payment-link.archive")).toBe(0);
  });
});
