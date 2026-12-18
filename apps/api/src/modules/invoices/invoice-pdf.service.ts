import { Injectable } from "@nestjs/common";

import { withTenant, type PrismaClient } from "@school-kit/db";
import { INVOICE_STATUSES_HIDDEN_FROM_FAMILIES, NotFoundError, PayloadTooLargeError, invoiceReferenceFor, type InvoiceLineItemDto } from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { buildInvoicePdf, type InvoicePdfData } from "./invoice-pdf.js";
import { buildZip, type ZipEntry } from "./zip.js";

/** One request never renders more than this many invoices. */
export const MAX_BULK_INVOICES = 500;

export interface InvoicePdfScope {
  /** Guardian downloads: the invoice must belong to this student. */
  studentId?: string;
  /** Guardian downloads: a draft is not the family's to see. */
  issuedOnly?: boolean;
}

function safeSegment(s: string, max = 40): string {
  const cleaned = s.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, max) || "x";
}

// Renders invoices as PDFs on demand (nothing is stored), singly or as a zip.
// The caller has already proved WHO may ask (staff permission, or a guardian
// linked to the student); this proves WHAT: every id must be an invoice of this
// school (and of the stated student, for a family). Anything else is a 404 that
// reads the same as an id that does not exist.
@Injectable()
export class InvoicePdfService {
  async render(schoolId: string, invoiceId: string, scope: InvoicePdfScope = {}): Promise<{ filename: string; pdf: Buffer }> {
    const [built] = await this.build(schoolId, [invoiceId], scope);
    return { filename: built!.filename, pdf: built!.pdf };
  }

  /** The named invoices as one zip. Staff path: audited, one row for the whole batch. */
  async renderZip(
    authCtx: AuthContext,
    invoiceIds: string[],
    reqCtx: { ipAddress?: string },
  ): Promise<{ filename: string; zip: Buffer; count: number }> {
    const ids = [...new Set(invoiceIds)];
    const files = await this.build(authCtx.schoolId, ids, {});
    await withTenant(authCtx.schoolId, async (db) => {
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "invoice.bulk-download",
          entityType: "invoice",
          ipAddress: reqCtx.ipAddress,
          // Counts only: no names, no amounts.
          metadata: { count: files.length },
        },
      });
    });
    return { filename: `invoices-${files.length}.zip`, zip: zipOf(files), count: files.length };
  }

  /** Every issued invoice of one student, as a zip. Family path; the caller has checked the link. */
  async renderZipForStudent(schoolId: string, studentId: string): Promise<{ filename: string; zip: Buffer; count: number }> {
    const ids = await withTenant(schoolId, async (db) =>
      (await db.invoice.findMany({
        where: { schoolId, studentId, archivedAt: null, status: { notIn: [...INVOICE_STATUSES_HIDDEN_FROM_FAMILIES] }, sequence: { gte: 0 } },
        orderBy: { createdAt: "desc" },
        take: MAX_BULK_INVOICES,
        select: { id: true },
      })).map((row) => row.id),
    );
    if (ids.length === 0) throw new NotFoundError("No invoices found.");
    const files = await this.build(schoolId, ids, { studentId, issuedOnly: true });
    return { filename: "invoices.zip", zip: zipOf(files), count: files.length };
  }

  private async build(
    schoolId: string,
    ids: string[],
    scope: InvoicePdfScope,
  ): Promise<{ filename: string; pdf: Buffer }[]> {
    if (ids.length === 0) throw new NotFoundError("Invoice not found.");
    if (ids.length > MAX_BULK_INVOICES) {
      throw new PayloadTooLargeError(
        "TOO_MANY_INVOICES",
        `Choose at most ${MAX_BULK_INVOICES} invoices at a time. Narrow the filters and try again.`,
      );
    }
    const datas = await withTenant(schoolId, (db) => this.load(db, schoolId, ids, scope));
    const used = new Set<string>();
    return datas.map((data) => {
      const base = `invoice-${safeSegment(data.student.admissionNumber, 24)}-${safeSegment(data.termLabel ?? "term", 30)}-${data.reference}`;
      let filename = `${base}.pdf`;
      for (let n = 2; used.has(filename); n += 1) filename = `${base}-${n}.pdf`;
      used.add(filename);
      return { filename, pdf: buildInvoicePdf(data) };
    });
  }

  private async load(db: PrismaClient, schoolId: string, ids: string[], scope: InvoicePdfScope): Promise<InvoicePdfData[]> {
    const rows = await db.invoice.findMany({
      where: {
        schoolId,
        id: { in: ids },
        ...(scope.studentId ? { studentId: scope.studentId } : {}),
        ...(scope.issuedOnly ? { archivedAt: null, status: { notIn: [...INVOICE_STATUSES_HIDDEN_FROM_FAMILIES] } } : {}),
      },
    });
    // A missing id, another school's and another student's all look the same.
    if (rows.length !== ids.length) throw new NotFoundError("Invoice not found.");

    const termIds = [...new Set(rows.map((r) => r.termId))];
    const armIds = [...new Set(rows.flatMap((r) => (r.classArmId ? [r.classArmId] : [])))];
    const studentIds = [...new Set(rows.map((r) => r.studentId))];
    const [school, students, terms, arms] = await Promise.all([
      db.school.findUniqueOrThrow({
        where: { id: schoolId },
        select: { name: true, motto: true, address: true, phone: true, email: true },
      }),
      db.student.findMany({
        where: { schoolId, id: { in: studentIds } },
        select: { id: true, firstName: true, middleName: true, lastName: true, admissionNumber: true },
      }),
      db.term.findMany({ where: { id: { in: termIds } }, select: { id: true, name: true, academicYear: { select: { label: true } } } }),
      armIds.length
        ? db.classArm.findMany({ where: { id: { in: armIds } }, select: { id: true, name: true } })
        : Promise.resolve<{ id: string; name: string }[]>([]),
    ]);
    const studentById = new Map(students.map((s) => [s.id, s]));
    const termById = new Map(terms.map((t) => [t.id, t]));
    const armById = new Map(arms.map((a) => [a.id, a]));

    // Same order the caller asked for.
    const order = new Map(ids.map((id, i) => [id, i]));
    return [...rows]
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
      .map((row): InvoicePdfData => {
        const student = studentById.get(row.studentId);
        const term = termById.get(row.termId);
        const items = row.items as unknown as InvoiceLineItemDto[];
        return {
          reference: invoiceReferenceFor(row.id),
          status: row.status,
          supplementary: row.sequence > 0,
          school,
          student: {
            name: student ? [student.firstName, student.middleName, student.lastName].filter(Boolean).join(" ") : "the student",
            admissionNumber: student?.admissionNumber ?? "-",
            className: row.classArmId ? (armById.get(row.classArmId)?.name ?? null) : null,
          },
          termLabel: term ? `${term.name} ${term.academicYear.label}` : null,
          issuedAt: row.issuedAt,
          dueDate: row.dueDate ? row.dueDate.toISOString().slice(0, 10) : null,
          items: items.map((i) => ({ categoryName: i.categoryName, feeName: i.feeName, amount: i.amount, netAmount: i.netAmount })),
          totalAmount: row.totalAmount,
          totalDiscount: row.totalDiscount,
          totalDue: row.totalDue,
          totalPaid: row.totalPaid,
        };
      });
  }
}

function zipOf(files: { filename: string; pdf: Buffer }[]): Buffer {
  const entries: ZipEntry[] = files.map((f) => ({ name: f.filename, data: f.pdf }));
  return buildZip(entries);
}
