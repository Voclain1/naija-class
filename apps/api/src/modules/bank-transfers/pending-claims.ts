import type { PrismaClient } from "@school-kit/db";
import type { BankTransferPendingSummaryDto, DashboardBankTransfersDto } from "@school-kit/types";

// Pending bank-transfer claims for the finance surfaces (docs/direct-bank-transfer-api.md §16).
// Read-only, school-scoped through the caller's tenant transaction. Whether the VIEWER may see
// the count is decided by the caller (owner / admin / bursar), never here.

export const FINANCE_VIEWER_ROLES = ["owner", "admin", "bursar"] as const;

export function isFinanceViewer(roleKeys: readonly string[]): boolean {
  return roleKeys.some((key) => (FINANCE_VIEWER_ROLES as readonly string[]).includes(key));
}

export async function pendingClaimsHeadline(db: PrismaClient, schoolId: string): Promise<DashboardBankTransfersDto> {
  const agg = await db.bankTransferClaim.aggregate({
    where: { schoolId, status: "PENDING" },
    _count: { _all: true },
    _min: { createdAt: true },
  });
  return {
    pendingCount: agg._count._all,
    oldestPendingAt: agg._min.createdAt ? agg._min.createdAt.toISOString() : null,
    href: "/finance/bank-transfers",
  };
}

const SUMMARY_INVOICE_LIMIT = 50;

export async function pendingClaimsSummary(db: PrismaClient, schoolId: string): Promise<BankTransferPendingSummaryDto> {
  const headline = await pendingClaimsHeadline(db, schoolId);
  const groups = await db.bankTransferClaim.groupBy({
    by: ["invoiceId", "studentId"],
    where: { schoolId, status: "PENDING" },
    _count: { _all: true },
    _min: { createdAt: true },
    orderBy: { _min: { createdAt: "asc" } },
    take: SUMMARY_INVOICE_LIMIT + 1,
  });
  const shown = groups.slice(0, SUMMARY_INVOICE_LIMIT);
  const students = await db.student.findMany({
    where: { schoolId, id: { in: [...new Set(shown.map((g) => g.studentId))] } },
    select: { id: true, firstName: true, lastName: true },
  });
  const names = new Map(students.map((s) => [s.id, `${s.firstName} ${s.lastName}`]));
  return {
    pendingCount: headline.pendingCount,
    oldestPendingAt: headline.oldestPendingAt,
    invoices: shown.map((g) => ({
      invoiceId: g.invoiceId,
      studentId: g.studentId,
      studentName: names.get(g.studentId) ?? "",
      pendingCount: g._count._all,
      oldestPendingAt: (g._min.createdAt ?? new Date(0)).toISOString(),
    })),
    truncated: groups.length > SUMMARY_INVOICE_LIMIT,
  };
}

export async function pendingCountsByInvoice(db: PrismaClient, schoolId: string, invoiceIds: string[]): Promise<Record<string, number>> {
  const rows = await db.bankTransferClaim.groupBy({
    by: ["invoiceId"],
    where: { schoolId, status: "PENDING", invoiceId: { in: invoiceIds } },
    _count: { _all: true },
  });
  const out: Record<string, number> = Object.fromEntries(invoiceIds.map((id) => [id, 0]));
  for (const r of rows) out[r.invoiceId] = r._count._all;
  return out;
}
