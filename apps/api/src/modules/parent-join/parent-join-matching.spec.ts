import { describe, expect, it } from "vitest";

import { matchClaim, type RosterStudent } from "./parent-join-matching";

// Typed-claim matching tiers (docs/modules/parent-join-link.md).
// Deterministic: exact+class+unique is the only STRONG; everything a
// human should eyeball is CHECK; nothing close is NO_MATCH.

function student(partial: Partial<RosterStudent> & { id: string }): RosterStudent {
  return {
    firstName: "Adaeze",
    middleName: "Chiamaka",
    lastName: "Okafor",
    dateOfBirth: null,
    classArmId: "arm-1",
    classArmName: "Basic 1",
    hasGuardian: false,
    hasPendingClaim: false,
    ...partial,
  };
}

describe("parent join matching", () => {
  it("STRONG: exact name in any order, diacritics and spacing normalised", () => {
    const result = matchClaim({
      childName: "  OKAFOR   Adaeze Chiamaka ",
      classArmId: "arm-1",
      childDateOfBirth: null,
      roster: [student({ id: "s1" })],
    });
    expect(result.tier).toBe("STRONG");
    expect(result.matchedStudentId).toBe("s1");
  });

  it("STRONG: typed first+last omitting the middle name, when unique", () => {
    const result = matchClaim({
      childName: "Adaeze Okafor",
      classArmId: "arm-1",
      childDateOfBirth: null,
      roster: [student({ id: "s1" }), student({ id: "s2", firstName: "Chidi", middleName: null, lastName: "Eze" })],
    });
    expect(result.tier).toBe("STRONG");
  });

  it("CHECK: exact name in a different class", () => {
    const result = matchClaim({
      childName: "Adaeze Okafor",
      classArmId: "arm-2",
      childDateOfBirth: null,
      roster: [student({ id: "s1" })],
    });
    expect(result.tier).toBe("CHECK");
    expect(result.reasons.join(" ")).toContain("different class");
    expect(result.candidates.map((c) => c.id)).toEqual(["s1"]);
  });

  it("CHECK: two students share the name in the typed class", () => {
    const result = matchClaim({
      childName: "Adaeze Okafor",
      classArmId: "arm-1",
      childDateOfBirth: null,
      roster: [student({ id: "s1" }), student({ id: "s2", middleName: "Ngozi" })],
    });
    expect(result.tier).toBe("CHECK");
    expect(result.matchedStudentId).toBeNull();
    expect(result.candidates).toHaveLength(2);
  });

  it("CHECK: fuzzy spelling, guardian already linked, pending claim, DOB differs", () => {
    const fuzzy = matchClaim({
      childName: "Adaeze Okafo",
      classArmId: "arm-1",
      childDateOfBirth: null,
      roster: [student({ id: "s1" })],
    });
    expect(fuzzy.tier).toBe("CHECK");

    for (const roster of [
      [student({ id: "s1", hasGuardian: true })],
      [student({ id: "s1", hasPendingClaim: true })],
      [student({ id: "s1", dateOfBirth: new Date("2016-01-02T00:00:00.000Z") })],
    ]) {
      const result = matchClaim({
        childName: "Adaeze Okafor",
        classArmId: "arm-1",
        childDateOfBirth: "2017-03-04",
        roster,
      });
      expect(result.tier).toBe("CHECK");
      expect(result.reasons.length).toBeGreaterThan(0);
    }
  });

  it("NO_MATCH: nothing close on the roster", () => {
    const result = matchClaim({
      childName: "Zainab Bello",
      classArmId: "arm-1",
      childDateOfBirth: null,
      roster: [student({ id: "s1" })],
    });
    expect(result.tier).toBe("NO_MATCH");
    expect(result.candidates).toEqual([]);
  });
});
