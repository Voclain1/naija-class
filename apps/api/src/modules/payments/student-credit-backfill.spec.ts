import { describe, expect, it } from "vitest";

import {
  applyStudentCreditBackfill,
  planStudentCreditBackfill,
  studentCreditBackfillReference,
} from "./student-credit-backfill.js";

// Student-credit backfill (docs/modules/student-credit.md §7) — unit tests
// against an in-memory fake of the tenant transaction delegates the plan
// reads. The grant itself is StudentCreditService.grantFromUnapplied,
// already covered by student-credit.service.spec.ts (locks, switch,
// double-count invariant, exception close-down); the stub below models
// only its contract with the backfill: deterministic-reference replay,
// exception close-down, and a balance. RLS/trigger behaviour belongs to
// the real-Postgres suite, as with the service spec.

const SCHOOL = "school-a";
const ACTOR = "operator-1";

interface FakeException {
  schoolId: string;
  reference: string;
  reason: string;
  invoiceId: string;
  unappliedKobo: number | null;
  reviewStatus: string;
  createdAt: Date;
}
interface FakePayment {
  id: string;
  schoolId: string;
  invoiceId: string;
  studentId: string;
  amount: number;
  allocatedKobo: number | null;
  status: string;
  paystackReference: string | null;
}
interface FakeEntry {
  id: string;
  schoolId: string;
  studentId: string;
  kind: string;
  amountKobo: number;
  sourcePaymentId: string | null;
  reference: string;
  reversesEntryId: string | null;
}

class FakeDb {
  exceptions: FakeException[] = [];
  payments: FakePayment[] = [];
  entries: FakeEntry[] = [];
  students: { id: string; schoolId: string }[] = [];
  audits: { action: string; entityId: string | null; metadata: unknown }[] = [];

  paystackPaymentException = {
    findMany: async ({ where, take }: {
      where: {
        schoolId: string;
        reviewStatus: { in: string[] };
        unappliedKobo: { gt: number };
      };
      take: number;
    }) => this.exceptions
      .filter((row) => row.schoolId === where.schoolId
        && where.reviewStatus.in.includes(row.reviewStatus)
        && (row.unappliedKobo ?? 0) > where.unappliedKobo.gt)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()
        || a.reference.localeCompare(b.reference)
        || a.reason.localeCompare(b.reason))
      .slice(0, take)
      .map(({ reference, reason, invoiceId, unappliedKobo }) =>
        ({ reference, reason, invoiceId, unappliedKobo })),
  };

  payment = {
    findMany: async ({ where }: {
      where: {
        schoolId: string;
        OR: ({ id: { in: string[] } } | { paystackReference: { in: string[] } })[];
      };
    }) => this.payments.filter((payment) => payment.schoolId === where.schoolId
      && where.OR.some((clause) => "id" in clause
        ? clause.id.in.includes(payment.id)
        : payment.paystackReference !== null
          && clause.paystackReference.in.includes(payment.paystackReference))),
  };

  studentCreditEntry = {
    findMany: async ({ where }: {
      where: {
        schoolId: string;
        sourcePaymentId: { in: string[] };
        kind: { in: string[] };
      };
    }) => this.entries.filter((entry) => entry.schoolId === where.schoolId
      && entry.sourcePaymentId !== null
      && where.sourcePaymentId.in.includes(entry.sourcePaymentId)
      && where.kind.in.includes(entry.kind)),
  };

  student = {
    findMany: async ({ where }: { where: { schoolId: string; id: { in: string[] } } }) =>
      this.students.filter((student) =>
        student.schoolId === where.schoolId && where.id.in.includes(student.id)),
  };

  auditLog = {
    create: async ({ data }: {
      data: { action: string; entityId: string | null; metadata: unknown };
    }) => {
      this.audits.push(data);
      return data;
    },
  };
}

function seedPayment(
  db: FakeDb,
  over: Partial<FakePayment> & { id: string },
): FakePayment {
  const payment: FakePayment = {
    schoolId: SCHOOL,
    invoiceId: `invoice-${over.id}`,
    studentId: "student-a",
    amount: 150_000,
    allocatedKobo: 60_000,
    status: "SUCCESS",
    paystackReference: null,
    ...over,
  };
  db.payments.push(payment);
  if (!db.students.some((student) => student.id === payment.studentId)) {
    db.students.push({ id: payment.studentId, schoolId: SCHOOL });
  }
  return payment;
}

