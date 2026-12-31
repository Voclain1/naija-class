// Deterministic typed-claim matching for the parent join link
// (docs/modules/parent-join-link.md). No AI in the decision: the same
// typed claim against the same roster always lands in the same tier.
//
// STRONG  — exactly one active student whose name matches the typed name
//           (normalised: case, spacing, name order, diacritics; a typed
//           first+last that omits a middle name still counts when it is
//           unique) AND that student is enrolled in the typed class this
//           term AND no safeguard below fires. Only STRONG bulk-approves.
// CHECK   — anything a human should eyeball: similar/fuzzy name, exact
//           name in a different class, several students with the name,
//           child already has a guardian linked, another parent claim
//           already pending for the child, supplied DOB differs from the
//           record, or the child is not placed in a class this term.
// NO_MATCH— nothing close on the roster.

export type MatchTier = "STRONG" | "CHECK" | "NO_MATCH";

export interface RosterStudent {
  id: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  dateOfBirth: Date | null;
  /** Current-term class arm, null when not placed this term. */
  classArmId: string | null;
  classArmName: string | null;
  hasGuardian: boolean;
  hasPendingClaim: boolean;
}

export interface MatchResult {
  tier: MatchTier;
  reasons: string[];
  matchedStudentId: string | null;
  candidates: RosterStudent[];
}

/** Lowercase, strip diacritics/punctuation, collapse spacing. */
export function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function nameTokens(value: string): string[] {
  const normalized = normalizeName(value);
  return normalized ? normalized.split(" ") : [];
}

function studentTokens(student: RosterStudent): string[] {
  return nameTokens(
    [student.firstName, student.middleName ?? "", student.lastName].join(" "),
  );
}

function multisetEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  for (const token of a) counts.set(token, (counts.get(token) ?? 0) + 1);
  for (const token of b) {
    const left = counts.get(token) ?? 0;
    if (left === 0) return false;
    counts.set(token, left - 1);
  }
  return true;
}

/**
 * Exact name match: same tokens in any order, or the typed name is a
 * 2+-token subset of the student's tokens (parent typed first+last,
 * record carries a middle name too). Uniqueness is judged by the caller,
 * so a subset matching two siblings is CHECK, never STRONG.
 */
export function isExactNameMatch(typedTokens: string[], tokens: string[]): boolean {
  if (typedTokens.length === 0) return false;
  if (multisetEqual(typedTokens, tokens)) return true;
  if (typedTokens.length >= 2 && typedTokens.length < tokens.length) {
    const pool = [...tokens];
    return typedTokens.every((token) => {
      const index = pool.indexOf(token);
      if (index === -1) return false;
      pool.splice(index, 1);
      return true;
    });
  }
  return false;
}

function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let previous = Array.from({ length: cols }, (_, j) => j);
  for (let i = 1; i < rows; i += 1) {
    const current = [i];
    for (let j = 1; j < cols; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[cols - 1]!;
}

function tokensSimilar(a: string, b: string): boolean {
  if (a === b) return true;
  const distance = editDistance(a, b);
  if (Math.max(a.length, b.length) >= 7) return distance <= 2;
  if (Math.max(a.length, b.length) >= 4) return distance <= 1;
  return false;
}

/** Fuzzy candidate: shares a token exactly and most tokens are similar. */
function isFuzzyMatch(typedTokens: string[], tokens: string[]): boolean {
  if (typedTokens.length === 0 || tokens.length === 0) return false;
  const sharesExact = typedTokens.some((token) => tokens.includes(token));
  if (!sharesExact) return false;
  const similar = typedTokens.filter((token) =>
    tokens.some((candidate) => tokensSimilar(token, candidate)),
  ).length;
  return similar >= Math.ceil(typedTokens.length / 2) && similar >= 1;
}

export function matchClaim(params: {
  childName: string;
  classArmId: string;
  childDateOfBirth: string | null;
  roster: RosterStudent[];
}): MatchResult {
  const typedTokens = nameTokens(params.childName);
  const exact = params.roster.filter((student) =>
    isExactNameMatch(typedTokens, studentTokens(student)),
  );

  if (exact.length === 0) {
    const fuzzy = params.roster
      .filter((student) => isFuzzyMatch(typedTokens, studentTokens(student)))
      .slice(0, 5);
    if (fuzzy.length === 0) {
      return { tier: "NO_MATCH", reasons: ["no student with a similar name"], matchedStudentId: null, candidates: [] };
    }
    return {
      tier: "CHECK",
      reasons: ["name is similar to a student on the roster, not exact"],
      matchedStudentId: fuzzy.length === 1 ? fuzzy[0]!.id : null,
      candidates: fuzzy,
    };
  }

  const inClass = exact.filter((student) => student.classArmId === params.classArmId);
  const reasons: string[] = [];

  if (exact.length > 1 && inClass.length !== 1) {
    reasons.push("more than one student has this name");
  }
  if (inClass.length === 0) {
    const placed = exact.some((student) => student.classArmId !== null);
    reasons.push(
      placed
        ? "student with this name is in a different class"
        : "student with this name is not placed in a class this term",
    );
  }

  const chosen = inClass.length === 1 ? inClass[0]! : exact.length === 1 ? exact[0]! : null;
  if (chosen) {
    if (chosen.hasGuardian) reasons.push("child already has a parent or guardian linked");
    if (chosen.hasPendingClaim) reasons.push("another parent claim for this child is waiting");
    if (
      params.childDateOfBirth &&
      chosen.dateOfBirth &&
      chosen.dateOfBirth.toISOString().slice(0, 10) !== params.childDateOfBirth
    ) {
      reasons.push("date of birth given differs from the school record");
    }
  }

  const candidates = (inClass.length > 0 ? inClass : exact).slice(0, 5);
  if (reasons.length === 0 && chosen) {
    return { tier: "STRONG", reasons: [], matchedStudentId: chosen.id, candidates: [chosen] };
  }
  return {
    tier: "CHECK",
    reasons,
    matchedStudentId: chosen?.id ?? null,
    candidates,
  };
}
