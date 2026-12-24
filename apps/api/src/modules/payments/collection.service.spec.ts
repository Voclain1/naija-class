import { describe, expect, it, vi } from "vitest";
import { CollectionService } from "./collection.service.js";

// Grant-transaction findings: a matched-but-ungranted credit must finish
// on retry, a granted credit must never grant twice or move to another
// student, duplicate bank references must not silently change amount or
// student, and a student from another school must be rejected.
type Credit = Record<string, unknown> & { id: string; schoolId: string; bankReference: string; amountKobo: number; studentId: string | null; status: string; paymentId: string | null };

function makeDb(credits: Credit[], students = [{ id: "stu-1", schoolId: "school-1" }, { id: "stu-2", schoolId: "school-1" }]) {
  const payments: Record<string, unknown>[] = [];
  const db = {
    $queryRaw: vi.fn(async () => []),
    student: { findFirst: vi.fn(async ({ where }: never) => students.find((s) => s.id === (where as { id: string }).id && s.schoolId === (where as { schoolId: string }).schoolId) ?? null) },
    auditLog: { create: vi.fn(async () => ({})) },
    payment: {
      create: vi.fn(async ({ data }: never) => { const payment = { id: `pay-${payments.length + 1}`, ...(data as object) }; payments.push(payment); return payment; }),
      findFirst: vi.fn(async ({ where }: never) => payments.find((p) => p.id === (where as { id: string }).id) ?? null),
    },
    collectionInboundCredit: {
      findUnique: vi.fn(async ({ where }: never) => credits.find((c) => c.schoolId === (where as { schoolId_bankReference: { schoolId: string } }).schoolId_bankReference.schoolId && c.bankReference === (where as { schoolId_bankReference: { bankReference: string } }).schoolId_bankReference.bankReference) ?? null),
      findFirst: vi.fn(async ({ where }: never) => credits.find((c) => c.id === (where as { id?: string }).id && c.schoolId === (where as { schoolId?: string }).schoolId) ?? credits.find((c) => c.paymentId === (where as { paymentId?: string }).paymentId) ?? null),
      findUniqueOrThrow: vi.fn(async ({ where }: never) => credits.find((c) => c.id === (where as { id: string }).id)),
      create: vi.fn(async ({ data }: never) => { const credit = { id: `credit-${credits.length + 1}`, paymentId: null, ...(data as object) } as Credit; credits.push(credit); return credit; }),
      update: vi.fn(async ({ where, data }: never) => { const credit = credits.find((c) => c.id === (where as { id: string }).id)!; Object.assign(credit, data); return credit; }),
      updateMany: vi.fn(async ({ where, data }: never) => { const credit = credits.find((c) => c.id === (where as { id: string }).id && c.paymentId === null); if (!credit) return { count: 0 }; Object.assign(credit, data); return { count: 1 }; }),
    },
  };
  return { db: db as never, payments };
}
function makeService() {
  const grantWalletTopUp = vi.fn(async () => undefined);
  return { service: new CollectionService({ grantWalletTopUp } as never), grantWalletTopUp };
}
const base = { schoolId: "school-1", bankReference: "REF-1", amountKobo: 500000, creditedAt: new Date("2026-12-24T10:00:00Z"), resolvedAt: null, resolutionNote: null, payerName: null, narration: null, parsedReference: null };

describe("collection grant transaction", () => {
  it("finishes a matched-but-ungranted credit on resolve retry", async () => {
    const credits = [{ ...base, id: "credit-1", studentId: "stu-1", status: "MATCHED", paymentId: null }] as Credit[];
    const { db, payments } = makeDb(credits);
    const { service, grantWalletTopUp } = makeService();
    const result = await service.resolveInbound(db, { schoolId: "school-1", actorUserId: "user-1", creditId: "credit-1", studentId: "stu-1", reason: "" });
    expect(result.paymentId).toBe("pay-1");
    expect(payments).toHaveLength(1);
    expect(grantWalletTopUp).toHaveBeenCalledTimes(1);
  });
  it("never grants twice and rejects moving a granted credit", async () => {
    const credits = [{ ...base, id: "credit-1", studentId: "stu-1", status: "MATCHED", paymentId: "pay-9" }] as Credit[];
    const { db, payments } = makeDb(credits);
    const { service, grantWalletTopUp } = makeService();
    await service.resolveInbound(db, { schoolId: "school-1", actorUserId: "user-1", creditId: "credit-1", studentId: "stu-1", reason: "" });
    await expect(service.resolveInbound(db, { schoolId: "school-1", actorUserId: "user-1", creditId: "credit-1", studentId: "stu-2", reason: "" })).rejects.toMatchObject({ code: "INBOUND_ALREADY_MATCHED" });
    expect(payments).toHaveLength(0);
    expect(grantWalletTopUp).not.toHaveBeenCalled();
  });
  it("rejects a student from another school", async () => {
    const credits = [{ ...base, id: "credit-1", studentId: null, status: "UNMATCHED", paymentId: null }] as Credit[];
    const { db } = makeDb(credits);
    const { service } = makeService();
    await expect(service.resolveInbound(db, { schoolId: "school-1", actorUserId: "user-1", creditId: "credit-1", studentId: "stu-other", reason: "" })).rejects.toMatchObject({ code: "STUDENT_NOT_IN_SCHOOL" });
  });
  it("duplicate bank reference completes an ungranted match and rejects amount changes", async () => {
    const credits = [{ ...base, id: "credit-1", studentId: "stu-1", status: "MATCHED", paymentId: null }] as Credit[];
    const { db, payments } = makeDb(credits);
    const { service, grantWalletTopUp } = makeService();
    const input = { bankReference: "REF-1", amountKobo: 500000, creditedAt: base.creditedAt.toISOString(), narration: "", payerName: "", studentId: undefined };
    const result = await service.recordInbound(db, { schoolId: "school-1", actorUserId: "user-1", input });
    expect(result.duplicate).toBe(true);
    expect(result.credit.paymentId).toBe("pay-1");
    expect(payments).toHaveLength(1);
    expect(grantWalletTopUp).toHaveBeenCalledTimes(1);
    await expect(service.recordInbound(db, { schoolId: "school-1", actorUserId: "user-1", input: { ...input, amountKobo: 1 } })).rejects.toMatchObject({ code: "INBOUND_REFERENCE_CONFLICT" });
  });
  it("detail marks an ungranted inbound credit resolvable", async () => {
    const credits = [{ ...base, id: "credit-1", studentId: null, status: "UNMATCHED", paymentId: null }] as Credit[];
    const { db } = makeDb(credits);
    const { service } = makeService();
    const detail = await service.transactionDetail(db, { schoolId: "school-1", type: "INBOUND_CREDIT", id: "credit-1" });
    expect(detail.canResolve).toBe(true);
    expect(detail.amountKobo).toBe(500000);
  });
});