function seedException(
  db: FakeDb,
  over: Partial<FakeException> & { reference: string },
): FakeException {
  const row: FakeException = {
    schoolId: SCHOOL,
    reason: "INVOICE_OVERPAYMENT",
    invoiceId: "invoice-payment-1",
    unappliedKobo: 90_000,
    reviewStatus: "OPEN",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    ...over,
  };
  db.exceptions.push(row);
  return row;
}

/** Models grantFromUnapplied's contract: replay by reference, close the
 * payment's open exceptions, balance is the ledger sum. */
function makeCredit(db: FakeDb, enabled = true) {
  const calls: { paymentId: string; amountKobo: number; reference: string }[] = [];
  return {
    calls,
    config: async () => ({ enabled, autoApply: "OFF" as const }),
    grantFromUnapplied: async (
      _db: unknown,
      args: {
        schoolId: string; studentId: string; paymentId: string;
        amountKobo: number; reference: string;
      },
    ) => {
      calls.push({
        paymentId: args.paymentId,
        amountKobo: args.amountKobo,
        reference: args.reference,
      });
      const existing = db.entries.find((entry) =>
        entry.kind === "GRANT" && entry.reference === args.reference);
      if (existing) {
        return {
          entry: existing,
          balanceKobo: db.entries
            .filter((entry) => entry.studentId === args.studentId)
            .reduce((sum, entry) => sum + entry.amountKobo, 0),
          replayed: true,
        };
      }
      const entry: FakeEntry = {
        id: `entry-${db.entries.length + 1}`,
        schoolId: args.schoolId,
        studentId: args.studentId,
        kind: "GRANT",
        amountKobo: args.amountKobo,
        sourcePaymentId: args.paymentId,
        reference: args.reference,
        reversesEntryId: null,
      };
      db.entries.push(entry);
      for (const row of db.exceptions) {
        const references = [
          `BTX-${args.paymentId}`,
          `PSK-${args.schoolId}-${args.paymentId}`,
          db.payments.find((payment) => payment.id === args.paymentId)
            ?.paystackReference,
        ];
        if (references.includes(row.reference) && row.reviewStatus === "OPEN") {
          row.reviewStatus = "RESOLVED_BY_CREDIT";
          row.unappliedKobo = 0;
        }
      }
      return { entry, balanceKobo: args.amountKobo, replayed: false };
    },
  };
}

