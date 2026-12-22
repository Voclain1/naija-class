import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { parseFeatureSwitches, resolveFeature } from "@school-kit/types";

import { invoiceAllocatedTotal } from "./payment-invoice-allocations.js";
import { StudentCreditService, type StudentCreditEntryRow } from "./student-credit.service.js";

// Student credit (docs/modules/student-credit.md) — unit tests against an
// in-memory fake of the tenant transaction. The fake models the two things
// the service's safety rests on and a plain stub would hide:
//
//   * row locks: `SELECT ... FOR UPDATE` on a student/payment/invoice row
//     is a mutex held until the surrounding tx() finishes, so the
//     concurrent-apply test really serialises on the student lock the way
//     Postgres does;
//   * the ledger: entries are append-only rows and balance is their sum.
//
// RLS, the immutability trigger and the CHECKs are database behaviour and
// belong to the integration suite against real Postgres (module doc §
// enablement blockers); cross-tenant invisibility is asserted here at the
// service's schoolId-filter level.

interface FakeStudent { id: string; schoolId: string }
interface FakePayment {
  id: string; schoolId: string; invoiceId: string; studentId: string;
  amount: number; allocatedKobo: number | null; status: string;
}
interface FakeInvoice {
  id: string; schoolId: string; studentId: string; status: string;
  totalDue: number; totalPaid: number; dueDate: Date | null;
}

const heldLocks = new AsyncLocalStorage<Set<() => void>>();

class FakeDb {
  schools = new Map<string, { featureSwitches: Record<string, boolean> }>();
  students: FakeStudent[] = [];
  payments: FakePayment[] = [];
  invoices: FakeInvoice[] = [];
  entries: StudentCreditEntryRow[] = [];
  audits: { action: string; entityId: string | null; metadata: unknown }[] = [];
  private lockQueues = new Map<string, Promise<void>>();

  /** One tenant transaction: locks taken inside are released at the end. */
  async tx<T>(fn: (db: never) => Promise<T>): Promise<T> {
    const releases = new Set<() => void>();
    try {
      return await heldLocks.run(releases, () => fn(this as never));
    } finally {
      for (const release of releases) release();
    }
  }

  private async lock(key: string): Promise<void> {
    const previous = this.lockQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    this.lockQueues.set(key, previous.then(() => mine));
    await previous;
    heldLocks.getStore()?.add(release);
  }

  async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> {
    const sql = strings.join("?");
    if (sql.includes("FROM schools")) {
      const school = this.schools.get(values[0] as string);
      return school ? [{ feature_switches: school.featureSwitches }] : [];
    }
    if (sql.includes("FROM students")) {
      const [schoolId, studentId] = values as string[];
      const student = this.students.find((s) => s.schoolId === schoolId && s.id === studentId);
      if (student && sql.includes("FOR UPDATE")) await this.lock(`student:${studentId}`);
      return student ? [{ id: student.id }] : [];
    }
    if (sql.includes("FROM payments WHERE") && sql.includes("FOR UPDATE")) {
      const [schoolId, paymentId] = values as string[];
      const payment = this.payments.find((p) => p.schoolId === schoolId && p.id === paymentId);
      if (payment) await this.lock(`payment:${paymentId}`);
      return payment ? [{ id: payment.id }] : [];
    }
    if (sql.includes("FROM invoices")) {
      const [schoolId, invoiceId] = values as string[];
      const invoice = this.invoices.find((i) => i.schoolId === schoolId && i.id === invoiceId);
      if (invoice) await this.lock(`invoice:${invoiceId}`);
      return invoice ? [{ id: invoice.id }] : [];
    }
    if (sql.includes("student_credit_entries")) {
      // invoiceAllocatedTotal: values are schoolId, invoiceId, through ×2,
      // schoolId, invoiceId, through ×2.
      const [schoolId, invoiceId] = values as string[];
      const paymentsTotal = this.payments
        .filter((p) => p.schoolId === schoolId && p.invoiceId === invoiceId && p.status === "SUCCESS")
        .reduce((sum, p) => sum + (p.allocatedKobo ?? p.amount), 0);
      const creditTotal = this.entries
        .filter((e) => e.schoolId === schoolId && e.targetInvoiceId === invoiceId && ["APPLY", "REVERSE_APPLY"].includes(e.kind))
        .reduce((sum, e) => sum + e.amountKobo, 0);
      return [{ total: BigInt(paymentsTotal - creditTotal) }];
    }
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }

