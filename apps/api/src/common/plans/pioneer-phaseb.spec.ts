import { describe, expect, it } from "vitest";
import { FREE_FEATURES, PAID_FEATURES, announcementEmailsPerDayFor, planFeatureAvailableForSchool } from "@school-kit/types";
import { assertPaidEntitlement } from "./entitlement.js";
const now = new Date("2027-02-01T00:00:00Z");
const pioneer = { plan: "FREE" as const, pioneerGrantedAt: new Date("2027-01-01Z"), pioneerEndsAt: new Date("2027-04-01Z") };
const expired = { ...pioneer, pioneerEndsAt: new Date("2027-01-15Z") };
describe("Phase B gate", () => {
  it("paid list includes decided features and store stays free", () => {
    expect(PAID_FEATURES).toEqual(expect.arrayContaining(["hr","branches","reportCardBranding","aiReportComments","aiMarkingFeedback","sectionSettlementRouting","cbt","aiAssistant"]));
    expect(PAID_FEATURES).not.toContain("store");
    expect(FREE_FEATURES).toContain("store");
  });
  it("pioneer gets report/AI features under enforce; expired/free do not; paid does", () => {
    for (const f of ["reportCardBranding","aiReportComments","aiMarkingFeedback"] as const) {
      expect(planFeatureAvailableForSchool(pioneer, f, "enforce", now)).toBe(true);
      expect(planFeatureAvailableForSchool(expired, f, "enforce", now)).toBe(false);
      expect(planFeatureAvailableForSchool({plan:"STARTER",pioneerGrantedAt:null,pioneerEndsAt:null}, f, "enforce", now)).toBe(true);
    }
  });
  it("pioneer announcement quota is Professional tier", () => {
    expect(announcementEmailsPerDayFor(pioneer, now)).toBe(2400);
    expect(announcementEmailsPerDayFor(expired, now)).toBe(200);
  });
  it.each(["cbt","section-settlement","ai-assistant"] as const)("%s refused for free under enforce, allowed pioneer/paid/warn", async (key) => {
    const switches = { isOn: async () => false };
    await expect(assertPaidEntitlement(async () => ({plan:"FREE",pioneerGrantedAt:null,pioneerEndsAt:null}), switches, "s", key, key, "enforce")).rejects.toThrow(/paid plans and for Pioneer/);
    await expect(assertPaidEntitlement(async () => pioneer, switches, "s", key, key, "enforce")).resolves.toBeUndefined();
    await expect(assertPaidEntitlement(async () => ({plan:"GROWTH",pioneerGrantedAt:null,pioneerEndsAt:null}), switches, "s", key, key, "enforce")).resolves.toBeUndefined();
    await expect(assertPaidEntitlement(async () => expired, switches, "s", key, key, "warn")).resolves.toBeUndefined();
  });
});
