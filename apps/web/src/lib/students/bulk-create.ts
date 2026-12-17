import type { PossibleDuplicateStudent } from "@school-kit/types";

// Pure helpers for the bulk student-add grid's submit pass, which since
// 2026-10-12 sends POST /students/bulk batches rather than one request per row.
//
// Extracted so they can be unit-tested: apps/web's Vitest runner is
// node-environment and *.spec.ts only (no DOM tests by standing decision), so
// logic that needs a test has to live outside the .tsx component.
//
// Deliberately NOT lifted into a shared "any multi-step save" abstraction.
// bulk-student-form.tsx's own header records the call not to refactor the
// student-creation path under time pressure, and one caller is not a pattern.
// If a second sequential-write loop needs `isTerminalAuthFailure`, lift it
// then — the class-subject matrix's loop already stops on ANY failure and so
// does not need it.

/**
 * Is this the kind of failure where continuing the loop is pointless?
 *
 * A 401 means the session is gone. Every remaining row would fail identically,
 * and each attempt dispatches another unauthorized event at a server that has
 * already refused — so the caller must stop rather than press on.
 *
 * Deliberately narrow. A 400 (bad row), a 409 (`ADMISSION_NUMBER_TAKEN`) or a
 * 500 says something about THAT row or that moment; the next row may well
 * succeed, and stopping would strand rows the user could have had. Only the
 * loss of the credential is terminal for the whole pass.
 *
 * 403 is NOT included. A permission failure is about what this row asks for,
 * not about whether the caller is still signed in, and the session survives it.
 */
export function isTerminalAuthFailure(error: { status?: number }): boolean {
  return error.status === 401;
}

/**
 * What to tell someone whose session ended partway through a bulk add.
 *
 * The one thing they must not be told is "fix the highlighted rows and submit
 * again" — nothing is wrong with the rows and re-submitting cannot work while
 * the credential is gone. The one thing they must be told is HOW MANY LANDED,
 * because those students exist and the grid is about to be replaced by the
 * login screen.
 *
 * `created` is never described as "may have been created": by the time this
 * runs the successful rows have returned 201 with an id. Hedging a fact we
 * hold would be its own kind of dishonesty.
 */
export function partialSaveNotice(created: number, attempted: number): string {
  if (created === 0) {
    return `You were signed out before any students were added. Sign in again and re-enter these ${attempted} rows.`;
  }
  return (
    `You were signed out after ${created} of ${attempted} ` +
    `student${created === 1 ? "" : "s"} ${created === 1 ? "was" : "were"} added. ` +
    `Those ${created} ${created === 1 ? "is" : "are"} saved — check the roster before re-entering the rest.`
  );
}

/**
 * Rows whose admission number repeats an EARLIER row of the same batch, as
 * `index → index of the first row with that number`. Checked before sending,
 * so the admin sees the repeat at once; the server checks again regardless.
 */
export function repeatedAdmissionRows(numbers: string[]): Map<number, number> {
  const first = new Map<string, number>();
  const repeats = new Map<number, number>();
  numbers.forEach((raw, index) => {
    const n = raw.trim();
    if (n === "") return;
    const seen = first.get(n);
    if (seen === undefined) first.set(n, index);
    else repeats.set(index, seen);
  });
  return repeats;
}

/** Split rows into requests the bulk endpoint accepts (MAX_BULK_STUDENTS each). */
export function toBatches<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

/**
 * The rows a 409 ADMISSION_NUMBERS_TAKEN names, or null for any other error.
 * Indexes are into the batch that was sent.
 */
export function conflictRows(error: {
  status?: number;
  code?: string;
  details?: unknown;
}): { index: number; reason: "TAKEN" | "REPEATED_IN_REQUEST" }[] | null {
  if (error.status !== 409 || error.code !== "ADMISSION_NUMBERS_TAKEN") return null;
  const rows = (error.details as { rows?: unknown } | undefined)?.rows;
  if (!Array.isArray(rows)) return null;
  return rows.filter(
    (r): r is { index: number; reason: "TAKEN" | "REPEATED_IN_REQUEST" } =>
      typeof r === "object" && r !== null && typeof (r as { index?: unknown }).index === "number",
  );
}

/** One warned row from a 409 POSSIBLE_DUPLICATE_STUDENTS (#629). */
export interface BulkDuplicateRow {
  index: number;
  candidates: PossibleDuplicateStudent[];
  relatedIndexes: number[];
}

function isCandidate(v: unknown): v is PossibleDuplicateStudent {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.id === "string" &&
    typeof c.admissionNumber === "string" &&
    typeof c.firstName === "string" &&
    (typeof c.middleName === "string" || c.middleName === null) &&
    typeof c.lastName === "string" &&
    typeof c.dateOfBirth === "string" &&
    typeof c.status === "string"
  );
}

/**
 * The rows a 409 POSSIBLE_DUPLICATE_STUDENTS names, or null for any other
 * error. Indexes are into the batch that was sent; `relatedIndexes` too.
 * Malformed entries are dropped rather than shown as nameless warnings.
 */
export function duplicateRows(error: {
  status?: number;
  code?: string;
  details?: unknown;
}): BulkDuplicateRow[] | null {
  if (error.status !== 409 || error.code !== "POSSIBLE_DUPLICATE_STUDENTS") return null;
  const rows = (error.details as { rows?: unknown } | undefined)?.rows;
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((r): BulkDuplicateRow[] => {
    if (typeof r !== "object" || r === null) return [];
    const row = r as { index?: unknown; candidates?: unknown; relatedIndexes?: unknown };
    if (typeof row.index !== "number") return [];
    return [{
      index: row.index,
      candidates: Array.isArray(row.candidates) ? row.candidates.filter(isCandidate) : [],
      relatedIndexes: Array.isArray(row.relatedIndexes)
        ? row.relatedIndexes.filter((n): n is number => typeof n === "number")
        : [],
    }];
  });
}
