import type { DashboardCollectionGroupDto } from "@school-kit/types";

// Billed-vs-collected, broken down by class level.
//
// Lifted out of dashboard.service.ts when the finance dashboard became a
// second caller. Deliberately NOT copied: the "unassigned" bucket below is a
// bug fix (see below), and a second copy is a second place for that fix to be
// missing. Both dashboards must mean the same thing by these rows.
//
// Lives in the FINANCE module, not the dashboard one, because DashboardService
// already imports FinanceService — putting it here keeps the dependency
// pointing one way instead of introducing a cycle.
//
// Pure functions that do no querying of their own, so each caller keeps
// control of its own tenant-scoped reads: buildCollectionByGroup over two
// row arrays (the finance collection-by-level endpoint), and
// buildCollectionByGroupFromAggregates over SQL join aggregates (the admin
// dashboard, which must not load a big school's enrollments and invoices
// into JS to group them). Both encode the same grouping, the same
// "Unassigned" bucket and the same percent arithmetic; the equivalence
// between them is pinned by dashboard-aggregates.spec.ts and, against real
// Postgres, dashboard-aggregates.service.spec.ts.

/**
 * Sorts the synthetic "Unassigned" bucket after every real ClassLevel.
 * MAX_SAFE_INTEGER rather than Infinity so the value survives JSON round trips
 * unchanged if it ever leaks into a payload.
 */
export const UNASSIGNED_ORDER_INDEX = Number.MAX_SAFE_INTEGER;

export const UNASSIGNED_GROUP_ID = "unassigned";

export function buildCollectionByGroup(
  enrollments: Array<{
    studentId: string;
    classArm: { classLevel: { id: string; name: string; orderIndex: number } };
  }>,
  invoices: Array<{ studentId: string; totalDue: number; totalPaid: number }>,
): DashboardCollectionGroupDto[] {
  const studentToLevel = new Map<string, { id: string; name: string; orderIndex: number }>();
  for (const e of enrollments) {
    studentToLevel.set(e.studentId, e.classArm.classLevel);
  }

  const groups = new Map<string, { label: string; orderIndex: number; billed: number; collected: number }>();
  for (const inv of invoices) {
    // An invoice whose student has no ENROLLED row for this term still
    // belongs to the term's totals, so it CANNOT be dropped — doing so made
    // these rows disagree with the fees KPI card directly above them, with
    // nothing on screen explaining the difference. Fixed in #278; carried
    // here deliberately so the finance dashboard does not reintroduce it.
    const level =
      studentToLevel.get(inv.studentId) ??
      ({ id: UNASSIGNED_GROUP_ID, name: "Unassigned", orderIndex: UNASSIGNED_ORDER_INDEX } as const);
    const existing = groups.get(level.id) ?? {
      label: level.name,
      orderIndex: level.orderIndex,
      billed: 0,
      collected: 0,
    };
    existing.billed += inv.totalDue;
    existing.collected += inv.totalPaid;
    groups.set(level.id, existing);
  }

  return Array.from(groups.entries())
    .sort((a, b) => a[1].orderIndex - b[1].orderIndex)
    .map(([groupId, g]) => ({
      groupId,
      label: g.label,
      billed: g.billed,
      collected: g.collected,
      percent: g.billed > 0 ? Math.round((g.collected / g.billed) * 100) : 0,
    }));
}

/**
 * One row of the dashboard's collection aggregate: invoices for the term
 * (billed set only) LEFT JOINed to the student's ENROLLED enrollment for the
 * same term, then to that arm's class level, grouped by level. A null
 * groupId/label/orderIndex is the no-enrollment bucket — the SQL form of
 * the studentToLevel miss above. Sums are bigint because SUM over an Int
 * column is bigint in Postgres; they are kobo, converted to number here,
 * which is the same precision the row builder's JS addition had.
 */
export interface CollectionGroupAggregateRow {
  groupId: string | null;
  label: string | null;
  orderIndex: number | null;
  billed: bigint;
  collected: bigint;
}

/**
 * Maps collection aggregate rows to the DTO, with the same semantics as
 * buildCollectionByGroup: only levels holding at least one billed invoice
 * appear, "Unassigned" exists only when an invoice has no ENROLLED
 * enrollment for the term and sorts after every real level, and percent is
 * round(collected / billed * 100), 0 when billed is 0.
 *
 * One deliberate tightening: levels sharing an orderIndex tie-break by
 * label, then groupId. The row builder's stable sort left ties in invoice
 * encounter order, which the database never guaranteed; the aggregate path
 * makes the order deterministic instead of unspecified.
 */
export function buildCollectionByGroupFromAggregates(
  rows: CollectionGroupAggregateRow[],
): DashboardCollectionGroupDto[] {
  return rows
    .map((row) => {
      const billed = Number(row.billed);
      const collected = Number(row.collected);
      return {
        groupId: row.groupId ?? UNASSIGNED_GROUP_ID,
        label: row.label ?? "Unassigned",
        orderIndex: row.orderIndex ?? UNASSIGNED_ORDER_INDEX,
        billed,
        collected,
        percent: billed > 0 ? Math.round((collected / billed) * 100) : 0,
      };
    })
    .sort(
      (a, b) =>
        a.orderIndex - b.orderIndex ||
        (a.label < b.label ? -1 : a.label > b.label ? 1 : 0) ||
        (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0),
    )
    .map(({ groupId, label, billed, collected, percent }) => ({
      groupId,
      label,
      billed,
      collected,
      percent,
    }));
}
