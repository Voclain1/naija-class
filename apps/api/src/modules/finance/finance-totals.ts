import type { InvoiceStatus } from "@school-kit/db";

// ---------------------------------------------------------------------------
// The single definition of what "billed", "collected", "outstanding" and
// "collection rate" mean.
//
// Same reasoning as collection-by-group.ts, and the same shape: a pure module
// in the FINANCE module that the dashboard imports, so the dependency points
// one way and nothing is copied. CLAUDE.md requires "exactly one place that
// knows how collection rate is defined", and until 2026-09-11 that place was
// FinanceService.getDashboard() — which DashboardService reached by CALLING
// it, inside its own withTenant, opening a second transaction and a second
// pooled connection while the first was still held. That nesting was the
// production deadlock (see dashboard-transaction.spec.ts). Removing it means
// the dashboard has to derive these figures itself, so the definition has to
// move somewhere both callers can reach without one entering the other.
//
// WHAT IS SHARED AND WHAT IS DELIBERATELY NOT:
//
// Shared — the status sets and the arithmetic. Those ARE the definition.
//
// NOT shared — how the aggregates are obtained. FinanceService computes its
// DB-side SUM aggregates inline, because GET /finance/dashboard is a KPI-only
// read and D5 of docs/modules/revenue-trajectory.md decided deliberately that
// it "should not pay for a scan it never renders" (which is why
// collection-by-level is a separate endpoint). The admin dashboard used to
// fetch every invoice row for its collection-by-level breakdown and sum them
// in JS via buildFinanceTotalsFromRows; since the Sprint A aggregate slice it
// instead reads one GROUP BY status (buildFinanceTotalsFromStatusGroups
// below) plus a COUNT(DISTINCT student_id) for debtors, both inside its
// existing single transaction, so a big school no longer ships its whole
// term's invoices to the API process to add them up. The collection breakdown
// is likewise a SQL join aggregate now (collection-by-group.ts).
//
// buildFinanceTotalsFromRows is retained as the independent row-level oracle:
// finance-totals.spec.ts runs the finance aggregates, the admin dashboard and
// that function against the same seeded school and asserts field-by-field
// equality, including PAID / REFUNDED / CANCELLED / DRAFT invoices, a student
// holding several invoices, and an invoice whose student has no enrollment.
// That spec is the drift gate for the two DB-side strategies; this comment is
// not.
// ---------------------------------------------------------------------------

/**
 * Excluded from billed/collected totals. A DRAFT invoice has not been issued
 * to anyone and a CANCELLED one has been withdrawn; counting either would
 * bill a parent on the dashboard for money the school never asked for.
 *
 * Expressed as the EXCLUDED set rather than the included one so it stays
 * correct when a new InvoiceStatus is added: a status nobody thought about
 * lands in "billed" and shows up, rather than being silently dropped from the
 * school's revenue figures with no one noticing.
 */
export const BILLED_EXCLUDED_STATUSES = ["DRAFT", "CANCELLED"] as const satisfies readonly InvoiceStatus[];

/**
 * Counts toward outstanding balance and the debtor count: issued, part-paid,
 * or overdue. PAID has nothing outstanding; REFUNDED is not money owed.
 * A strict subset of the billed set above — relied on by both builders
 * below, which filter one input (rows, or status groups) for both totals.
 */
export const OUTSTANDING_STATUSES = [
  "ISSUED",
  "PARTIALLY_PAID",
  "OVERDUE",
] as const satisfies readonly InvoiceStatus[];

/** The rounding rule. Whole percent; zero when nothing has been billed. */
export function collectionRatePercent(totalInvoiced: number, totalCollected: number): number {
  return totalInvoiced > 0 ? Math.round((totalCollected / totalInvoiced) * 100) : 0;
}

export interface FinanceTotals {
  totalInvoiced: number;
  totalCollected: number;
  collectionRatePercent: number;
  outstandingBalance: number;
  debtorCount: number;
}

/**
 * Derives the same five figures FinanceService.getDashboard() computes with
 * DB-side aggregates, from invoice rows the caller has already fetched.
 *
 * `rows` MUST be the full set for the term with BILLED_EXCLUDED_STATUSES
 * removed — the same predicate FinanceService uses. Passing a narrower set
 * (say, only unpaid invoices) silently understates billed totals.
 *
 * Money stays Int kobo throughout; no float arithmetic enters here.
 */
export function buildFinanceTotalsFromRows(
  rows: Array<{ studentId: string; status: InvoiceStatus; totalDue: number; totalPaid: number }>,
): FinanceTotals {
  let totalInvoiced = 0;
  let totalCollected = 0;
  let outstandingDue = 0;
  let outstandingPaid = 0;
  const debtors = new Set<string>();

  const outstanding = new Set<InvoiceStatus>(OUTSTANDING_STATUSES);

  for (const row of rows) {
    totalInvoiced += row.totalDue;
    totalCollected += row.totalPaid;
    if (outstanding.has(row.status)) {
      outstandingDue += row.totalDue;
      outstandingPaid += row.totalPaid;
      // Counts distinct STUDENTS, matching FinanceService's groupBy on the
      // same filter. Since Phase 9 / CP5.1 a student can hold a supplementary
      // invoice beside the term one, so invoice rows are no longer students:
      // one family owing on two invoices is one debtor.
      debtors.add(row.studentId);
    }
  }

  return {
    totalInvoiced,
    totalCollected,
    collectionRatePercent: collectionRatePercent(totalInvoiced, totalCollected),
    outstandingBalance: outstandingDue - outstandingPaid,
    debtorCount: debtors.size,
  };
}

/** One GROUP BY status bucket over the billed set, as the dashboard reads it. */
export interface InvoiceStatusGroup {
  status: InvoiceStatus;
  /** Invoice ROWS in this status — supplementary invoices count separately. */
  invoiceCount: number;
  totalDue: number; // kobo, SUM(total_due) for the status
  totalPaid: number; // kobo, SUM(total_paid) for the status
}

/**
 * The same five figures as buildFinanceTotalsFromRows, from per-status
 * aggregates instead of invoice rows.
 *
 * `groups` MUST cover the full billed set for the term with
 * BILLED_EXCLUDED_STATUSES removed — the same precondition as the row builder.
 * A status nobody has thought about yet therefore still lands in "billed",
 * exactly as it did when the rows were summed in JS.
 *
 * `debtorCount` is passed in because distinct students cannot be derived
 * from status groups: the caller computes COUNT(DISTINCT student_id) over
 * OUTSTANDING_STATUSES in SQL, which is the same set the row builder's
 * debtors Set accumulated over.
 *
 * Money stays Int kobo throughout; the sums arrive as JS numbers exactly as
 * the per-row values did.
 */
export function buildFinanceTotalsFromStatusGroups(
  groups: InvoiceStatusGroup[],
  debtorCount: number,
): FinanceTotals {
  let totalInvoiced = 0;
  let totalCollected = 0;
  let outstandingDue = 0;
  let outstandingPaid = 0;

  const outstanding = new Set<InvoiceStatus>(OUTSTANDING_STATUSES);

  for (const group of groups) {
    totalInvoiced += group.totalDue;
    totalCollected += group.totalPaid;
    if (outstanding.has(group.status)) {
      outstandingDue += group.totalDue;
      outstandingPaid += group.totalPaid;
    }
  }

  return {
    totalInvoiced,
    totalCollected,
    collectionRatePercent: collectionRatePercent(totalInvoiced, totalCollected),
    outstandingBalance: outstandingDue - outstandingPaid,
    debtorCount,
  };
}
