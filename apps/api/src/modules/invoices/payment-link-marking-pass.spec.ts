import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { basePrisma, withTenant, type InvoiceStatus, type PaymentLinkStatus } from "@school-kit/db";

import * as password from "../../common/auth/password.js";
import { PaymentPlanService } from "../payments/payment-plan.service.js";
import { PaymentsService } from "../payments/payments.service.js";
import { PaymentLinkInvalidationService } from "./payment-link-invalidation.service.js";
import { parseStalePaymentLinkMarkingArgs } from "./payment-link-marking-pass.args.js";
import {
  applyStalePaymentLinkMarking,
  planStalePaymentLinkMarking,
} from "./payment-link-marking-pass.js";
import { PaymentLinksService } from "./payment-links.service.js";

// PR #605 Q17 / D-M06 — historical LIVE payment links on cancelled invoices.
// Fictional tenants/students only; Paystack is a vi.fn() stub; the DB is real.
// Eligible = exactly the Q17 population: link LIVE + invoice CANCELLED, one
// school per invocation. Everything else (archived/pending links, issued,
// paid, draft, refunded invoices, the other tenant) must be untouched.

const runId = Math.random().toString(36).slice(2, 8);
const AMOUNT = 14_500_000; // ₦145,000 fictional figure

interface Fx {
  schoolId: string;
  slug: string;
  ownerId: string;
  links: Record<string, string>;
  invoices: Record<string, string>;
}

