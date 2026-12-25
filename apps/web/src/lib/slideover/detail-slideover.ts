// Pure state rules for the detail-slideover pattern (Finance queue first,
// then Students and Admissions): which record Prev/Next steps to inside the
// CURRENT filtered list, the "3 of 42" position label, and the query-string
// deep link that lets refresh, sharing and the browser Back button behave.
// The panel component (components/shared/detail-slideover.tsx) owns focus,
// Esc and the overlay; everything decidable without a DOM lives here so the
// web unit runner can pin it.

/** Previous/next id within the visible (filtered) rows; null at the ends
 *  and when the open record is not in the list (a deep link into another
 *  filter or status tab — the panel still opens, it just cannot step). */
export function adjacentId(
  ids: readonly string[],
  current: string,
  delta: 1 | -1,
): string | null {
  const index = ids.indexOf(current);
  if (index < 0) return null;
  return ids[index + delta] ?? null;
}

/** "3 of 42" for the panel header; null when the record is not in the
 *  visible list, so the header shows no invented position. */
export function positionLabel(
  ids: readonly string[],
  current: string,
): string | null {
  const index = ids.indexOf(current);
  if (index < 0) return null;
  return `${index + 1} of ${ids.length}`;
}

/**
 * The list URL with the panel record set (or removed), preserving every
 * other query parameter the page already carries. Opening pushes this URL
 * so Back closes the panel; stepping Prev/Next replaces it so Back still
 * closes instead of walking back through every record viewed.
 */
export function slideoverUrl(
  pathname: string,
  search: string,
  param: string,
  id: string | null,
): string {
  const params = new URLSearchParams(search);
  if (id) params.set(param, id);
  else params.delete(param);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/**
 * Who may OPEN an applicant's documents (signed links). Mirrors the API's
 * DOCUMENT_ROLES in admissions.service.ts: owner, admin and the appointed
 * Admissions officer. Leadership (principal, head teacher, deputies) and
 * the Secretary review the application — including the documents checklist
 * and its % complete — without ever opening a document. The server
 * re-checks on every signed-link request; this only decides whether the
 * Open button is drawn.
 */
export function canOpenAdmissionDocuments(
  roleKeys: readonly string[],
): boolean {
  return roleKeys.some((key) =>
    ["owner", "admin", "admission_officer"].includes(key),
  );
}

/**
 * Who may see that a health record exists for a student, and follow the
 * link to it. Owner, admin and health officer only (the API enforces the
 * same rule on the health read itself); the slideover never loads health
 * content — opening the record stays on the full profile, where the read
 * is audited. Everyone else gets no health section at all, not a locked
 * placeholder that announces one exists.
 */
export function canSeeStudentHealth(roleKeys: readonly string[]): boolean {
  return roleKeys.some((key) =>
    ["owner", "admin", "health_officer"].includes(key),
  );
}
