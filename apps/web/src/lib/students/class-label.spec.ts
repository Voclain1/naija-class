import { describe, expect, it } from "vitest";

import { classLabel } from "./class-label";

describe("classLabel", () => {
  it("does not repeat the level when the arm name already carries it", () => {
    expect(classLabel("Primary 1", "Primary 1A")).toBe("Primary 1A");
    expect(classLabel("primary 1", "Primary 1A")).toBe("Primary 1A");
  });

  it("joins level and arm when the arm is just a letter", () => {
    expect(classLabel("Primary 1", "A")).toBe("Primary 1 A");
    expect(classLabel("JSS 2", "Gold")).toBe("JSS 2 Gold");
  });

  it("falls back to whichever name exists", () => {
    expect(classLabel("Primary 1", "")).toBe("Primary 1");
    expect(classLabel("", "Primary 1A")).toBe("Primary 1A");
  });
});
