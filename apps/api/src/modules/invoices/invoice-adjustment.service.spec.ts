/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("@school-kit/db", () => ({
  withTenant: async (_schoolId: string, fn: any) => fn(holder.db),
}));
vi.mock("../../common/auth/role-check", () => ({
  userHoldsPermission: async () => true, assertUserActiveAndHasOneOf: async (ctx: any) => { if (ctx.userId === "bursar-1") throw Object.assign(new Error("Insufficient role"), { code: "INSUFFICIENT_ROLE" }); },
}));

import { InvoiceAdjustmentService, recomputeInvoiceStatus } from "./invoice-adjustment.service.js";
import { hashPassword } from "../../common/auth/password.js";

const maker = { sessionId: "s1", userId: "maker-1", schoolId: "school-1" };
const checker = { sessionId: "s2", userId: "checker-1", schoolId: "school-1" };

function makeDb(invoiceOverrides: Record<string, unknown> = {}) {
  const invoice: any = {
    id: "inv-1", schoolId: "school-1", status: "ISSUED",
    totalAmount: 100000, totalDiscount: 0, totalDue: 100000,
    totalPaid: 0, dueDate: new Date("2999-01-01T00:00:00Z"),
    items: [{ name: "Tuition", amount: 100000 }],
    ...invoiceOverrides,
  };
  const adjustments: any[] = [];
  const audits: any[] = [];
  let seq = 0;
  const db: any = { user: { findUnique: vi.fn(async () => ({ passwordHash: await hashPassword("Password123") })) },
    $queryRaw: vi.fn(async (_strings: any, invoiceId: string, schoolId: string) =>
      invoice.id === invoiceId && invoice.schoolId === schoolId ? [{ id: invoice.id }] : []),
    invoice: {
      findFirst: vi.fn(async ({ where }: any) =>
        invoice.id === where.id && invoice.schoolId === where.schoolId ? invoice : null),
      update: vi.fn(async ({ data }: any) => Object.assign(invoice, data)),
    },
    invoiceAdjustment: {
      findFirst: vi.fn(async ({ where }: any) => adjustments.find((a) =>
        (!where.id || a.id === where.id) && a.schoolId === where.schoolId &&
        (!where.invoiceId || a.invoiceId === where.invoiceId) && (!where.status || a.status === where.status) && (!where.idempotencyKey || a.idempotencyKey === where.idempotencyKey)) ?? null),
      findMany: vi.fn(async () => [...adjustments].reverse()),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `adj-${++seq}`, status: "PENDING_APPROVAL", checkerId: null,
          decisionNote: null, decidedAt: null, reversedById: null, reversalReason: null,
          reversedAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
        adjustments.push(row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = adjustments.find((a) => a.id === where.id && a.status === where.status);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    auditLog: { create: vi.fn(async ({ data }: any) => { audits.push(data); return data; }) },
  };
  holder.db = db;
  return { db, invoice, adjustments, audits };
}

describe("InvoiceAdjustmentService", () => {
  const svc = new InvoiceAdjustmentService();

  it("proposing preserves the original invoice and does not move totalDue", async () => {
    const { invoice, audits } = makeDb();
    const row = await svc.propose(maker, "inv-1", { deltaKobo: -20000, reason: "Sibling discount" });
    expect(row.status).toBe("PENDING_APPROVAL");
    expect(row.originalTotalDueKobo).toBe(100000);
    expect(row.resultingTotalDueKobo).toBe(80000);
    expect(row.canDecide).toBe(false);
    expect(invoice.totalDue).toBe(100000);
    expect(invoice.items).toEqual([{ name: "Tuition", amount: 100000 }]);
    expect(audits[0].action).toBe("invoice.adjustment.proposed");
  });

  it("maker cannot approve, reject or reverse their own proposed adjustment", async () => {
    makeDb();
    const row = await svc.propose(maker, "inv-1", { deltaKobo: 5000, reason: "Late fee" });
    await expect(svc.approve(maker, "inv-1", row.id, {})).rejects.toMatchObject({ code: "ADJUSTMENT_MAKER_CHECKER" });
    await expect(svc.reject(maker, "inv-1", row.id, {})).rejects.toMatchObject({ code: "ADJUSTMENT_MAKER_CHECKER" });
    const approved = await svc.approve(checker, "inv-1", row.id, {});
    expect(approved.canReverse).toBe(true);
    // Not applied directly (checker != maker): no self-reverse, even with
    // the maker's password, and the DTO must not offer the maker the form.
    await expect(svc.reverse(maker, "inv-1", row.id, { reason: "undo", currentPassword: "Password123" }))
      .rejects.toMatchObject({ code: "ADJUSTMENT_MAKER_CHECKER" });
    const [asMaker] = await svc.list(maker, "inv-1");
    expect(asMaker).toMatchObject({ isMaker: true, appliedDirectly: false, canReverse: false });
    const [asChecker] = await svc.list(checker, "inv-1");
    expect(asChecker).toMatchObject({ isMaker: false, canReverse: true });
  });

  it("a bursar maker sees no reverse form for their approved proposal", async () => {
    makeDb();
    const bursar = { sessionId: "s9", userId: "bursar-1", schoolId: "school-1" };
    const row = await svc.propose(bursar, "inv-1", { deltaKobo: -5000, reason: "Waiver" });
    await svc.approve(checker, "inv-1", row.id, {});
    const [asBursar] = await svc.list(bursar, "inv-1");
    expect(asBursar).toMatchObject({ isMaker: true, appliedDirectly: false, canReverse: false });
    await expect(svc.reverse(bursar, "inv-1", row.id, { reason: "undo", currentPassword: "Password123" }))
      .rejects.toMatchObject({ code: "ADJUSTMENT_MAKER_CHECKER" });
  });

  it("checker approval applies the delta once and recomputes status", async () => {
    const { invoice } = makeDb({ totalPaid: 80000, status: "PARTIALLY_PAID" });
    const row = await svc.propose(maker, "inv-1", { deltaKobo: -20000, reason: "Waiver" });
    const approved = await svc.approve(checker, "inv-1", row.id, { note: "ok" });
    expect(approved.status).toBe("APPROVED");
    expect(approved.checkerId).toBe("checker-1");
    expect(invoice.totalDue).toBe(80000);
    expect(invoice.status).toBe("PAID");
    await expect(svc.approve(checker, "inv-1", row.id, {})).rejects.toMatchObject({ code: "ADJUSTMENT_ALREADY_DECIDED" });
    expect(invoice.totalDue).toBe(80000);
  });

  it("rejection leaves the invoice unchanged", async () => {
    const { invoice } = makeDb();
    const row = await svc.propose(maker, "inv-1", { deltaKobo: 5000, reason: "Extra" });
    const rejected = await svc.reject(checker, "inv-1", row.id, { note: "no" });
    expect(rejected.status).toBe("REJECTED");
    expect(invoice.totalDue).toBe(100000);
  });

  it("reversal restores the original due and keeps history", async () => {
    const { invoice, adjustments } = makeDb();
    const row = await svc.propose(maker, "inv-1", { deltaKobo: -30000, reason: "Bursary" });
    await svc.approve(checker, "inv-1", row.id, {});
    expect(invoice.totalDue).toBe(70000);
    const reversed = await svc.reverse(checker, "inv-1", row.id, { reason: "Bursary withdrawn" });
    expect(reversed.status).toBe("REVERSED");
    expect(reversed.reversalReason).toBe("Bursary withdrawn");
    expect(invoice.totalDue).toBe(100000);
    expect(invoice.status).toBe("ISSUED");
    expect(adjustments).toHaveLength(1);
  });

  it("only one pending adjustment per invoice", async () => {
    makeDb();
    await svc.propose(maker, "inv-1", { deltaKobo: 1000, reason: "One" });
    await expect(svc.propose(checker, "inv-1", { deltaKobo: 2000, reason: "Two" }))
      .rejects.toMatchObject({ code: "ADJUSTMENT_PENDING_EXISTS" });
  });

  it("rejects adjustments below zero or below amount paid", async () => {
    makeDb({ totalPaid: 90000, status: "PARTIALLY_PAID" });
    await expect(svc.propose(maker, "inv-1", { deltaKobo: -20000, reason: "Too much" }))
      .rejects.toMatchObject({ code: "ADJUSTMENT_BELOW_PAID" });
    makeDb();
    await expect(svc.propose(maker, "inv-1", { deltaKobo: -200000, reason: "Too much" }))
      .rejects.toMatchObject({ code: "ADJUSTMENT_BELOW_ZERO" });
  });

  it("draft and cancelled invoices are not adjustable; other schools see not found", async () => {
    makeDb({ status: "DRAFT" });
    await expect(svc.propose(maker, "inv-1", { deltaKobo: 1000, reason: "No" }))
      .rejects.toMatchObject({ code: "INVOICE_NOT_ADJUSTABLE" });
    makeDb();
    const outsider = { sessionId: "s3", userId: "x", schoolId: "school-2" };
    await expect(svc.propose(outsider, "inv-1", { deltaKobo: 1000, reason: "No" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(svc.list(outsider, "inv-1")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("recomputeInvoiceStatus covers paid, partial, overdue and issued", () => {
    const past = new Date("2020-01-01T00:00:00Z");
    const future = new Date("2999-01-01T00:00:00Z");
    expect(recomputeInvoiceStatus({ totalDue: 0, totalPaid: 0, dueDate: past })).toBe("PAID");
    expect(recomputeInvoiceStatus({ totalDue: 100, totalPaid: 50, dueDate: future })).toBe("PARTIALLY_PAID");
    expect(recomputeInvoiceStatus({ totalDue: 100, totalPaid: 50, dueDate: past })).toBe("OVERDUE");
    expect(recomputeInvoiceStatus({ totalDue: 100, totalPaid: 0, dueDate: future })).toBe("ISSUED");
  });
});

describe("owner/admin direct discount", () => {
  const svc = new InvoiceAdjustmentService();
  const bursar = { sessionId: "s9", userId: "bursar-1", schoolId: "school-1" };
  it("applies immediately with password, preserving the original", async () => {
    const { invoice, audits } = makeDb();
    const row = await svc.discount(maker, "inv-1", { amountKobo: 20000, reason: "Sibling discount", currentPassword: "Password123", confirmed: true, idempotencyKey: "11111111-1111-4111-8111-111111111111" });
    expect(row).toMatchObject({ status: "APPROVED", deltaKobo: -20000, appliedDirectly: true, isMaker: true, canReverse: true });
    expect(invoice.totalDue).toBe(80000);
    expect(invoice.totalAmount).toBe(100000);
    expect(audits[0].action).toBe("invoice.adjustment.direct_discount");
  });
  it("rejects wrong password and non-owner/admin roles", async () => {
    makeDb();
    await expect(svc.discount(maker, "inv-1", { amountKobo: 1000, reason: "No", currentPassword: "wrong", confirmed: true, idempotencyKey: "11111111-1111-4111-8111-111111111111" })).rejects.toMatchObject({ code: "REAUTHENTICATION_REQUIRED" });
    await expect(svc.discount(bursar, "inv-1", { amountKobo: 1000, reason: "No", currentPassword: "Password123", confirmed: true, idempotencyKey: "11111111-1111-4111-8111-111111111111" })).rejects.toMatchObject({ code: "INSUFFICIENT_ROLE" });
  });
  it("replays same key once, conflicts on different amount", async () => {
    const { invoice, adjustments, audits } = makeDb();
    const input = { amountKobo: 20000, reason: "Sibling discount", currentPassword: "Password123", confirmed: true as const, idempotencyKey: "22222222-2222-4222-8222-222222222222" };
    const first = await svc.discount(maker, "inv-1", input);
    const replay = await svc.discount(maker, "inv-1", input);
    expect(replay).toMatchObject({ id: first.id, replayed: true });
    expect(invoice.totalDue).toBe(80000); expect(adjustments).toHaveLength(1); expect(audits).toHaveLength(1);
    await expect(svc.discount(maker, "inv-1", { ...input, amountKobo: 10000 })).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
  it("cannot discount below paid, and maker can self-reverse with password", async () => {
    const { invoice } = makeDb({ totalPaid: 90000, status: "PARTIALLY_PAID" });
    await expect(svc.discount(maker, "inv-1", { amountKobo: 20000, reason: "Too much", currentPassword: "Password123", confirmed: true, idempotencyKey: "11111111-1111-4111-8111-111111111111" })).rejects.toMatchObject({ code: "ADJUSTMENT_BELOW_PAID" });
    const row = await svc.discount(maker, "inv-1", { amountKobo: 10000, reason: "Goodwill", currentPassword: "Password123", confirmed: true, idempotencyKey: "11111111-1111-4111-8111-111111111111" });
    expect(invoice.totalDue).toBe(90000);
    await expect(svc.reverse(maker, "inv-1", row.id, { reason: "Undo" })).rejects.toMatchObject({ code: "REAUTHENTICATION_REQUIRED" });
    const reversed = await svc.reverse(maker, "inv-1", row.id, { reason: "Undo", currentPassword: "Password123" });
    expect(reversed.status).toBe("REVERSED");
    expect(invoice.totalDue).toBe(100000);
  });
});
