import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  ALL_PERMISSIONS, PHASE_3_BURSAR_PERMISSIONS, parseFeatureSwitches, resolveFeature,
} from "@school-kit/types";
import { SYSTEM_ROLE_SEEDS } from "@school-kit/db";

import { InvoiceGenerationService } from "../invoices/invoice-generation.service.js";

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
  id: string; schoolId: string; invoiceId: string | null; purpose?: string; studentId: string;
  amount: number; allocatedKobo: number | null; status: string;
  paystackReference?: string | null;
}
interface FakeException {
  schoolId: string; reference: string; reviewStatus: string;
  unappliedKobo: number | null; reviewedAt: Date | null;
}
interface FakeInvoice {
  id: string; schoolId: string; studentId: string; status: string;
  totalDue: number; totalPaid: number; dueDate: Date | null;
}

const heldLocks = new AsyncLocalStorage<{ releases: Set<() => void>; keys: Set<string> }>();

class FakeDb {
  schools = new Map<string, { featureSwitches: Record<string, unknown>; autoApply?: string; paymentPreference?: string }>();
  exceptions: FakeException[] = [];
  students: FakeStudent[] = [];
  payments: FakePayment[] = [];
  invoices: FakeInvoice[] = [];
  entries: StudentCreditEntryRow[] = [];
  audits: { action: string; entityId: string | null; metadata: unknown }[] = [];
  private lockQueues = new Map<string, Promise<void>>();

  /** One tenant transaction: locks taken inside are released at the end. */
  async tx<T>(fn: (db: never) => Promise<T>): Promise<T> {
    const held = { releases: new Set<() => void>(), keys: new Set<string>() };
    try {
      return await heldLocks.run(held, () => fn(this as never));
    } finally {
      for (const release of held.releases) release();
    }
  }

  private async lock(key: string): Promise<void> {
    // Row locks are re-entrant within one Postgres transaction.
    const held = heldLocks.getStore();
    if (held?.keys.has(key)) return;
    const previous = this.lockQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    this.lockQueues.set(key, previous.then(() => mine));
    await previous;
    held?.releases.add(release);
    held?.keys.add(key);
  }

