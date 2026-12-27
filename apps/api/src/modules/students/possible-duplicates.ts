import type { PossibleDuplicateStudent } from "@school-kit/types";

// The possible-duplicate rule (#629), shared by single create, bulk create
// and the reviewed intake preview: same first name, same last name (case,
// accents and spacing ignored) and same date of birth. Middle name and
// gender deliberately do not take part — a re-typed record often drops the
// middle name, and twins/siblings (same surname and DOB, different first
// name) must not warn. It is a warning, never a merge and never a hard
// refusal: the admin confirms "a different child" and the create proceeds.

/** Case, accents and spacing ignored: the disclosed duplicate rule. */
export function nameKey(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** A Date (or ISO string) as its UTC calendar date, YYYY-MM-DD. */
export function dateOnlyKey(d: Date | string): string {
  return (d instanceof Date ? d.toISOString() : d).slice(0, 10);
}

/** The match key for one child: first name + last name + date of birth. */
export function duplicateKey(firstName: string, lastName: string, dateOfBirth: Date | string): string {
  return `${nameKey(firstName)}|${nameKey(lastName)}|${dateOnlyKey(dateOfBirth)}`;
}

/** The fields of an existing student the matcher reads. */
export interface ExistingStudentForDuplicateCheck {
  id: string;
  admissionNumber: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  dateOfBirth: Date | null;
  status: PossibleDuplicateStudent["status"];
}

/** Prisma `select` for the candidate query: the minimal candidate shape. */
export const POSSIBLE_DUPLICATE_SELECT = {
  id: true,
  admissionNumber: true,
  firstName: true,
  middleName: true,
  lastName: true,
  dateOfBirth: true,
  status: true,
} as const;

export function toPossibleDuplicateStudent(row: ExistingStudentForDuplicateCheck): PossibleDuplicateStudent {
  return {
    id: row.id,
    admissionNumber: row.admissionNumber,
    firstName: row.firstName,
    middleName: row.middleName,
    lastName: row.lastName,
    dateOfBirth: row.dateOfBirth ? dateOnlyKey(row.dateOfBirth) : null,
    status: row.status,
  };
}

export interface PossibleDuplicateRowMatch {
  index: number;
  /** Students already on the roll this row matches (any status). */
  candidates: PossibleDuplicateStudent[];
  /** Other rows in the same request this row matches. */
  relatedIndexes: number[];
}

/**
 * Match incoming rows against each other and against existing students.
 * Returns only the rows that match something, in row order. Pure: callers
 * fetch `existing` (tenant-scoped, narrowed by date of birth) themselves.
 */
export function findPossibleDuplicates(
  rows: { firstName: string; lastName: string; dateOfBirth: Date | string }[],
  existing: ExistingStudentForDuplicateCheck[],
): PossibleDuplicateRowMatch[] {
  const keys = rows.map((r) => duplicateKey(r.firstName, r.lastName, r.dateOfBirth));

  const inBatch = new Map<string, number[]>();
  keys.forEach((k, i) => inBatch.set(k, [...(inBatch.get(k) ?? []), i]));

  const onRoll = new Map<string, PossibleDuplicateStudent[]>();
  for (const s of existing) {
    if (!s.dateOfBirth) continue; // unknown DOB never matches (see header)
    const k = duplicateKey(s.firstName, s.lastName, s.dateOfBirth);
    onRoll.set(k, [...(onRoll.get(k) ?? []), toPossibleDuplicateStudent(s)]);
  }

  const matches: PossibleDuplicateRowMatch[] = [];
  keys.forEach((k, index) => {
    const candidates = onRoll.get(k) ?? [];
    const relatedIndexes = (inBatch.get(k) ?? []).filter((j) => j !== index);
    if (candidates.length > 0 || relatedIndexes.length > 0) {
      matches.push({ index, candidates, relatedIndexes });
    }
  });
  return matches;
}
