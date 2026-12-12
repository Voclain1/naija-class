import { beforeEach, describe, expect, it, vi } from "vitest";

import { NotFoundError, PayloadTooLargeError } from "@school-kit/types";

// The tenant client is faked so the specs pin WHAT the service asks the database
// for (the scoping that keeps one school's, or one child's, invoices from
// another) and what it writes. RLS itself is proved by the repo's DB specs.
const fake = vi.hoisted(() => ({ db: {} as Record<string, unknown>, schools: [] as string[] }));
vi.mock("@school-kit/db", () => ({
  withTenant: async (schoolId: string, fn: (db: unknown) => Promise<unknown>) => {
    fake.schools.push(schoolId);
    return fn(fake.db);
  },
}));

import { InvoicePdfService, MAX_BULK_INVOICES } from "./invoice-pdf.service.js";

const SCHOOL = "11111111-1111-4111-8111-111111111111";
const STUDENT = "22222222-2222-4222-8222-222222222222";
const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function row(id: string, over: Record<string, unknown> = {}) {
  return {
    id, schoolId: SCHOOL, studentId: STUDENT, termId: "t1", classArmId: "arm1", status: "ISSUED", sequence: 0,
    items: [{ categoryName: "Tuition", feeName: "Tuition", amount: 100_000, netAmount: 90_000, discountsApplied: [] }],
    totalAmount: 100_000, totalDiscount: 10_000, totalDue: 90_000, totalPaid: 0,
    dueDate: null, issuedAt: new Date("2026-09-01T00:00:00Z"), ...over,
  };
}

let invoiceFindMany: ReturnType<typeof vi.fn>;
let auditCreate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fake.schools = [];
  invoiceFindMany = vi.fn(async () => [row(ID_A), row(ID_B)]);
  auditCreate = vi.fn(async () => ({}));
  fake.db = {
    invoice: { findMany: invoiceFindMany },
    school: { findUniqueOrThrow: vi.fn(async () => ({ name: "Greenfield", motto: null, address: null, phone: null, email: null })) },
    student: { findMany: vi.fn(async () => [{ id: STUDENT, firstName: "Ada", middleName: null, lastName: "Obi", admissionNumber: "GF/001" }]) },
    term: { findMany: vi.fn(async () => [{ id: "t1", name: "First Term", academicYear: { label: "2026/2027" } }]) },
    classArm: { findMany: vi.fn(async () => [{ id: "arm1", name: "JSS 1A" }]) },
    auditLog: { create: auditCreate },
  };
});

describe("InvoicePdfService", () => {
  const svc = new InvoicePdfService();

  it("renders one invoice, scoped to the school", async () => {
    invoiceFindMany.mockResolvedValueOnce([row(ID_A)]);
    const { filename, pdf } = await svc.render(SCHOOL, ID_A);
    expect(filename).toBe("invoice-GF-001-First-Term-2026-2027-INV-AAAAAAAA.pdf");
    expect(pdf.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
    expect(fake.schools).toEqual([SCHOOL]);
    expect(invoiceFindMany.mock.calls[0]![0].where).toEqual({ schoolId: SCHOOL, id: { in: [ID_A] } });
  });

  it("a family download is scoped to the child and never reaches a draft", async () => {
    invoiceFindMany.mockResolvedValueOnce([row(ID_A)]);
    await svc.render(SCHOOL, ID_A, { studentId: STUDENT, issuedOnly: true });
    expect(invoiceFindMany.mock.calls[0]![0].where).toEqual({
      schoolId: SCHOOL, id: { in: [ID_A] }, studentId: STUDENT, archivedAt: null, status: { notIn: ["DRAFT", "CANCELLED"] },
    });
  });

  it("an invoice the scope does not match is a 404, not a partial answer", async () => {
    invoiceFindMany.mockResolvedValueOnce([]);
    await expect(svc.render(SCHOOL, ID_A, { studentId: STUDENT })).rejects.toBeInstanceOf(NotFoundError);
    invoiceFindMany.mockResolvedValueOnce([row(ID_A)]); // one of two ids found
    await expect(svc.renderZip({ schoolId: SCHOOL, userId: "u1" } as never, [ID_A, ID_B], {})).rejects.toBeInstanceOf(NotFoundError);
    expect(auditCreate).not.toHaveBeenCalled(); // nothing downloaded, nothing audited
  });

  it("a bulk zip holds one PDF per invoice, in the order asked, and writes one count-only audit row", async () => {
    const out = await svc.renderZip({ schoolId: SCHOOL, userId: "u1" } as never, [ID_B, ID_A, ID_B], { ipAddress: "1.2.3.4" });
    expect(out.count).toBe(2); // the duplicate id is collapsed
    expect(out.filename).toBe("invoices-2.zip");
    expect(out.zip.readUInt32LE(0)).toBe(0x04034b50);
    const names = [...out.zip.toString("latin1").matchAll(/invoice-GF-001-First-Term-2026-2027-INV-[A-F0-9]{8}(?:-\d)?\.pdf/g)].map((m) => m[0]);
    expect(names.slice(0, 2)).toEqual([
      "invoice-GF-001-First-Term-2026-2027-INV-BBBBBBBB.pdf",
      "invoice-GF-001-First-Term-2026-2027-INV-AAAAAAAA.pdf",
    ]);
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(auditCreate.mock.calls[0]![0].data).toEqual({
      schoolId: SCHOOL, userId: "u1", action: "invoice.bulk-download", entityType: "invoice", ipAddress: "1.2.3.4", metadata: { count: 2 },
    });
  });

  it("two invoices that would share a file name get distinct ones", async () => {
    invoiceFindMany.mockResolvedValueOnce([
      row("cccccccc-0000-4000-8000-000000000001"), row("cccccccc-0000-4000-8000-000000000002"),
    ]);
    const out = await svc.renderZip({ schoolId: SCHOOL, userId: "u1" } as never, ["cccccccc-0000-4000-8000-000000000001", "cccccccc-0000-4000-8000-000000000002"], {});
    const text = out.zip.toString("latin1");
    expect(text).toContain("INV-CCCCCCCC.pdf");
    expect(text).toContain("INV-CCCCCCCC-2.pdf");
  });

  it("refuses more invoices than one zip may carry, before touching the database", async () => {
    const ids = Array.from({ length: MAX_BULK_INVOICES + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    await expect(svc.renderZip({ schoolId: SCHOOL, userId: "u1" } as never, ids, {})).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(invoiceFindMany).not.toHaveBeenCalled();
  });

  it("a child's all-invoices zip excludes drafts and cancelled history, and 404s when there is nothing", async () => {
    invoiceFindMany.mockResolvedValueOnce([{ id: ID_A }, { id: ID_B }]).mockResolvedValueOnce([row(ID_A), row(ID_B)]);
    const out = await svc.renderZipForStudent(SCHOOL, STUDENT);
    expect(out.count).toBe(2);
    expect(invoiceFindMany.mock.calls[0]![0].where).toEqual({ schoolId: SCHOOL, studentId: STUDENT, archivedAt: null, status: { notIn: ["DRAFT", "CANCELLED"] }, sequence: { gte: 0 } });
    expect(invoiceFindMany.mock.calls[1]![0].where.studentId).toBe(STUDENT);

    invoiceFindMany.mockReset();
    invoiceFindMany.mockResolvedValueOnce([]);
    await expect(svc.renderZipForStudent(SCHOOL, STUDENT)).rejects.toBeInstanceOf(NotFoundError);
  });
});
