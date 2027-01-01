import { describe, expect, it, vi } from "vitest";

import { isPioneerActive, resolveEntitlement, type SchoolPlan } from "@school-kit/types";

import { schoolEntitlement, type EntitlementSchoolRow } from "./entitlement";

// Pioneer gate Phase A: the pure rules live in @school-kit/types (whose test
// script is a placeholder), so they are tested from here, next to the API
// resolver that runs them. No database: the resolver takes a loader.

const NOW = new Date("2027-01-15T12:00:00.000Z");
const PAST = new Date("2027-01-01T00:00:00.000Z");
const FUTURE = new Date("2027-02-01T00:00:00.000Z");

describe("isPioneerActive", () => {
  it("is false with no grant stamp, whatever the end says", () => {
    expect(isPioneerActive({ pioneerGrantedAt: null, pioneerEndsAt: null }, NOW)).toBe(false);
    expect(isPioneerActive({ pioneerGrantedAt: null, pioneerEndsAt: FUTURE }, NOW)).toBe(false);
  });

  it("is false before a future grant stamp", () => {
    expect(isPioneerActive({ pioneerGrantedAt: FUTURE, pioneerEndsAt: null }, NOW)).toBe(false);
  });

  it("is true from the grant instant, open-ended with no end", () => {
    expect(isPioneerActive({ pioneerGrantedAt: NOW, pioneerEndsAt: null }, NOW)).toBe(true);
    expect(isPioneerActive({ pioneerGrantedAt: PAST, pioneerEndsAt: null }, NOW)).toBe(true);
  });

  it("treats the end instant as exclusive", () => {
    expect(isPioneerActive({ pioneerGrantedAt: PAST, pioneerEndsAt: FUTURE }, NOW)).toBe(true);
    expect(isPioneerActive({ pioneerGrantedAt: PAST, pioneerEndsAt: NOW }, NOW)).toBe(false);
    expect(isPioneerActive({ pioneerGrantedAt: PAST, pioneerEndsAt: PAST }, NOW)).toBe(false);
  });

  it("accepts ISO strings, as the roster DTO carries them", () => {
    expect(
      isPioneerActive(
        { pioneerGrantedAt: PAST.toISOString(), pioneerEndsAt: FUTURE.toISOString() },
        NOW,
      ),
    ).toBe(true);
    expect(isPioneerActive({ pioneerGrantedAt: "not-a-date", pioneerEndsAt: null }, NOW)).toBe(false);
  });
});

describe("resolveEntitlement", () => {
  it("covers the full truth table, paid > pioneer > manual for the label", () => {
    const cases: Array<[SchoolPlan, boolean, boolean, boolean, string]> = [
      // plan, pioneerActive, manualSwitchOn, entitled, source
      ["STARTER", true, true, true, "paid"],
      ["STARTER", true, false, true, "paid"],
      ["STARTER", false, true, true, "paid"],
      ["STARTER", false, false, true, "paid"],
      ["FREE", true, true, true, "pioneer"],
      ["FREE", true, false, true, "pioneer"],
      ["FREE", false, true, true, "manual"],
      ["FREE", false, false, false, "none"],
    ];
    for (const [plan, pioneerActive, manualSwitchOn, entitled, source] of cases) {
      expect(resolveEntitlement({ plan, pioneerActive, manualSwitchOn })).toEqual({
        entitled,
        source,
      });
    }
  });
});

describe("schoolEntitlement", () => {
  const row = (over: Partial<EntitlementSchoolRow> = {}): EntitlementSchoolRow => ({
    plan: "FREE",
    pioneerGrantedAt: null,
    pioneerEndsAt: null,
    ...over,
  });

  it("entitles a pioneer-active free school with the manual switch off, without consulting it", async () => {
    const isOn = vi.fn(async () => false);
    await expect(
      schoolEntitlement(
        async () => row({ pioneerGrantedAt: PAST, pioneerEndsAt: FUTURE }),
        { isOn },
        "school-1",
        "hr",
        NOW,
      ),
    ).resolves.toEqual({ entitled: true, plan: "FREE", source: "pioneer" });
    // Paid/pioneer never consult the switch, so FEATURES_DISABLED=<key>
    // still kills only the manual path.
    expect(isOn).not.toHaveBeenCalled();
  });

  it("reports an ended pioneer school with the switch on as manual, and off as none", async () => {
    const ended = async () => row({ pioneerGrantedAt: PAST, pioneerEndsAt: PAST });
    await expect(
      schoolEntitlement(ended, { isOn: async () => true }, "school-1", "branches", NOW),
    ).resolves.toEqual({ entitled: true, plan: "FREE", source: "manual" });
    await expect(
      schoolEntitlement(ended, { isOn: async () => false }, "school-1", "branches", NOW),
    ).resolves.toEqual({ entitled: false, plan: "FREE", source: "none" });
  });

  it("paid wins the label even while pioneer is active, switch unconsulted", async () => {
    const isOn = vi.fn(async () => true);
    await expect(
      schoolEntitlement(
        async () => row({ plan: "GROWTH", pioneerGrantedAt: PAST }),
        { isOn },
        "school-1",
        "hr",
        NOW,
      ),
    ).resolves.toEqual({ entitled: true, plan: "GROWTH", source: "paid" });
    expect(isOn).not.toHaveBeenCalled();
  });

  it("a missing school row reads as Free, not pioneer, switch still consulted", async () => {
    await expect(
      schoolEntitlement(async () => null, { isOn: async () => true }, "gone", "hr", NOW),
    ).resolves.toEqual({ entitled: true, plan: "FREE", source: "manual" });
    await expect(
      schoolEntitlement(async () => null, { isOn: async () => false }, "gone", "hr", NOW),
    ).resolves.toEqual({ entitled: false, plan: "FREE", source: "none" });
  });
});