  studentCreditEntry = {
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      this.entries.find((e) => Object.entries(where).every(([k, v]) => e[k as keyof StudentCreditEntryRow] === v)) ?? null,
    create: async ({ data }: { data: Omit<StudentCreditEntryRow, "id" | "createdAt"> }) => {
      const row: StudentCreditEntryRow = { ...data, id: randomUUID(), createdAt: new Date() };
      this.entries.push(row);
      return row;
    },
    aggregate: async ({ where }: { where: Record<string, unknown> }) => {
      const sum = this.entries
        .filter((e) => Object.entries(where).every(([k, v]) => {
          if (k === "kind") return (v as { in: string[] }).in.includes(e.kind);
          return e[k as keyof StudentCreditEntryRow] === v;
        }))
        .reduce((total, e) => total + e.amountKobo, 0);
      return { _sum: { amountKobo: sum } };
    },
  };

  payment = {
    findFirst: async ({ where }: { where: { id: string; schoolId: string } }) =>
      this.payments.find((p) => p.id === where.id && p.schoolId === where.schoolId) ?? null,
  };

  invoice = {
    findFirst: async ({ where }: { where: { id: string; schoolId: string } }) =>
      this.invoices.find((i) => i.id === where.id && i.schoolId === where.schoolId) ?? null,
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeInvoice> }) => {
      const invoice = this.invoices.find((i) => i.id === where.id)!;
      Object.assign(invoice, data);
      return invoice;
    },
  };

  auditLog = {
    create: async ({ data }: { data: { action: string; entityId: string | null; metadata: unknown } }) => {
      this.audits.push(data);
      return data;
    },
  };
}

const SCHOOL = "school-a";
const OTHER_SCHOOL = "school-b";
const ACTOR = "user-bursar";

function makeService(db: FakeDb, featureOn = true): StudentCreditService {
  db.schools.set(SCHOOL, { featureSwitches: featureOn ? { "student-credit": true } : {} });
  db.schools.set(OTHER_SCHOOL, { featureSwitches: { "student-credit": true } });
  const features = {
    isOnFromStored: (key: "student-credit", raw: unknown) =>
      resolveFeature({ platformDisabled: false, schoolValue: parseFeatureSwitches(raw)[key] }),
  };
  const paymentPlan = { recomputeInstallmentsPaid: async () => undefined };
  return new StudentCreditService(features as never, paymentPlan as never);
}

function seed(db: FakeDb) {
  const studentA = { id: "student-a", schoolId: SCHOOL };
  const studentB = { id: "student-b", schoolId: SCHOOL };
  const foreignStudent = { id: "student-foreign", schoolId: OTHER_SCHOOL };
  db.students.push(studentA, studentB, foreignStudent);
  // A dead invoice the overpayment landed on, and the live invoice credit
  // will be applied to.
  const deadInvoice: FakeInvoice = {
    id: "invoice-dead", schoolId: SCHOOL, studentId: studentA.id,
    status: "CANCELLED", totalDue: 100_000, totalPaid: 60_000, dueDate: null,
  };
  const liveInvoice: FakeInvoice = {
    id: "invoice-live", schoolId: SCHOOL, studentId: studentA.id,
    status: "ISSUED", totalDue: 100_000, totalPaid: 0, dueDate: null,
  };
  db.invoices.push(deadInvoice, liveInvoice);
  // ₦1,500 paid, ₦600 allocated to the dead invoice, ₦900 unapplied.
  const payment: FakePayment = {
    id: "payment-1", schoolId: SCHOOL, invoiceId: deadInvoice.id, studentId: studentA.id,
    amount: 150_000, allocatedKobo: 60_000, status: "SUCCESS",
  };
  db.payments.push(payment);
  return { studentA, studentB, foreignStudent, deadInvoice, liveInvoice, payment };
}

const grantArgs = (over: Record<string, unknown> = {}) => ({
  schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
  paymentId: "payment-1", amountKobo: 90_000, reference: "grant-1", ...over,
});

