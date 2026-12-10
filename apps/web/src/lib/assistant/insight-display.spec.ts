import { describe, expect, it } from "vitest";
import { canShowCollectionAmounts, visibleAcademicClasses, visibleInsightCount } from "./insight-display";

describe("assistant insight privacy", () => {
  it("never expands a suppressed count and preserves zero", () => {
    expect([0, 1, 4, 5, "fewer than 5"].map(visibleInsightCount)).toEqual(["0", "fewer than 5", "fewer than 5", "5", "fewer than 5"]);
  });

  it("keeps amounts hidden when subtraction could expose small outstanding groups", () => {
    expect(canShowCollectionAmounts(4, 0)).toBe(false);
    expect(canShowCollectionAmounts(20, 2)).toBe(false);
    expect(canShowCollectionAmounts(20, "fewer than 5")).toBe(false);
    expect(canShowCollectionAmounts(20, 5)).toBe(true);
  });

  it("omits academic groups with too few released results", () => {
    expect(visibleAcademicClasses([{ releasedCount: 4 }, { releasedCount: 5 }])).toEqual([{ releasedCount: 5 }]);
  });
});
