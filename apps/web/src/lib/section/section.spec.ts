import { describe, expect, it } from "vitest";

import { SECTION_STAGES, sectionForStage, stageInSection } from "@school-kit/types";

import { parseSection } from "./section";

describe("school sections", () => {
  it("splits stages into Nursery/Primary and Secondary", () => {
    expect(SECTION_STAGES["nursery-primary"]).toEqual(["NURSERY", "KG", "PRIMARY"]);
    expect(SECTION_STAGES.secondary).toEqual(["JSS", "SSS"]);
    expect(sectionForStage("KG")).toBe("nursery-primary");
    expect(sectionForStage("SSS")).toBe("secondary");
  });
  it("all includes every stage", () => {
    expect(stageInSection("PRIMARY", "all")).toBe(true);
    expect(stageInSection("JSS", "nursery-primary")).toBe(false);
  });
  it("parse falls back to all", () => {
    expect(parseSection("secondary")).toBe("secondary");
    expect(parseSection("junk")).toBe("all");
    expect(parseSection(null)).toBe("all");
  });
});