  async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> {
    const sql = strings.join("?");
    if (sql.includes("FROM schools")) {
      const school = this.schools.get(values[0] as string);
      return school
        ? [{ feature_switches: school.featureSwitches, student_credit_auto_apply: school.autoApply ?? "OFF", student_wallet_payment_preference: school.paymentPreference ?? "INVOICE_FIRST" }]
        : [];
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

  private entryMatches(e: StudentCreditEntryRow, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === "object" && "in" in (v as Record<string, unknown>)) {
        return ((v as { in: unknown[] }).in).includes(e[k as keyof StudentCreditEntryRow]);
      }
      return e[k as keyof StudentCreditEntryRow] === v;
    });
  }

  studentCreditEntry = {
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      this.entries.find((e) => this.entryMatches(e, where)) ?? null,
    findMany: async ({ where, orderBy, take }: {
      where: Record<string, unknown>;
      orderBy?: Record<string, string>[];
      take?: number;
    }) => {
      const rows = this.entries.filter((e) => this.entryMatches(e, where));
      if (orderBy?.some((o) => o.createdAt === "desc")) {
        rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
      } else {
        rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
      }
      return take ? rows.slice(0, take) : rows;
    },
    create: async ({ data }: { data: Omit<StudentCreditEntryRow, "id" | "createdAt"> }) => {
      const row: StudentCreditEntryRow = { ...data, id: randomUUID(), createdAt: new Date() };
      this.entries.push(row);
      return row;
    },
    aggregate: async ({ where }: { where: Record<string, unknown> }) => {
      const sum = this.entries
        .filter((e) => this.entryMatches(e, where))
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
    findMany: async ({ where }: { where: { schoolId: string; studentId: string; status: { in: string[] } } }) =>
      this.invoices
        .filter((i) => i.schoolId === where.schoolId && i.studentId === where.studentId && where.status.in.includes(i.status))
        .sort((a, b) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity) || a.id.localeCompare(b.id))
        .map((i) => ({ ...i, dueDate: i.dueDate })),
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeInvoice> }) => {
      const invoice = this.invoices.find((i) => i.id === where.id)!;
      Object.assign(invoice, data);
      return invoice;
    },
  };

  paystackPaymentException = {
    updateMany: async ({ where, data }: {
      where: {
        schoolId: string; reference: { in: string[] };
        reviewStatus?: string | { in: string[] }; unappliedKobo?: { not: null };
      };
      data: Partial<FakeException>;
    }) => {
      let count = 0;
      for (const row of this.exceptions) {
        if (row.schoolId !== where.schoolId || !where.reference.in.includes(row.reference)) continue;
        if (where.reviewStatus !== undefined) {
          const allowed = typeof where.reviewStatus === "string" ? [where.reviewStatus] : where.reviewStatus.in;
          if (!allowed.includes(row.reviewStatus)) continue;
        }
        if (where.unappliedKobo && row.unappliedKobo === null) continue;
        Object.assign(row, data);
        count += 1;
      }
      return { count };
    },
  };

  school = {
    update: async ({ where, data }: { where: { id: string }; data: {
      featureSwitches?: Record<string, unknown>;
      studentCreditAutoApply?: string;
      studentWalletPaymentPreference?: string;
    } }) => {
      const school = this.schools.get(where.id)!;
      if (data.featureSwitches) school.featureSwitches = data.featureSwitches;
      if (data.studentCreditAutoApply) school.autoApply = data.studentCreditAutoApply;
      if (data.studentWalletPaymentPreference) school.paymentPreference = data.studentWalletPaymentPreference;
      return school;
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
    isPlatformDisabled: () => false,
    invalidate: () => undefined,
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

describe("StudentCreditService Phase B", () => {
  it("excess grant closes the reconciliation exception; reversing reopens it", async () => {
    const db = new FakeDb(); seed(db);
    db.exceptions.push({
      schoolId: SCHOOL, reference: `PSK-${SCHOOL}-payment-1`,
      reviewStatus: "OPEN", unappliedKobo: 90_000, reviewedAt: null,
    });
    const svc = makeService(db);
    const grant = await db.tx(async (tx) => {
      expect(await svc.prepareExcess(tx, SCHOOL, "student-a")).toBe(true);
      return svc.grantExcessIfEnabled(tx, {
        schoolId: SCHOOL, studentId: "student-a", paymentId: "payment-1",
        amountKobo: 90_000, actorUserId: null,
      });
    });
    expect(grant).toMatchObject({ balanceKobo: 90_000, replayed: false });
    expect(grant!.entry.reference).toBe("credit-grant:payment-1");
    expect(db.exceptions[0]).toMatchObject({ reviewStatus: "RESOLVED_BY_CREDIT", unappliedKobo: 0 });
    // Webhook replay grants once.
    const replay = await db.tx((tx) => svc.grantExcessIfEnabled(tx, {
      schoolId: SCHOOL, studentId: "student-a", paymentId: "payment-1",
      amountKobo: 90_000, actorUserId: null,
    }));
    expect(replay!.replayed).toBe(true);
    expect(db.entries).toHaveLength(1);

    await db.tx((tx) => svc.reverseEntry(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, entryId: grant!.entry.id, reference: "reverse-grant-1",
    }));
    expect(db.exceptions[0]).toMatchObject({ reviewStatus: "OPEN", unappliedKobo: 90_000 });
  });

  it("partial grant reduces the exception's unapplied amount", async () => {
    const db = new FakeDb(); seed(db);
    db.exceptions.push({
      schoolId: SCHOOL, reference: "BTX-payment-1",
      reviewStatus: "OPEN", unappliedKobo: 90_000, reviewedAt: null,
    });
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs({ amountKobo: 40_000 })));
    expect(db.exceptions[0]).toMatchObject({ reviewStatus: "OPEN", unappliedKobo: 50_000 });
  });

  it("flag off: excess hook is a no-op and the exception stays open", async () => {
    const db = new FakeDb(); seed(db);
    db.exceptions.push({
      schoolId: SCHOOL, reference: `PSK-${SCHOOL}-payment-1`,
      reviewStatus: "OPEN", unappliedKobo: 90_000, reviewedAt: null,
    });
    const svc = makeService(db, false);
    const result = await db.tx(async (tx) => {
      expect(await svc.prepareExcess(tx, SCHOOL, "student-a")).toBe(false);
      return svc.grantExcessIfEnabled(tx, {
        schoolId: SCHOOL, studentId: "student-a", paymentId: "payment-1",
        amountKobo: 90_000, actorUserId: null,
      });
    });
    expect(result).toBeNull();
    expect(db.entries).toHaveLength(0);
    expect(db.exceptions[0]).toMatchObject({ reviewStatus: "OPEN", unappliedKobo: 90_000 });
  });

  it("manual grant, adjust and refund-out are reasoned, capped and idempotent", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    const args = {
      schoolId: SCHOOL, actorUserId: "user-owner", studentId: "student-a",
      amountKobo: 50_000, reference: "manual-1", reason: "Goodwill after billing error",
    };
    const granted = await db.tx((tx) => svc.manualGrant(tx, args));
    expect(granted).toMatchObject({ balanceKobo: 50_000, replayed: false });
    expect((await db.tx((tx) => svc.manualGrant(tx, args))).replayed).toBe(true);
    await expect(db.tx((tx) => svc.manualGrant(tx, { ...args, reference: "manual-2", reason: " " })))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_REASON_REQUIRED" });
    const adjusted = await db.tx((tx) => svc.manualAdjust(tx, {
      ...args, amountKobo: -20_000, reference: "adjust-1", reason: "Correction",
    }));
    expect(adjusted.balanceKobo).toBe(30_000);
    await expect(db.tx((tx) => svc.manualAdjust(tx, {
      ...args, amountKobo: -30_001, reference: "adjust-2", reason: "Too much",
    }))).rejects.toMatchObject({ code: "STUDENT_CREDIT_INSUFFICIENT_BALANCE" });
    await expect(db.tx((tx) => svc.refundOut(tx, {
      ...args, amountKobo: 30_001, reference: "refund-out-1", reason: "Parent leaving",
    }))).rejects.toMatchObject({ code: "STUDENT_CREDIT_INSUFFICIENT_BALANCE" });
    // Refund-out still works with the switch off (never strand credit).
    db.schools.set(SCHOOL, { featureSwitches: {} });
    const out = await db.tx((tx) => svc.refundOut(tx, {
      ...args, amountKobo: 30_000, reference: "refund-out-1", reason: "Parent leaving",
    }));
    expect(out).toMatchObject({ balanceKobo: 0 });
    expect(out.entry.kind).toBe("REFUND_OUT");
  });

  it("refund after grant reverses the grant", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    const result = await db.tx((tx) => svc.reverseCreditForPaymentRefund(tx, {
      schoolId: SCHOOL, paymentId: "payment-1", actorUserId: "user-owner",
    }));
    expect(result).toEqual({ grantKobo: 90_000, reversedApplies: 0 });
    expect(await db.tx((tx) => svc.balance(tx, SCHOOL, "student-a"))).toBe(0);
    expect(db.entries.map((e) => e.kind)).toEqual(["GRANT", "REVERSE_GRANT"]);
  });

  it("refund after apply reverses the application, then the grant", async () => {
    const db = new FakeDb(); const { liveInvoice } = seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    await db.tx((tx) => svc.applyToInvoice(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: liveInvoice.id, amountKobo: 90_000, reference: "apply-1",
    }));
    expect(liveInvoice).toMatchObject({ totalPaid: 90_000, status: "PARTIALLY_PAID" });
    const result = await db.tx((tx) => svc.reverseCreditForPaymentRefund(tx, {
      schoolId: SCHOOL, paymentId: "payment-1", actorUserId: "user-owner",
    }));
    expect(result).toEqual({ grantKobo: 90_000, reversedApplies: 1 });
    expect(liveInvoice).toMatchObject({ totalPaid: 0, status: "ISSUED" });
    expect(await db.tx((tx) => svc.balance(tx, SCHOOL, "student-a"))).toBe(0);
  });

  it("refund after the credit was paid out blocks and writes nothing", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    await db.tx((tx) => svc.refundOut(tx, {
      schoolId: SCHOOL, actorUserId: "user-owner", studentId: "student-a",
      amountKobo: 90_000, reference: "refund-out-1", reason: "Paid back to parent",
    }));
    await expect(db.tx((tx) => svc.reverseCreditForPaymentRefund(tx, {
      schoolId: SCHOOL, paymentId: "payment-1", actorUserId: "user-owner",
    }))).rejects.toMatchObject({ code: "STUDENT_CREDIT_REFUND_BLOCKED" });
    expect(db.entries.map((e) => e.kind)).toEqual(["GRANT", "REFUND_OUT"]);
  });

  it("refund after a wrong-account move blocks for manual review", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.reallocateWrongAccount(tx, {
      schoolId: SCHOOL, actorUserId: "user-owner", sourceStudentId: "student-a",
      targetStudentId: "student-b", amountKobo: 90_000, reference: "wrong-account:refund",
      sourcePaymentId: "payment-1",
      authorisation: { authorisedBy: "user-owner", reason: "Wrong child", evidenceNote: "Receipt RCP-9" },
    }));
    await expect(db.tx((tx) => svc.reverseCreditForPaymentRefund(tx, {
      schoolId: SCHOOL, paymentId: "payment-1", actorUserId: "user-owner",
    }))).rejects.toMatchObject({ code: "STUDENT_CREDIT_REFUND_BLOCKED" });
  });

  it("wallet is off by default; owner config turns it on, sets preference, preserves other switches and audits", async () => {
    const db = new FakeDb(); seed(db);
    const svc = makeService(db, false);
    db.schools.get(SCHOOL)!.featureSwitches = { "assistant-help": true, "future-key": "keep" };
    expect(await db.tx((tx) => svc.config(tx, SCHOOL))).toEqual({
      enabled: false, schoolEnabled: false, platformDisabled: false,
      paymentPreference: "INVOICE_FIRST", autoApply: "OFF",
    });
    const saved = await db.tx((tx) => svc.setConfig(tx, {
      schoolId: SCHOOL, actorUserId: "user-owner",
      enabled: true, paymentPreference: "PARENT_CHOOSES", autoApply: "OLDEST_ARREARS_FIRST",
    }));
    expect(saved).toEqual({
      enabled: true, schoolEnabled: true, platformDisabled: false,
      paymentPreference: "PARENT_CHOOSES", autoApply: "OLDEST_ARREARS_FIRST",
    });
    expect(db.schools.get(SCHOOL)!.featureSwitches).toEqual({
      "assistant-help": true, "future-key": "keep", "student-credit": true,
    });
    expect(db.audits.at(-1)).toMatchObject({
      action: "student-wallet.config",
      metadata: {
        enabled: true, previousEnabled: false,
        paymentPreference: "PARENT_CHOOSES", previousPaymentPreference: "INVOICE_FIRST",
      },
    });
    const off = await db.tx((tx) => svc.setConfig(tx, {
      schoolId: SCHOOL, actorUserId: "user-admin", enabled: false,
    }));
    expect(off.enabled).toBe(false);
    expect(off.paymentPreference).toBe("PARENT_CHOOSES");
  });

  it("auto-apply OFF is a no-op; ON_INVOICE_ISSUE applies partially", async () => {
    const db = new FakeDb(); const { liveInvoice } = seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    const issueArgs = {
      schoolId: SCHOOL, studentId: "student-a", invoiceId: liveInvoice.id, actorUserId: ACTOR,
    };
    expect(await db.tx((tx) => svc.autoApplyOnInvoiceIssue(tx, issueArgs))).toBe(0);
    expect(liveInvoice.totalPaid).toBe(0);
    await db.tx((tx) => svc.setAutoApply(tx, {
      schoolId: SCHOOL, actorUserId: "user-owner", autoApply: "ON_INVOICE_ISSUE",
    }));
    expect(await db.tx((tx) => svc.config(tx, SCHOOL))).toEqual({
      enabled: true, schoolEnabled: true, platformDisabled: false,
      paymentPreference: "INVOICE_FIRST", autoApply: "ON_INVOICE_ISSUE",
    });
    liveInvoice.totalDue = 40_000;
    expect(await db.tx((tx) => svc.autoApplyOnInvoiceIssue(tx, issueArgs))).toBe(40_000);
    expect(liveInvoice).toMatchObject({ totalPaid: 40_000, status: "PAID" });
    expect(await db.tx((tx) => svc.balance(tx, SCHOOL, "student-a"))).toBe(50_000);
  });

  it("OLDEST_ARREARS_FIRST pays the oldest due invoice before the new one", async () => {
    const db = new FakeDb(); const { liveInvoice } = seed(db);
    const arrears: FakeInvoice = {
      id: "invoice-arrears", schoolId: SCHOOL, studentId: "student-a",
      status: "OVERDUE", totalDue: 60_000, totalPaid: 0, dueDate: new Date("2026-09-01"),
    };
    liveInvoice.dueDate = new Date("2027-01-15");
    db.invoices.push(arrears);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs())); // ₦900
    await db.tx((tx) => svc.setAutoApply(tx, {
      schoolId: SCHOOL, actorUserId: "user-owner", autoApply: "OLDEST_ARREARS_FIRST",
    }));
    const applied = await db.tx((tx) => svc.autoApplyOnInvoiceIssue(tx, {
      schoolId: SCHOOL, studentId: "student-a", invoiceId: liveInvoice.id, actorUserId: ACTOR,
    }));
    expect(applied).toBe(90_000);
    expect(arrears).toMatchObject({ totalPaid: 60_000, status: "PAID" });
    expect(liveInvoice).toMatchObject({ totalPaid: 30_000, status: "PARTIALLY_PAID" });
    expect(db.entries.filter((e) => e.kind === "APPLY").map((e) => e.targetInvoiceId))
      .toEqual(["invoice-arrears", "invoice-live"]);
  });

  it("cancel is blocked while credit is applied, and allowed after reversal", async () => {
    const db = new FakeDb(); const { liveInvoice } = seed(db);
    const svc = makeService(db);
    await db.tx((tx) => svc.grantFromUnapplied(tx, grantArgs()));
    const applied = await db.tx((tx) => svc.applyToInvoice(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, studentId: "student-a",
      invoiceId: liveInvoice.id, amountKobo: 10_000, reference: "apply-cancel",
    }));
    // The cancel guard reads the ledger under the invoice lock; model just
    // the rows it touches. totalPaid is stale-zero on purpose: the ledger,
    // not the cached column, is ground truth.
    liveInvoice.totalPaid = 0;
    liveInvoice.status = "ISSUED";
    const cancelDb = {
      $queryRaw: async () => [{ id: liveInvoice.id }],
      invoice: {
        findFirst: async () => ({ ...liveInvoice }),
        update: async ({ data }: { data: Partial<FakeInvoice> }) => Object.assign(liveInvoice, data),
      },
      payment: { count: async () => 0 },
      studentCreditEntry: db.studentCreditEntry,
      auditLog: db.auditLog,
      bankTransferCheckout: { updateMany: async () => ({ count: 0 }) },
      installmentRequest: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    };
    const invoices = new InvoiceGenerationService(undefined, {
      releaseFromInvoice: async () => undefined,
    } as never);
    await expect(invoices.cancelInTransaction(cancelDb as never, {
      schoolId: SCHOOL, userId: ACTOR, ipAddress: null,
    }, liveInvoice.id)).rejects.toMatchObject({ code: "INVOICE_HAS_CREDIT_APPLIED" });
    expect(liveInvoice.status).toBe("ISSUED");

    await db.tx((tx) => svc.reverseEntry(tx, {
      schoolId: SCHOOL, actorUserId: ACTOR, entryId: applied.entry.id, reference: "reverse-cancel",
    }));
    liveInvoice.totalPaid = 0;
    liveInvoice.status = "ISSUED";
    await invoices.cancelInTransaction(cancelDb as never, {
      schoolId: SCHOOL, userId: ACTOR, ipAddress: null,
    }, liveInvoice.id);
    expect(liveInvoice.status).toBe("CANCELLED");
    expect(await db.tx((tx) => svc.balance(tx, SCHOOL, "student-a"))).toBe(90_000);
  });

  it("student-credit.adjust is owner/admin/bursar by default, never teacher/principal", () => {
    // Voclain, 2026-12-23: bursar has almost the same finance privileges
    // as the owner by default; an owner/admin can switch adjust off for
    // the bursar role/person in finance visibility (asserted in
    // finance-visibility.spec.ts + permissions.guard.spec.ts).
    expect(ALL_PERMISSIONS).toContain("student-credit.adjust");
    expect(PHASE_3_BURSAR_PERMISSIONS).toContain("student-credit.adjust");
    const admin = SYSTEM_ROLE_SEEDS.find((role) => role.key === "admin")!;
    const bursar = SYSTEM_ROLE_SEEDS.find((role) => role.key === "bursar")!;
    const owner = SYSTEM_ROLE_SEEDS.find((role) => role.key === "owner")!;
    expect(owner.permissions).toEqual(["*"]);
    expect(admin.permissions).toContain("student-credit.adjust");
    expect(bursar.permissions).toContain("student-credit.adjust");
    for (const key of ["teacher", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]) {
      const role = SYSTEM_ROLE_SEEDS.find((r) => r.key === key)!;
      expect(role.permissions, key).not.toContain("student-credit.adjust");
    }
    // Routine grant/apply ride payment.record, which the bursar holds.
    expect(bursar.permissions).toContain("payment.record");
  });
});

