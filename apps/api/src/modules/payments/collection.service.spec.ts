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
