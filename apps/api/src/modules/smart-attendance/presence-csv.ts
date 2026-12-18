import { BaseError } from "@school-kit/types";

export const PRESENCE_CSV_LIMIT = 10_000;

class PresenceCsvLimitError extends BaseError {
  readonly code = "PRESENCE_EXPORT_TOO_LARGE";
  readonly httpStatus = 413;

  constructor() {
    super("The export exceeds 10,000 records. Select a shorter date range or add filters.", { limit: PRESENCE_CSV_LIMIT });
  }
}

type Cell = string | number | boolean | null | undefined;

function encodeCell(value: Cell) {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") return String(value);
  // Quotes alone do not prevent spreadsheet formula evaluation. Guard
  // formula markers even after whitespace or invisible format characters.
  const escaped = /^[\s\p{Cf}]*[=+@-]|^[\t\r\n]/u.test(value) ? `'${value}` : value;
  return `"${escaped.replaceAll('"', '""')}"`;
}

export function requireCompleteExport(count: number) {
  if (count > PRESENCE_CSV_LIMIT) throw new PresenceCsvLimitError();
}

export function attendanceCsv(header: string[], rows: Cell[][]) {
  requireCompleteExport(rows.length);
  return Buffer.from(`\uFEFF${[header, ...rows].map((row) => row.map(encodeCell).join(",")).join("\r\n")}\r\n`, "utf8");
}
