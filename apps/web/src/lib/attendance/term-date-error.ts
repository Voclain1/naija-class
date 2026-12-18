// #627 — turn the API's coded attendance date errors (attendance-shared.util
// resolveTermForDate) into honest register copy with a next step, instead of
// one generic "isn't within any term" for every cause. Shared by the daily
// and subject register editors so the two cannot disagree.

import { ApiError } from "@/lib/api-client";

export interface TermDateErrorCopy {
  title: string;
  body: string;
  links: Array<{ label: string; href: string }>;
}

interface TermRef {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
}

interface Details {
  code?: string;
  date?: string;
  nearestTerm?: TermRef | null;
  previousTerm?: TermRef | null;
  nextTerm?: TermRef | null;
  currentTerm?: TermRef | null;
  rollover?: { sourceTermId: string; targetTermId: string; href: string } | null;
}

function fmt(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(`${iso.slice(0, 10)}T00:00:00.000Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

const SETTINGS = { label: "Check term dates in Settings → Academic", href: "/settings/academic" };

/** Null when the error is not a coded term-date error (caller keeps its
 *  existing handling); a copy block otherwise. A bare 400 with no code
 *  (older API) still gets the previous generic wording. */
export function termDateErrorCopy(error: unknown): TermDateErrorCopy | null {
  if (!(error instanceof ApiError) || error.status !== 400) return null;
  const details = (error.details ?? {}) as Details;
  const code = details.code ?? error.code;
  const prev = details.previousTerm ?? null;
  const next = details.nextTerm ?? null;
  const nearest = details.nearestTerm ?? next ?? prev;
  const rolloverLink = details.rollover
    ? [{ label: "Roll students into the next term", href: details.rollover.href }]
    : [];

  switch (code) {
    case "FUTURE_DATE":
      return {
        title: "This date is in the future.",
        body: "Attendance can only be marked for today or a past school day. Pick an earlier date.",
        links: [],
      };
    case "IN_FUTURE_TERM":
      return {
        title: nearest ? `This date falls in ${nearest.name}, which has not started yet.` : "This date falls in a future term.",
        body: nearest
          ? `${nearest.name} runs ${fmt(nearest.startDate)} to ${fmt(nearest.endDate)}. Registers open when the term starts — and only once students are rolled into it and it is made the current term.`
          : "Registers open when that term starts.",
        links: [...rolloverLink, SETTINGS],
      };
    case "BEFORE_FIRST_TERM":
      return {
        title: "This date is before your first term.",
        body: nearest
          ? `Your earliest term, ${nearest.name}, starts ${fmt(nearest.startDate)}. Pick a date inside a term, or correct the term dates if they are wrong.`
          : "Pick a date inside a term, or correct the term dates if they are wrong.",
        links: [SETTINGS],
      };
    case "BETWEEN_TERMS":
      return {
        title: "This date falls between terms.",
        body:
          prev && next
            ? `${prev.name} ended ${fmt(prev.endDate)} and ${next.name} starts ${fmt(next.startDate)}, so there is no register for this date. If school was in session, the term dates may need correcting.`
            : "There is no register for a date outside every term. If school was in session, the term dates may need correcting.",
        links: [...rolloverLink, SETTINGS],
      };
    case "AFTER_LAST_TERM":
      return {
        title: prev ? `This date is after ${prev.name} ended.` : "This date is after your last term.",
        body: prev
          ? `${prev.name} ended ${fmt(prev.endDate)} and no later term covers this date. Create the next term, roll students into it and make it current — or extend ${prev.name} if its end date is wrong.`
          : "Create the next term, roll students into it and make it current — or extend the last term if its end date is wrong.",
        links: [...rolloverLink, SETTINGS],
      };
    case "NO_TERMS_CONFIGURED":
      return {
        title: "No terms have been set up yet.",
        body: "Registers need a term to file against. Set up your academic year and terms first.",
        links: [SETTINGS],
      };
    default:
      // Uncoded 400 from an older API: previous generic wording.
      return {
        title: "This date isn't within any term.",
        body: "Pick a date during a term.",
        links: [SETTINGS],
      };
  }
}