describe("student credit backfill plan", () => {
  it("plans grants for BTX, PSK and provider-reference exceptions", async () => {
    const db = new FakeDb();
    seedPayment(db, { id: "payment-1" });
    seedException(db, { reference: "BTX-payment-1" });
    seedPayment(db, {
      id: "payment-2", studentId: "student-b",
      amount: 100_000, allocatedKobo: 0,
    });
    seedException(db, {
      reference: `PSK-${SCHOOL}-payment-2`, reason: "CLOSED_INVOICE",
      invoiceId: "invoice-payment-2", unappliedKobo: 100_000,
    });
    seedPayment(db, {
      id: "payment-3", studentId: "student-c",
      amount: 80_000, allocatedKobo: 50_000, paystackReference: "link-ref-3",
    });
    seedException(db, {
      reference: "link-ref-3", reason: "PAYMENT_LINK_EXPIRED",
      invoiceId: "invoice-payment-3", unappliedKobo: 30_000,
    });
    // Closed and no-surplus exceptions are never examined.
    seedException(db, {
      reference: "BTX-payment-1", reason: "VERIFICATION_MISMATCH",
      unappliedKobo: null,
    });
    seedException(db, {
      reference: "BTX-gone", reviewStatus: "RESOLVED_BY_CREDIT", unappliedKobo: 0,
    });
    // Another school's queue is invisible.
    seedException(db, { reference: "BTX-foreign", schoolId: "school-b" });

    const plan = await planStudentCreditBackfill(db as never, SCHOOL, 100);

    expect(plan.examinedCount).toBe(3);
    expect(plan.truncated).toBe(false);
    expect(plan.skipped).toEqual([]);
    expect(plan.candidateKobo).toBe(220_000);
    // Queue order is oldest-first; same-instant tie-breaking is the
    // database's reference ordering, so compare as a set.
    expect(plan.candidates.map((candidate) => candidate.reference).sort()).toEqual([
      studentCreditBackfillReference("payment-1"),
      studentCreditBackfillReference("payment-2"),
      studentCreditBackfillReference("payment-3"),
    ].sort());
    // A plan is a dry run: nothing written.
    expect(db.entries).toEqual([]);
    expect(db.audits).toEqual([]);
    expect(db.exceptions.every((row) => row.reviewStatus !== "RESOLVED_BY_CREDIT"
      || row.reference === "BTX-gone")).toBe(true);
  });

  it("skips anything it cannot prove, with a reason per row", async () => {
    const db = new FakeDb();
    // No payment behind the reference.
    seedException(db, { reference: "BTX-missing", unappliedKobo: 10_000 });
    // Reversed payment: the money is gone.
    seedPayment(db, { id: "payment-reversed", status: "REVERSED" });
    seedException(db, { reference: "BTX-payment-reversed" });
    // Exception amount no longer matches the payment's remainder.
    seedPayment(db, { id: "payment-mismatch", amount: 100_000, allocatedKobo: 60_000 });
    seedException(db, { reference: "BTX-payment-mismatch" });
    // Two open exceptions claim the same payment.
    seedPayment(db, { id: "payment-dup" });
    seedException(db, { reference: "BTX-payment-dup" });
    seedException(db, {
      reference: `PSK-${SCHOOL}-payment-dup`, reason: "CLOSED_INVOICE",
    });
    // Partial manual grant already consumed part of the remainder and the
    // exception was reduced to match: the rest is still grantable.
    seedPayment(db, { id: "payment-partial" });
    db.entries.push({
      id: "entry-manual", schoolId: SCHOOL, studentId: "student-a",
      kind: "GRANT", amountKobo: 40_000, sourcePaymentId: "payment-partial",
      reference: "manual-grant-1", reversesEntryId: null,
    });
    seedException(db, { reference: "BTX-payment-partial", unappliedKobo: 50_000 });

    const plan = await planStudentCreditBackfill(db as never, SCHOOL, 100);

    expect(plan.candidates.map((candidate) => candidate.paymentId))
      .toEqual(["payment-partial"]);
    expect(plan.candidates[0]?.amountKobo).toBe(50_000);
    // Oldest first, then reference — the plan's queue order.
    expect(plan.skipped.map((row) => [row.exceptionReference, row.reason])).toEqual([
      ["BTX-missing", "PAYMENT_NOT_FOUND"],
      ["BTX-payment-dup", "DUPLICATE_EXCEPTION_FOR_PAYMENT"],
      ["BTX-payment-mismatch", "AMOUNT_MISMATCH"],
      ["BTX-payment-reversed", "PAYMENT_NOT_SUCCESS"],
      [`PSK-${SCHOOL}-payment-dup`, "DUPLICATE_EXCEPTION_FOR_PAYMENT"],
    ]);
    expect(plan.skipped.find((row) => row.reason === "AMOUNT_MISMATCH"))
      .toMatchObject({ availableKobo: 40_000, unappliedKobo: 90_000 });
  });

  it("skips a payment whose backfill grant already exists or was reversed", async () => {
    const db = new FakeDb();
    seedPayment(db, { id: "payment-done", amount: 200_000, allocatedKobo: 20_000 });
    db.entries.push({
      id: "entry-backfill", schoolId: SCHOOL, studentId: "student-a",
      kind: "GRANT", amountKobo: 90_000, sourcePaymentId: "payment-done",
      reference: studentCreditBackfillReference("payment-done"),
      reversesEntryId: null,
    });
    // Exception still open with the post-grant remainder: never re-grant
    // under a fresh reference.
    seedException(db, { reference: "BTX-payment-done" });

    seedPayment(db, { id: "payment-undone" });
    db.entries.push(
      {
        id: "entry-backfill-2", schoolId: SCHOOL, studentId: "student-a",
        kind: "GRANT", amountKobo: 90_000, sourcePaymentId: "payment-undone",
        reference: studentCreditBackfillReference("payment-undone"),
        reversesEntryId: null,
      },
      {
        id: "entry-reversal", schoolId: SCHOOL, studentId: "student-a",
        kind: "REVERSE_GRANT", amountKobo: -90_000,
        sourcePaymentId: "payment-undone", reference: "reverse-1",
        reversesEntryId: "entry-backfill-2",
      },
    );
    seedException(db, { reference: "BTX-payment-undone" });

    const plan = await planStudentCreditBackfill(db as never, SCHOOL, 100);

    expect(plan.candidates).toEqual([]);
    expect(plan.skipped.map((row) => row.reason)).toEqual([
      "BACKFILL_GRANT_EXISTS",
      "BACKFILL_GRANT_REVERSED",
    ]);
  });

  it("bounds the batch by limit and reports truncation", async () => {
    const db = new FakeDb();
    for (const id of ["payment-1", "payment-2", "payment-3"]) {
      seedPayment(db, { id });
      seedException(db, { reference: `BTX-${id}`, invoiceId: `invoice-${id}` });
    }
    const plan = await planStudentCreditBackfill(db as never, SCHOOL, 2);
    expect(plan.examinedCount).toBe(2);
    expect(plan.truncated).toBe(true);
    expect(plan.candidates).toHaveLength(2);
  });
});

