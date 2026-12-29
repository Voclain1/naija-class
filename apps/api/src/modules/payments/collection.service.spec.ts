/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";

import { CollectionService } from "./collection.service.js";

// The collection CSV export is opened in a spreadsheet by the bursar, so a
// text cell that starts like a formula must be neutralised, while ordinary
// values (and the numeric amount) pass through unchanged.

function csvFor(overrides: Record<string, unknown>) {
  const svc = new CollectionService(null as any);
  return svc.toCsv({
    rows: [{
      id: "txn-1", type: "PAYMENT", status: "COMPLETED", studentId: "stu-1",
      invoiceId: "inv-1", studentName: "Ada Okafor", admissionNumber: "ADM/001",
      amountKobo: 500000, reference: "REF-1", receiptNumber: "RCP-1",
      occurredAt: "2027-01-05T00:00:00.000Z", ...overrides,
    }],
    summary: { collectedKobo: 0, walletTopUpsKobo: 0, pendingClaims: 0, unmatchedCredits: 0, refundsKobo: 0 },
    reconciliation: { matchedKobo: 0, unmatchedKobo: 0, duplicateCredits: 0 },
  } as any);
}

describe("CollectionService.toCsv", () => {
  it("neutralises formula-leading text cells", () => {
    for (const hostile of ["=2+2", "+2+2", "-2+2", "@SUM(A1:A9)", "\t=2+2", "\r=2+2"]) {
      const csv = csvFor({ studentName: hostile });
      expect(csv).toContain(`"'${hostile}"`);
      expect(csv).not.toContain(`"${hostile}"`);
    }
  });

  it("leaves ordinary text and numeric amounts untouched", () => {
    const csv = csvFor({ amountKobo: -5000 });
    expect(csv).toContain('"Ada Okafor"');
    expect(csv).toContain('"-5000"');
    expect(csv.split("\n")[0]).toBe(
      "type,status,student,admission,amount_kobo,reference,receipt,occurred_at",
    );
  });

  it("still escapes embedded quotes", () => {
    expect(csvFor({ studentName: 'Ada "Adaeze" Okafor' }))
      .toContain('"Ada ""Adaeze"" Okafor"');
  });
});

describe("wallet-off + window", () => {
  it("resolve refuses when wallet off, grants nothing", async () => {
    const svc = new CollectionService({ config: async () => ({ enabled: false }) } as any);
    const db: any = { student: { findFirst: async () => ({ id: "stu-1" }) },
      $queryRaw: async () => [],
      collectionInboundCredit: { findFirst: async () => ({ id: "c1", schoolId: "s1", status: "UNMATCHED", studentId: null, paymentId: null }) } };
    await expect(svc.resolveInbound(db, { schoolId: "s1", actorUserId: "u1", creditId: "c1", studentId: "stu-1", reason: "match" }))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_DISABLED" });
  });
  it("window totals come from aggregates, queue counts all-time", async () => {
    const svc = new CollectionService(null as any);
    const empty = async () => [];
    const db: any = {
      payment: { findMany: empty, aggregate: async ({ where }: any) => ({ _sum: { amount: where.purpose ? 300 : 1000 } }) },
      bankTransferClaim: { findMany: empty, count: async () => 7 },
      refund: { findMany: empty, aggregate: async () => ({ _sum: { amount: 50 } }) },
      collectionInboundCredit: { findMany: empty, count: async ({ where }: any) => where.status === "UNMATCHED" ? 9 : 2,
        aggregate: async ({ where }: any) => ({ _sum: { amountKobo: where.status === "MATCHED" ? 400 : 600 } }) },
      student: { findMany: empty } };
    const out = await svc.transactions(db, "s1", { from: "2026-12-01", to: "2026-12-31" });
    expect(out.window).toEqual({ from: "2026-12-01", to: "2026-12-31", timezone: "Africa/Lagos" });
    expect(out.summary).toEqual({ collectedKobo: 1000, walletTopUpsKobo: 300, pendingClaims: 7, unmatchedCredits: 9, refundsKobo: 50 });
    expect(out.reconciliation).toEqual({ matchedKobo: 400, unmatchedKobo: 600, duplicateCredits: 2 });
  });
});
