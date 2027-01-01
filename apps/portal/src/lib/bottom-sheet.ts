// Waves 11-12 pure bottom-sheet rules for the portal (parents + students).
//
// The portal is a separate Next app from staff web, so it cannot import
// the staff DetailSlideover shell. The behaviour contract is the same,
// adapted mobile-first: the open record lives in the query string,
// opening pushes a history entry so Back closes the sheet before leaving
// the page, Prev/Next replace that entry, and a deep link reopens the
// sheet on refresh/share. Everything decidable without a DOM lives here
// so the portal unit runner can pin it; components/bottom-sheet.tsx owns
// focus, Esc, the overlay and safe-area containment.
//
// Permissions are NOT decided here: each sheet renders only data the
// page already loaded through its existing guardian/student-gated read.

/** Previous/next id within the visible rows; null at the ends and when
 *  the open record is not in the list (deep link into another filter). */
export function adjacentId(
  ids: readonly string[],
  current: string,
  delta: 1 | -1,
): string | null {
  const index = ids.indexOf(current);
  if (index < 0) return null;
  return ids[index + delta] ?? null;
}

/** "3 of 42" for the sheet header; null outside the visible list. */
export function positionLabel(
  ids: readonly string[],
  current: string,
): string | null {
  const index = ids.indexOf(current);
  if (index < 0) return null;
  return `${index + 1} of ${ids.length}`;
}

/**
 * The page URL with the sheet record set (or removed), preserving every
 * other query parameter. The pathname is used exactly as reached, so a
 * school-hosted /parents/... address keeps its prefix and a student
 * /student address stays a student address — no prefix is invented here.
 */
export function bottomSheetUrl(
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
