// Human identity for an invoice row.
//
// Before this module the invoice list rendered `inv.studentId.slice(0, 8) + "…"`
// — a truncated UUID. A bursar reconciling a term's fees cannot match that to
// a child, a parent on the phone, or a paper receipt. The API now resolves
// `studentName` and `admissionNumber` server-side (batched, one findMany per
// page — see InvoiceGenerationService.resolveStudentIdentities), and this
// module is the single place that decides how those are shown.
//
// Deliberately pure and framework-free so it can be unit-tested under
// apps/web's node-environment Vitest runner, and reused by the list, the
// cancel dialog, the generation preview and the CSV export without three
// slightly-different copies of the same fallback rule.

/** The subset of InvoiceDto/PreviewLineDto this module needs. */
export interface InvoiceIdentityFields {
  studentId: string;
  studentName: string | null;
  admissionNumber: string | null;
}

/**
 * Primary human label for a student.
 *
 * NEVER falls back to the raw or truncated studentId — the DTO contract says
 * consumers must not render the id as a human-facing fallback, and a UUID in
 * a "Student" column is exactly the failure this slice exists to remove. When
 * the name genuinely cannot be resolved (student row hard-deleted) the label
 * says so in words, and the admission number — if present — carries the
 * identity instead.
 */
export function studentDisplayName(invoice: InvoiceIdentityFields): string {
  const name = invoice.studentName?.trim();
  if (name) return name;
  const admission = invoice.admissionNumber?.trim();
  if (admission) return `Unnamed student (${admission})`;
  return "Unknown student";
}

/**
 * Why a row has no name, in words a bursar can act on — or null when it has
 * one. The API leaves `studentName` null only when the student's record no
 * longer exists (invoices keep a plain student id, so the invoice and its
 * payments survive the record). Said once, beside "Unknown student", so the
 * label is never a mystery and nobody goes looking for a child to rename.
 */
export function studentIdentityNote(invoice: InvoiceIdentityFields): string | null {
  if (invoice.studentName?.trim()) return null;
  return "This student's record no longer exists. The invoice and its payments are kept for your accounts.";
}

/**
 * Secondary identity line — the admission number, which is what a Nigerian
 * school actually uses to disambiguate two children with the same name.
 * Returns null when there is nothing useful to add, so callers can skip the
 * element entirely rather than render an empty muted line.
 */
export function studentSecondaryLabel(invoice: InvoiceIdentityFields): string | null {
  const admission = invoice.admissionNumber?.trim();
  if (!admission) return null;
  // Already shown inside the primary label in the unnamed case — don't repeat it.
  if (!invoice.studentName?.trim()) return null;
  return admission;
}

/**
 * Short, human-quotable invoice reference: "INV-9F2C1B7E" (#634). This is
 * the same form the invoice PDF prints and the API now returns as
 * `reference` — the list used to show the bare hex segment, so the screen
 * and the paper disagreed. The full id remains the machine identifier (it
 * stays in the CSV and the URL); this is only what a person reads aloud.
 */
export function invoiceReference(invoiceId: string): string {
  return `INV-${invoiceId.slice(0, 8).toUpperCase()}`;
}

/** The server's reference when present, else the same derivation locally
 *  (rolling deploy: an older API response has no `reference` field). */
export function invoiceDisplayReference(invoice: {
  id: string;
  reference?: string;
}): string {
  return invoice.reference?.trim() || invoiceReference(invoice.id);
}

/**
 * A due date for a person: "17 Dec 2026", never the raw ISO string and
 * never a US-order date a Nigerian bursar could misread. The CSV keeps the
 * ISO form (machines sort it); only the screen gets words. Null/invalid
 * reads as an em dash, matching the list's other empty cells.
 */
export function formatInvoiceDueDate(dueDate: string | null | undefined): string {
  if (!dueDate) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueDate.slice(0, 10));
  if (!match) return "—";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}