describe("student credit backfill apply", () => {
  it("refuses while the student-credit switch is off, granting nothing", async () => {
    const db = new FakeDb();
    seedPayment(db, { id: "payment-1" });
    seedException(db, { reference: "BTX-payment-1" });
    const credit = makeCredit(db, false);

    await expect(applyStudentCreditBackfill(db as never, credit as never, {
      schoolId: SCHOOL, actorUserId: ACTOR, limit: 100,
    })).rejects.toMatchObject({ code: "STUDENT_CREDIT_DISABLED" });
    expect(credit.calls).toEqual([]);
    expect(db.entries).toEqual([]);
    expect(db.audits).toEqual([]);
  });

  it("grants each candidate once, audits the batch, and reruns as a no-op", async () => {
    const db = new FakeDb();
    seedPayment(db, { id: "payment-1" });
    seedException(db, { reference: "BTX-payment-1" });
    seedPayment(db, {
      id: "payment-2", studentId: "student-b",
      amount: 100_000, allocatedKobo: 0,
    });
    seedException(db, {
      reference: `PSK-${SCHOOL}-payment-2`, reason: "CLOSED_INVOICE",
      invoiceId: "invoice-payment-2", unappliedKobo: 100_000,
    });
    const credit = makeCredit(db);

    const result = await applyStudentCreditBackfill(db as never, credit as never, {
      schoolId: SCHOOL, actorUserId: ACTOR, limit: 100,
    });

    expect(result.grantedCount).toBe(2);
    expect(result.replayedCount).toBe(0);
    expect(result.grantedKobo).toBe(190_000);
    expect(credit.calls.map((call) => call.reference)).toEqual([
      studentCreditBackfillReference("payment-1"),
      studentCreditBackfillReference("payment-2"),
    ]);
    expect(db.exceptions.map((row) => row.reviewStatus))
      .toEqual(["RESOLVED_BY_CREDIT", "RESOLVED_BY_CREDIT"]);
    expect(db.audits).toEqual([
      expect.objectContaining({
        action: "student-credit.backfilled",
        entityId: SCHOOL,
        metadata: expect.objectContaining({
          grantedCount: 2, grantedKobo: 190_000, skippedCount: 0,
        }),
      }),
    ]);

    // Idempotent rerun: granted exceptions left the open queue, so there
    // is nothing to grant and no second audit row.
    const rerun = await applyStudentCreditBackfill(db as never, credit as never, {
      schoolId: SCHOOL, actorUserId: ACTOR, limit: 100,
    });
    expect(rerun.plan.examinedCount).toBe(0);
    expect(rerun.grantedCount).toBe(0);
    expect(db.entries).toHaveLength(2);
    expect(db.audits).toHaveLength(1);
  });
});