describe("D-M06 stale payment-link marking pass (Q17)", () => {
  const schools = new Set<string>();
  let linkSeq = 0;
  let a: Fx;
  let b: Fx;

  afterAll(async () => {
    for (const id of schools) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  async function setupSchool(tag: string): Promise<Fx> {
    const slug = `d-m06-${tag}-${runId}`;
    const school = await basePrisma.school.create({
      data: {
        name: `D-M06 Fictional School ${tag} ${runId}`,
        slug,
        status: "ACTIVE",
        paystackPaymentsEnabled: true,
        paystackSubaccountCode: `SUB_${tag}_${runId}`,
        paystackSplitCode: `SPL_${tag}_${runId}`,
      },
      select: { id: true },
    });
    schools.add(school.id);
    const hash = await password.hashPassword("Correct-Horse-9");
    const roles = await basePrisma.role.findMany({ where: { schoolId: null, isSystem: true } });
    const ownerRole = roles.find((r) => r.key === "owner")!;
    const ownerId = await withTenant(school.id, async (db) => {
      const user = await db.user.create({
        data: {
          schoolId: school.id,
          email: `owner-${tag}-${runId}@example.test`,
          firstName: "Fictional",
          lastName: "Owner",
          passwordHash: hash,
          isPlatformAdmin: true,
        },
        select: { id: true },
      });
      await db.userRole.create({ data: { userId: user.id, roleId: ownerRole.id } });
      return user.id;
    });
    return { schoolId: school.id, slug, ownerId, links: {}, invoices: {} };
  }

  async function addInvoiceLink(
    fx: Fx,
    key: string,
    invoiceStatus: InvoiceStatus,
    linkStatus: PaymentLinkStatus,
    extra: { archivedInvoice?: boolean; totalPaid?: number } = {},
  ): Promise<void> {
    linkSeq += 1;
    const code = `PRQ_DM06_${runId}_${linkSeq}`;
    const { invoiceId, linkId } = await withTenant(fx.schoolId, async (db) => {
      const invoice = await db.invoice.create({
        data: {
          schoolId: fx.schoolId,
          studentId: `fictional-student-${key}-${runId}`,
          termId: `fictional-term-${key}-${runId}`,
          academicYearId: `fictional-year-${runId}`,
          status: invoiceStatus,
          items: [],
          totalAmount: AMOUNT,
          totalDiscount: 0,
          totalDue: AMOUNT,
          totalPaid: extra.totalPaid ?? 0,
          issuedAt: new Date("2026-11-24T00:00:00.000Z"),
          archivedAt: extra.archivedInvoice ? new Date("2026-12-01T00:00:00.000Z") : null,
        },
        select: { id: true },
      });
      const link = await db.paymentLink.create({
        data: {
          schoolId: fx.schoolId,
          invoiceId: invoice.id,
          requestId: BigInt(9_000_000 + linkSeq),
          requestCode: code,
          hostedUrl: linkStatus === "LIVE" ? `https://paystack.com/pay/${code}` : null,
          paystackCustomerCode: `CUS_DM06_${runId}`,
          amount: AMOUNT,
          status: linkStatus,
          createdBy: fx.ownerId,
          expiresAt: new Date(Date.now() + 7 * 86_400_000),
          archivedAt: linkStatus === "ARCHIVED" ? new Date() : null,
        },
        select: { id: true },
      });
      return { invoiceId: invoice.id, linkId: link.id };
    });
    fx.invoices[key] = invoiceId;
    fx.links[key] = linkId;
  }

  async function snapshot(fx: Fx) {
    return withTenant(fx.schoolId, async (db) => ({
      links: await db.paymentLink.findMany({
        where: { schoolId: fx.schoolId },
        select: { id: true, status: true, hostedUrl: true, invalidatedAt: true },
        orderBy: { id: "asc" },
      }),
      markedAudits: await db.auditLog.count({
        where: { schoolId: fx.schoolId, action: "payment-link.marked-for-archive" },
      }),
    }));
  }

  beforeAll(async () => {
    a = await setupSchool("a");
    b = await setupSchool("b");
    // School A: 2 eligible + 6 ineligible shapes.
    await addInvoiceLink(a, "cancelledLive", "CANCELLED", "LIVE"); // eligible (pre-#565 shape)
    await addInvoiceLink(a, "cancelledArchivedInvoiceLive", "CANCELLED", "LIVE", { archivedInvoice: true }); // eligible
    await addInvoiceLink(a, "cancelledArchivedLink", "CANCELLED", "ARCHIVED");
    await addInvoiceLink(a, "cancelledPendingLink", "CANCELLED", "ARCHIVE_PENDING");
    await addInvoiceLink(a, "issuedLive", "ISSUED", "LIVE");
    await addInvoiceLink(a, "paidLive", "PAID", "LIVE", { totalPaid: AMOUNT });
    await addInvoiceLink(a, "draftLive", "DRAFT", "LIVE");
    await addInvoiceLink(a, "refundedLive", "REFUNDED", "LIVE");
    // School B (other tenant): 1 eligible there, must not be touched by A's pass.
    await addInvoiceLink(b, "cancelledLive", "CANCELLED", "LIVE");
    await addInvoiceLink(b, "issuedLive", "ISSUED", "LIVE");
  });

  it("args: dry-run is the default; --apply requires actor + confirmation", () => {
    expect(parseStalePaymentLinkMarkingArgs(["--school-id", "s1"])).toMatchObject({ apply: false, schoolId: "s1" });
    expect(() => parseStalePaymentLinkMarkingArgs([])).toThrow(/exactly one/);
    expect(() => parseStalePaymentLinkMarkingArgs(["--school-id", "s1", "--apply"])).toThrow(/--actor-user-id/);
    expect(() =>
      parseStalePaymentLinkMarkingArgs([
        "--school-id", "s1", "--apply", "--actor-user-id", "u1", "--actor-school-id", "s1",
      ]),
    ).toThrow(/--confirm-school-id/);
    expect(
      parseStalePaymentLinkMarkingArgs([
        "--school-id", "s1", "--apply", "--actor-user-id", "u1",
        "--actor-school-id", "s1", "--confirm-school-id", "s1",
      ]),
    ).toMatchObject({ apply: true, actorUserId: "u1" });
  });

  it("Q17 dry-run lists exactly the eligible rows and changes nothing", async () => {
    const beforeA = await snapshot(a);
    const beforeB = await snapshot(b);
    const planA = await withTenant(a.schoolId, (db) => planStalePaymentLinkMarking(db, a.schoolId));
    const planB = await withTenant(b.schoolId, (db) => planStalePaymentLinkMarking(db, b.schoolId));

    expect(planA.schoolSlug).toBe(a.slug);
    expect(planA.eligibleCount).toBe(2);
    expect(planA.candidates.map((c) => c.linkId).sort()).toEqual(
      [a.links.cancelledLive, a.links.cancelledArchivedInvoiceLive].sort(),
    );
    expect(planA.candidates.every((c) => c.requestCode && c.amountKobo === AMOUNT)).toBe(true);
    expect(planB.eligibleCount).toBe(1);
    expect(planB.candidates[0].linkId).toBe(b.links.cancelledLive);

    expect(await snapshot(a)).toEqual(beforeA);
    expect(await snapshot(b)).toEqual(beforeB);
  });

  it("obsolete LIVE link cannot initiate payment via SchoolKit before marking", async () => {
    const service = new PaymentLinksService({} as never);
    const ctx = { sessionId: "sess", userId: a.ownerId, schoolId: a.schoolId };
    const state = await service.get(ctx, a.invoices.cancelledLive);
    expect(state.state).not.toBe("LIVE");
    expect(JSON.stringify(state)).not.toContain("paystack.com/pay");
    await expect(
      service.create(ctx, a.invoices.cancelledLive, { ipAddress: "127.0.0.1" }),
    ).rejects.toMatchObject({ code: "PAYMENT_LINK_INVOICE_NOT_PAYABLE" });
  });

  it("apply marks only eligible links, audited; other tenant and ineligible rows untouched", async () => {
    const beforeB = await snapshot(b);
    const result = await withTenant(a.schoolId, (db) =>
      applyStalePaymentLinkMarking(db, a.schoolId, a.ownerId),
    );
    expect(result).toMatchObject({ eligibleCount: 2, markedCount: 2, skippedLinkIds: [] });
    expect(result.markedLinkIds.sort()).toEqual(
      [a.links.cancelledLive, a.links.cancelledArchivedInvoiceLive].sort(),
    );

    const after = await snapshot(a);
    const byId = new Map(after.links.map((l) => [l.id, l]));
    for (const key of ["cancelledLive", "cancelledArchivedInvoiceLive"]) {
      expect(byId.get(a.links[key])).toMatchObject({ status: "ARCHIVE_PENDING", hostedUrl: null });
      expect(byId.get(a.links[key])!.invalidatedAt).not.toBeNull();
    }
    expect(byId.get(a.links.cancelledArchivedLink)!.status).toBe("ARCHIVED");
    expect(byId.get(a.links.cancelledPendingLink)!.status).toBe("ARCHIVE_PENDING");
    for (const key of ["issuedLive", "paidLive", "draftLive", "refundedLive"]) {
      expect(byId.get(a.links[key])!.status).toBe("LIVE");
      expect(byId.get(a.links[key])!.hostedUrl).not.toBeNull();
    }
    expect(after.markedAudits).toBe(2);
    const audits = await withTenant(a.schoolId, (db) =>
      db.auditLog.findMany({
        where: { schoolId: a.schoolId, action: "payment-link.marked-for-archive" },
        select: { entityId: true, userId: true, metadata: true },
      }),
    );
    expect(audits.map((row) => row.entityId).sort()).toEqual(result.markedLinkIds.sort());
    expect(audits.every((row) => row.userId === a.ownerId)).toBe(true);

    expect(await snapshot(b)).toEqual(beforeB);
  });

  it("re-run is idempotent: plan 0, marks 0, no new audit rows", async () => {
    const before = await snapshot(a);
    const plan = await withTenant(a.schoolId, (db) => planStalePaymentLinkMarking(db, a.schoolId));
    expect(plan.eligibleCount).toBe(0);
    const result = await withTenant(a.schoolId, (db) =>
      applyStalePaymentLinkMarking(db, a.schoolId, a.ownerId),
    );
    expect(result).toMatchObject({ eligibleCount: 0, markedCount: 0, markedLinkIds: [] });
    expect(await snapshot(a)).toEqual(before);

    // Post-marking read path still exposes no URL.
    const service = new PaymentLinksService({} as never);
    const state = await service.get(
      { sessionId: "sess", userId: a.ownerId, schoolId: a.schoolId },
      a.invoices.cancelledLive,
    );
    expect(JSON.stringify(state)).not.toContain("paystack.com/pay");
  });

  it("late verified provider payment after marking is recorded unapplied and reconcilable", async () => {
    const linkId = a.links.cancelledLive;
    const invoiceId = a.invoices.cancelledLive;
    const reference = `DM06-LATE-${runId}`;
    const link = await withTenant(a.schoolId, (db) =>
      db.paymentLink.findUniqueOrThrow({ where: { id: linkId } }),
    );
    const paidAt = new Date((link.invalidatedAt?.getTime() ?? Date.now()) + 60_000);
    const metadata = { schoolKitPaymentLinkId: linkId, schoolId: a.schoolId, invoiceId };
    const paystack = {
      getPaymentRequest: vi.fn(async () => ({
        id: Number(link.requestId),
        request_code: link.requestCode,
        amount: AMOUNT,
        currency: "NGN",
        status: "success",
        archived: false,
        split_code: `SPL_a_${runId}`,
        metadata,
        customer: { customer_code: link.paystackCustomerCode, email: "parent@schoolkit.ng" },
        transactions: [{ reference, status: "success", amount: AMOUNT, currency: "NGN" }],
      })),
      verifyTransaction: vi.fn(async () => ({
        status: "success",
        reference,
        amount: AMOUNT,
        currency: "NGN",
        paid_at: paidAt.toISOString(),
        channel: "card",
        fees: 0,
        customer: { email: "parent@schoolkit.ng" },
        split: { split_code: `SPL_a_${runId}` },
      })),
      archivePaymentRequest: vi.fn(async () => undefined),
    };
    const service = new PaymentsService(
      { put: vi.fn() } as never,
      paystack as never,
      new PaymentPlanService(),
      new PaymentLinkInvalidationService(paystack as never),
    );
    await service.handlePaymentRequestWebhook({
      event: "paymentrequest.success",
      data: {
        reference,
        status: "success",
        amount: AMOUNT,
        paid_at: paidAt.toISOString(),
        metadata,
        transaction: { reference },
      },
    } as never);

    const state = await withTenant(a.schoolId, async (db) => ({
      invoice: await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } }),
      link: await db.paymentLink.findUniqueOrThrow({ where: { id: linkId } }),
      payments: await db.payment.findMany({ where: { schoolId: a.schoolId, invoiceId } }),
      exceptions: await db.paystackPaymentException.findMany({
        where: { schoolId: a.schoolId, reference },
      }),
      unappliedAudits: await db.auditLog.count({
        where: { schoolId: a.schoolId, action: "payment.funds-received-unapplied" },
      }),
    }));
    expect(state.payments).toHaveLength(1);
    expect(state.payments[0]).toMatchObject({ status: "SUCCESS", allocatedKobo: 0, amount: AMOUNT });
    expect(state.invoice).toMatchObject({ status: "CANCELLED", totalPaid: 0 });
    expect(state.link.status).toBe("ARCHIVE_PENDING");
    expect(state.exceptions).toHaveLength(1);
    expect(state.exceptions[0]).toMatchObject({
      reason: "PAYMENT_LINK_INVALIDATED",
      unappliedKobo: AMOUNT,
      reviewStatus: "OPEN",
    });
    expect(state.unappliedAudits).toBe(1);
  });
});
