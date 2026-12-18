// Parent home summary helpers (2026-12-19 portal audit, PR1).
//
// Pure functions only, so the money/date wording a parent reads first can be
// unit-tested without rendering. Amounts are kobo throughout, as everywhere
// else in the portal; nothing here decides whether money is owed — the API's
// invoice status does that, this only adds up what it already said.

export interface HomeInvoice {
  status: string;
  totalDue: number;
  totalPaid: number;
  dueDate: string | null;
}

const PAYABLE = new Set(["ISSUED", "PARTIALLY_PAID", "OVERDUE"]);

/** Outstanding balance across every child, payable invoices only. */
export function familyBalanceKobo(invoices: readonly HomeInvoice[]): number {
  return invoices.reduce(
    (sum, invoice) =>
      PAYABLE.has(invoice.status)
        ? sum + Math.max(0, invoice.totalDue - invoice.totalPaid)
        : sum,
    0,
  );
}

/** Earliest due date still owing money, as YYYY-MM-DD, or null. */
export function nextDueDate(invoices: readonly HomeInvoice[]): string | null {
  const dates = invoices
    .filter(
      (invoice) =>
        PAYABLE.has(invoice.status) &&
        invoice.totalDue - invoice.totalPaid > 0 &&
        invoice.dueDate,
    )
    .map((invoice) => invoice.dueDate!.slice(0, 10))
    .sort();
  return dates[0] ?? null;
}

export function formatNaira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
}

/**
 * A DATE column (no time, no zone) in plain words: "12 Jan 2027", plus
 * " · overdue" when that day has passed in Lagos and money is still owing.
 * Parsed/formatted in UTC so the day never shifts (same rule as formatWeek
 * on the child page).
 */
export function dueDateLabel(
  dueDate: string | null,
  todayIso: string,
  stillOwing = true,
): string | null {
  if (!dueDate) return null;
  const day = dueDate.slice(0, 10);
  const label = new Date(`${day}T00:00:00Z`).toLocaleDateString("en-NG", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  if (stillOwing && day < todayIso) return `Due ${label} · overdue`;
  if (stillOwing && day === todayIso) return `Due today (${label})`;
  return `Due ${label}`;
}

/** Today in Lagos as YYYY-MM-DD, matching the API's register day. */
export function lagosTodayIso(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(now);
}

/**
 * Today's register mark in plain words. A missing mark is NOT absence — the
 * register may not have been taken yet — so null says exactly that.
 */
export function attendanceTodayLabel(
  status: string | null | undefined,
): string {
  switch (status) {
    case "PRESENT":
      return "In school today";
    case "LATE":
      return "Marked late today";
    case "ABSENT":
      return "Marked absent today";
    case "EXCUSED":
      return "Excused today";
    default:
      return "Attendance not marked yet today";
  }
}

export function attendanceStatusLabel(status: string): string {
  switch (status) {
    case "PRESENT":
      return "Present";
    case "LATE":
      return "Late";
    case "ABSENT":
      return "Absent";
    case "EXCUSED":
      return "Excused";
    default:
      return status;
  }
}

/** "3 homework due" / "1 homework due" / "No homework due". */
export function homeworkDueLabel(count: number, overdue: number): string {
  if (count === 0) return "No homework due";
  const base = count === 1 ? "1 homework due" : `${count} homework due`;
  return overdue > 0 ? `${base} · ${overdue} overdue` : base;
}

/** Strip the /parents prefix a school's own address adds (lib/portal-path.ts). */
export function stripParentsPrefix(pathname: string): string {
  if (pathname === "/parents") return "/";
  return pathname.startsWith("/parents/") ? pathname.slice("/parents".length) : pathname;
}

/** The child id in /students/:id/... , or null on school-wide pages. */
export function childIdFromPath(pathname: string): string | null {
  const match = stripParentsPrefix(pathname).match(/^\/students\/([^/]+)/);
  return match ? decodeURIComponent(match[1]!) : null;
}

/** Same section, different child: /students/a/results -> /students/b/results. */
export function switchChildPath(pathname: string, childId: string): string {
  const path = stripParentsPrefix(pathname);
  if (/^\/students\/[^/]+/.test(path)) {
    return path.replace(/^\/students\/[^/]+/, `/students/${childId}`);
  }
  return `/students/${childId}`;
}
