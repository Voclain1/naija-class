import { Injectable } from "@nestjs/common";

import { Prisma, withTenant, type PrismaClient } from "@school-kit/db";
import type {
  StudentCurrentTermState,
  StudentFinanceInvoiceDto,
  StudentFinanceRowDto,
  StudentFinanceSearchInput,
  StudentFinanceSearchResultDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";

// Student finance search (issue #581, docs/direct-bank-transfer-api.md §17): "who is this parent paying
// for, and what do they owe?", for the people who take the money.
//
// - Students are found by the START of a first, middle or last name or the admission number
//   (indexed prefix match), so students with NO invoice are found too. Bounded: ≤ 50 per page.
// - The CURRENT term is the one the school marked current. Its invoices are shown whatever their
//   position (paid ones included) except cancelled/refunded/draft.
// - Earlier terms and sessions contribute ONLY invoices that still owe money: cleared history and
//   cancelled invoices never appear, and arrears stay payable.
// - Balances are the canonical totalDue − totalPaid; nothing is recomputed here.

const NOT_BILLED = ["DRAFT", "CANCELLED", "REFUNDED"] as const;

/** A LIKE pattern for a prefix match with the user's text escaped (they cannot inject wildcards). */
function prefixPattern(token: string): string {
  return `${token.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

@Injectable()
export class StudentFinanceSearchService {
  async search(authCtx: AuthContext, input: StudentFinanceSearchInput): Promise<StudentFinanceSearchResultDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const schoolId = authCtx.schoolId;
      const currentTermRow = await db.term.findFirst({
        where: { isCurrent: true },
        select: { id: true, name: true, startDate: true, academicYear: { select: { label: true } } },
      });

      const tokens = input.q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
      const tokenSql = tokens.map((t) => {
        const p = prefixPattern(t);
        return Prisma.sql`AND (lower(first_name) LIKE ${p} OR lower(last_name) LIKE ${p}
          OR lower(coalesce(middle_name, '')) LIKE ${p} OR lower(admission_number) LIKE ${p})`;
      });
      const tokenFilter = tokenSql.length > 0 ? Prisma.join(tokenSql, " ") : Prisma.empty; // empty q lists everyone, bounded by the page
      const where = Prisma.sql`school_id = ${schoolId} AND status = 'ACTIVE' ${tokenFilter}`;
      const [{ count }] = await db.$queryRaw<{ count: bigint }[]>`SELECT count(*) AS count FROM students WHERE ${where}`;
      const ids = await db.$queryRaw<{ id: string }[]>`
        SELECT id FROM students WHERE ${where}
         ORDER BY lower(last_name), lower(first_name), id
         LIMIT ${input.limit} OFFSET ${(input.page - 1) * input.limit}`;

      const students = ids.length
        ? await db.student.findMany({
            where: { schoolId, id: { in: ids.map((r) => r.id) } },
            select: { id: true, firstName: true, middleName: true, lastName: true, admissionNumber: true },
          })
        : [];
      const order = new Map(ids.map((r, i) => [r.id, i]));
      students.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

      const invoices = students.length
        ? await db.invoice.findMany({
            where: { schoolId, studentId: { in: students.map((s) => s.id) }, status: { notIn: [...NOT_BILLED] } },
            select: { id: true, studentId: true, termId: true, status: true, totalDue: true, totalPaid: true, dueDate: true, sequence: true },
          })
        : [];
      const termIds = [...new Set(invoices.map((i) => i.termId))];
      const terms = termIds.length
        ? await db.term.findMany({
            where: { id: { in: termIds } },
            select: { id: true, name: true, startDate: true, academicYear: { select: { label: true } } },
          })
        : [];
      const termById = new Map(terms.map((t) => [t.id, t]));
      const pending = invoices.length
        ? await db.bankTransferClaim.groupBy({
            by: ["invoiceId"],
            where: { schoolId, status: "PENDING", invoiceId: { in: invoices.map((i) => i.id) } },
            _count: { _all: true },
          })
        : [];
      const pendingBy = new Map(pending.map((p) => [p.invoiceId, p._count._all]));
      const classNames = await this.classNames(db as PrismaClient, schoolId, students.map((s) => s.id), currentTermRow?.id ?? null);

      const toDto = (i: (typeof invoices)[number]): StudentFinanceInvoiceDto => {
        const t = termById.get(i.termId);
        return {
          invoiceId: i.id,
          termName: t?.name ?? "",
          academicYearLabel: t?.academicYear.label ?? "",
          status: i.status,
          supplementary: i.sequence > 0,
          totalDueKobo: i.totalDue,
          totalPaidKobo: i.totalPaid,
          balanceKobo: Math.max(0, i.totalDue - i.totalPaid),
          dueDate: i.dueDate ? i.dueDate.toISOString().slice(0, 10) : null,
          pendingBankTransferClaims: pendingBy.get(i.id) ?? 0,
        };
      };

      const data: StudentFinanceRowDto[] = students.map((s) => {
        const mine = invoices.filter((i) => i.studentId === s.id);
        const current = currentTermRow ? mine.filter((i) => i.termId === currentTermRow.id) : [];
        const arrears = mine.filter((i) => {
          if (i.totalDue - i.totalPaid <= 0) return false; // cleared history is never listed
          const t = termById.get(i.termId);
          if (!t) return false;
          // With no current term every outstanding invoice is arrears; otherwise only EARLIER terms/sessions.
          return !currentTermRow || (i.termId !== currentTermRow.id && t.startDate < currentTermRow.startDate);
        });
        const currentDtos = current.map(toDto);
        const arrearsDtos = arrears.map(toDto).sort((a, b) => (a.dueDate ?? "").localeCompare(b.dueDate ?? ""));
        let currentTermState: StudentCurrentTermState;
        if (!currentTermRow) currentTermState = "NO_CURRENT_TERM";
        else if (currentDtos.length === 0) currentTermState = "NO_INVOICE";
        else if (currentDtos.some((i) => i.balanceKobo > 0 && i.totalPaidKobo === 0)) currentTermState = "UNPAID";
        else if (currentDtos.some((i) => i.balanceKobo > 0)) currentTermState = "PARTIAL";
        else currentTermState = "PAID";
        const outstanding = [...currentDtos, ...arrearsDtos].reduce((sum, i) => sum + i.balanceKobo, 0);
        return {
          studentId: s.id,
          name: [s.firstName, s.middleName, s.lastName].filter(Boolean).join(" "),
          admissionNumber: s.admissionNumber,
          className: classNames.get(s.id) ?? null,
          currentTermState,
          currentInvoices: currentDtos,
          arrears: arrearsDtos,
          outstandingKobo: outstanding,
          hasOpenInvoices: [...currentDtos, ...arrearsDtos].some((i) => i.balanceKobo > 0),
        };
      });

      return {
        currentTerm: currentTermRow
          ? { id: currentTermRow.id, name: currentTermRow.name, academicYearLabel: currentTermRow.academicYear.label }
          : null,
        total: Number(count),
        page: input.page,
        limit: input.limit,
        data,
      };
    });
  }

  /** The class arm each student is in this term (their latest enrolment when there is no current term). */
  private async classNames(db: PrismaClient, schoolId: string, studentIds: string[], currentTermId: string | null) {
    if (studentIds.length === 0) return new Map<string, string>();
    const rows = await db.enrollment.findMany({
      where: { schoolId, studentId: { in: studentIds }, ...(currentTermId ? { termId: currentTermId } : {}) },
      orderBy: { createdAt: "desc" },
      select: { studentId: true, classArm: { select: { name: true } } },
    });
    const out = new Map<string, string>();
    for (const r of rows) if (!out.has(r.studentId)) out.set(r.studentId, r.classArm.name);
    return out;
  }
}