describe("StudentCreditService", () => {
  it("grants credit from unapplied funds and reports the balance", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    const result = await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    expect(result.replayed).toBe(false);
    expect(result.entry).toMatchObject({ kind: "GRANT", amountKobo: 90_000, sourcePaymentId: "payment-1" });
    expect(result.balanceKobo).toBe(90_000);
    expect(await db.tx((tx) => svc.balance(tx, SCHOOL, "student-a"))).toBe(90_000);
    expect(db.audits.map((a) => a.action)).toEqual(["student-credit.granted"]);
    // The payment row is untouched: allocatedKobo still means invoice-applied.
    expect(db.payments[0]!.allocatedKobo).toBe(60_000);
  });

  it("double-grant with the same reference replays; a different shape conflicts", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    const first = await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    const replay = await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    expect(replay.replayed).toBe(true);
    expect(replay.entry.id).toBe(first.entry.id);
    expect(db.entries).toHaveLength(1);
    await expect(db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ amountKobo: 10_000 }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_REFERENCE_REUSED" });
  });

  it("refuses to grant more than the payment's remaining unapplied funds", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    await expect(db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ amountKobo: 90_001 }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_INSUFFICIENT_UNAPPLIED" });
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ amountKobo: 50_000 })));
    // Cumulative: only ₦400 of the ₦900 remainder is left.
    await expect(db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ amountKobo: 40_001, reference: "grant-2" }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_INSUFFICIENT_UNAPPLIED" });
    const second = await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ amountKobo: 40_000, reference: "grant-2" })));
    expect(second.balanceKobo).toBe(90_000);
  });

  it("applies partial credit and recomputes the invoice", async () => {
    const db = new FakeDb(); const { liveInvoice } = seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    const applied = await db.tx((tx) => svc.applyToInvoice(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: liveInvoice.id, amountKobo: 40_000, reference: "apply-1",
    }));
    expect(applied).toMatchObject({ appliedKobo: 40_000, balanceKobo: 50_000, invoiceTotalPaid: 40_000, invoiceStatus: "PARTIALLY_PAID" });
    expect(liveInvoice).toMatchObject({ totalPaid: 40_000, status: "PARTIALLY_PAID" });
    expect(db.audits.map((a) => a.action)).toContain("invoice.payment-applied");
    // Omitting the amount applies min(balance, outstanding): ₦500 of ₦600 owed.
    const rest = await db.tx((tx) => svc.applyToInvoice(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: liveInvoice.id, reference: "apply-2",
    }));
    expect(rest).toMatchObject({ appliedKobo: 50_000, balanceKobo: 0, invoiceTotalPaid: 90_000 });
  });

  it("double-apply with the same reference replays once", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    const args = {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: "invoice-live", amountKobo: 90_000, reference: "apply-1",
    };
    const first = await db.tx((tx) => svc.applyToInvoice(tx, args));
    const replay = await db.tx((tx) => svc.applyToInvoice(tx, args));
    expect(replay.replayed).toBe(true);
    expect(replay.entry.id).toBe(first.entry.id);
    expect(db.entries.filter((e) => e.kind === "APPLY")).toHaveLength(1);
    expect(replay.balanceKobo).toBe(0);
  });

  it("concurrent applies cannot overdraw the balance", async () => {
    const db = new FakeDb(); const { liveInvoice } = seed(db);
    liveInvoice.totalDue = 1_000_000;
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs())); // ₦900 credit
    const attempt = (reference: string) => db.tx((tx) => svc.applyToInvoice(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: liveInvoice.id, amountKobo: 80_000, reference,
    }));
    const results = await Promise.allSettled([attempt("apply-a"), attempt("apply-b")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "STUDENT_CREDIT_INSUFFICIENT_BALANCE" });
    expect(await db.tx((tx) => svc.balance(tx, SCHOOL, "student-a"))).toBe(10_000);
  });

  it("flag off: no new grant/apply/reallocation, but balance and reversal still work", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db, true);
    const grant = await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    db.schools.set(SCHOOL, { featureSwitches: {} }); // operator turns it off
    await expect(db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ reference: "grant-2", amountKobo: 1 }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_DISABLED" });
    await expect(db.tx((tx) => svc.applyToInvoice(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: "invoice-live", amountKobo: 1_000, reference: "apply-1",
    }))).rejects.toMatchObject({ code: "STUDENT_CREDIT_DISABLED" });
    expect(await db.tx((tx) => svc.balance(tx, SCHOOL, "student-a"))).toBe(90_000);
    const reversed = await db.tx((tx) => svc.reverseEntry(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, entryId: grant.entry.id, reference: "reverse-1",
    }));
    expect(reversed.balanceKobo).toBe(0);
  });

  it("cross-tenant rows are invisible", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    const grant = await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    await expect(db.tx((tx) => svc.balance(tx, SCHOOL, "student-foreign")))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ schoolId: OTHER_SCHOOL, reference: "grant-x" }))))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(db.tx((tx) => svc.reverseEntry(tx, {
      schoolId: OTHER_SCHOOL, actorUserId: ACTOR, entryId: grant.entry.id, reference: "reverse-x",
    }))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(db.entries).toHaveLength(1);
  });

  it("reversing an application restores balance and invoice total; twice is refused", async () => {
    const db = new FakeDb(); const { liveInvoice } = seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    const applied = await db.tx((tx) => svc.applyToInvoice(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: liveInvoice.id, amountKobo: 90_000, reference: "apply-1",
    }));
    expect(liveInvoice.totalPaid).toBe(90_000);
    const reversed = await db.tx((tx) => svc.reverseEntry(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, entryId: applied.entry.id, reference: "reverse-1",
    }));
    expect(reversed.entry).toMatchObject({ kind: "REVERSE_APPLY", amountKobo: 90_000 });
    expect(reversed.balanceKobo).toBe(90_000);
    expect(liveInvoice).toMatchObject({ totalPaid: 0, status: "ISSUED" });
    await expect(db.tx((tx) => svc.reverseEntry(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, entryId: applied.entry.id, reference: "reverse-2",
    }))).rejects.toMatchObject({ code: "STUDENT_CREDIT_ALREADY_REVERSED" });
    // invoiceAllocatedTotal nets APPLY + REVERSE_APPLY to zero.
    expect(await invoiceAllocatedTotal(db as never, SCHOOL, liveInvoice.id)).toBe(0);
  });

  it("a spent grant cannot be reversed", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    const grant = await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    await db.tx((tx) => svc.applyToInvoice(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: "invoice-live", amountKobo: 90_000, reference: "apply-1",
    }));
    await expect(db.tx((tx) => svc.reverseEntry(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, entryId: grant.entry.id, reference: "reverse-1",
    }))).rejects.toMatchObject({ code: "STUDENT_CREDIT_ALREADY_SPENT" });
  });

  it("wrong-account reallocation is a dual entry that nets to zero", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    const args = {
      schoolId: SCHOOL, actorUserId: ACTOR, sourceStudentId: "student-a",
      targetStudentId: "student-b", amountKobo: 90_000, reference: "wrong-account:1",
      authorisation: { authorisedBy: "user-owner", reason: "Parent paid for the wrong child", evidenceNote: "Transfer receipt ref TRF-123" },
    };
    const moved = await db.tx((tx) => svc.reallocateWrongAccount(tx, args));
    expect(moved.outEntry.amountKobo + moved.inEntry.amountKobo).toBe(0);
    expect(moved).toMatchObject({ sourceBalanceKobo: 0, targetBalanceKobo: 90_000, replayed: false });
    const replay = await db.tx((tx) => svc.reallocateWrongAccount(tx, args));
    expect(replay.replayed).toBe(true);
    expect(db.entries.filter((e) => e.kind.startsWith("WRONG_ACCOUNT"))).toHaveLength(2);
    expect(db.audits.map((a) => a.action)).toEqual(expect.arrayContaining([
      "student-credit.wrong-account-out", "student-credit.wrong-account-in",
    ]));
  });

  it("wrong-account from unapplied payment funds grants the shortfall first", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    const moved = await db.tx((tx) => svc.reallocateWrongAccount(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, sourceStudentId: "student-a",
      targetStudentId: "student-b", amountKobo: 90_000, reference: "wrong-account:2",
      sourcePaymentId: "payment-1",
      authorisation: { authorisedBy: "user-owner", reason: "Wrong admission number", evidenceNote: "Receipt RCP-1" },
    }));
    expect(moved.grantEntry).toMatchObject({ kind: "GRANT", amountKobo: 90_000 });
    expect(moved).toMatchObject({ sourceBalanceKobo: 0, targetBalanceKobo: 90_000 });
    // The payment's unapplied remainder is now consumed: no second grant.
    await expect(db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ amountKobo: 1, reference: "grant-after" }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_INSUFFICIENT_UNAPPLIED" });
  });

  it("wrong-account without authorisation is refused", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    await expect(db.tx((tx) => svc.reallocateWrongAccount(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, sourceStudentId: "student-a",
      targetStudentId: "student-b", amountKobo: 1_000, reference: "wrong-account:3",
      authorisation: { authorisedBy: "", reason: "", evidenceNote: "" },
    }))).rejects.toMatchObject({ code: "STUDENT_CREDIT_AUTHORISATION_REQUIRED" });
    expect(db.entries).toHaveLength(0);
  });
});
