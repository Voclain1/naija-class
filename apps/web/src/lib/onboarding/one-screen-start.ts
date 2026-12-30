// Pure logic for the one-screen start, kept out of the .tsx so the node-only
// Vitest runner can cover it (same split as calendar-form-state.ts).

import type { OnboardingClassGroupKey } from "@school-kit/types";

import type { CalendarFormState } from "@/lib/academic-calendar/calendar-form-state";

/**
 * Nursery + Primary ticked to start: the most common shape for the schools
 * signing up, so the common case is one tap on the button and nothing else.
 * Every chip stays one tap to change, and the screen says so in plain words.
 */
export const DEFAULT_CLASS_GROUPS: OnboardingClassGroupKey[] = ["nursery", "primary"];

export function toggleClassGroup(
  selected: readonly OnboardingClassGroupKey[],
  key: OnboardingClassGroupKey,
): OnboardingClassGroupKey[] {
  return selected.includes(key)
    ? selected.filter((k) => k !== key)
    : [...selected, key];
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function shortDate(isoDate: string): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  if (!year || !month || !day || month < 1 || month > 12) return isoDate;
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/**
 * The term dates as one line, e.g.
 * "Second Term · 8 Jan 2027 – 5 Apr 2027 · 2026/2027 school year".
 * The full date form only opens when the owner taps Change.
 */
export function termSummaryLine(calendar: CalendarFormState): string {
  const current =
    calendar.terms.find((t) => t.sequence === calendar.currentTermSequence) ??
    calendar.terms[0];
  if (!current) return `${calendar.yearLabel} school year`;
  return (
    `${current.name} · ${shortDate(current.startDate)} – ${shortDate(current.endDate)}` +
    ` · ${calendar.yearLabel} school year`
  );
}

/** Plain-words problems with the screen, or [] when it is ready to send. */
export function oneScreenProblems(input: {
  name: string;
  phone: string;
  classGroups: readonly OnboardingClassGroupKey[];
  needsConsent: boolean;
  consented: boolean;
}): string[] {
  const problems: string[] = [];
  if (input.name.trim().length < 2) problems.push("Enter your school's name.");
  if (!/^\+?[0-9]{10,15}$/.test(input.phone.trim())) {
    problems.push("Enter a phone number with 10–15 digits.");
  }
  if (input.classGroups.length === 0) {
    problems.push("Choose at least one group of classes.");
  }
  if (input.needsConsent && !input.consented) {
    problems.push("Tick the box to agree before finishing setup.");
  }
  return problems;
}