describe("StudentCreditService wallet top-up", () => {
  function seedWallet(db: FakeDb) {
    seed(db);
    const topUp: FakePayment = {
      id: "payment-wallet", schoolId: SCHOOL, invoiceId: null, purpose: "WALLET",
      studentId: "student-a", amount: 250_000, allocatedKobo: 0, status: "SUCCESS",
    };
    db.payments.push(topUp);
    return topUp;
  }
  const walletArgs = (over: Record<string, unknown> = {}) => ({
    schoolId: SCHOOL, actorUserId: null, studentId: "student-a",
    paymentId: "payment-wallet", amountKobo: 250_000, ...over,
  });

  it("grants a verified top-up in full with the wallet-topup reference", async () => {
    const db = new FakeDb(); seedWallet(db);
    const svc = makeService(db);
    const result = await db.tx((tx) => svc.grantWalletTopUp(tx, walletArgs()));
    expect(result.replayed).toBe(false);
    expect(result.entry).toMatchObject({
      kind: "GRANT", amountKobo: 250_000, sourcePaymentId: "payment-wallet",
      sourceInvoiceId: null, reference: "wallet-topup:payment-wallet",
      reason: "Parent wallet top-up",
    });
    expect(result.balanceKobo).toBe(250_000);
    expect(db.audits.map((a) => a.action)).toEqual(["student-credit.granted"]);
  });

  it("replay grants once; a different amount conflicts", async () => {
    const db = new FakeDb(); seedWallet(db);
    const svc = makeService(db);
    const first = await db.tx((tx) => svc.grantWalletTopUp(tx, walletArgs()));
    const replay = await db.tx((tx) => svc.grantWalletTopUp(tx, walletArgs()));
    expect(replay.replayed).toBe(true);
    expect(replay.entry.id).toBe(first.entry.id);
    expect(db.entries).toHaveLength(1);
    await expect(db.tx((tx) => svc.grantWalletTopUp(tx, walletArgs({ amountKobo: 100_000 }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_REFERENCE_REUSED" });
  });

  it("still grants when the switch was turned off after initiation", async () => {
    const db = new FakeDb(); seedWallet(db);
    const svc = makeService(db, false);
    const result = await db.tx((tx) => svc.grantWalletTopUp(tx, walletArgs()));
    expect(result.balanceKobo).toBe(250_000);
  });

  it("refuses an invoice payment, another student, and more than the payment", async () => {
    const db = new FakeDb(); seedWallet(db);
    const svc = makeService(db);
    await expect(db.tx((tx) => svc.grantWalletTopUp(tx, walletArgs({ paymentId: "payment-1", amountKobo: 90_000 }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_PAYMENT_MISMATCH" });
    await expect(db.tx((tx) => svc.grantWalletTopUp(tx, walletArgs({ studentId: "student-b" }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_PAYMENT_MISMATCH" });
    await expect(db.tx((tx) => svc.grantWalletTopUp(tx, walletArgs({ amountKobo: 250_001 }))))
      .rejects.toMatchObject({ code: "STUDENT_CREDIT_INSUFFICIENT_UNAPPLIED" });
    expect(db.entries).toHaveLength(0);
  });
});
