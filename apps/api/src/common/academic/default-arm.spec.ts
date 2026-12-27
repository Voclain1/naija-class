import { describe, expect, it } from "vitest";

import { normalizeClassName, resolveClassInput, type ArmLike, type LevelLike } from "./default-arm";

// Win-Right shape: levels renamed to the school's own words, default arms
// still carrying their seeded names (renaming a level does not rename its
// arm), import rows naming the level.
const levels: LevelLike[] = [
  { id: "l-rec", name: "Reception", code: "reception", isActive: true },
  { id: "l-basic1", name: "Basic 1", code: "primary-1", isActive: true },
  { id: "l-js1", name: "JS 1", code: "jss-1", isActive: true },
  { id: "l-ss1", name: "SS 1", code: "sss-1", isActive: true },
];
const arms: ArmLike[] = [
  { id: "a-rec", name: "ReceptionA", code: "reception-a", isActive: true, classLevelId: "l-rec" },
  { id: "a-p1", name: "Primary 1A", code: "primary-1-a", isActive: true, classLevelId: "l-basic1" },
  { id: "a-j1", name: "JSS 1A", code: "jss-1-a", isActive: true, classLevelId: "l-js1" },
  { id: "a-s1", name: "SSS 1A", code: "sss-1-a", isActive: true, classLevelId: "l-ss1" },
  { id: "a-s1g", name: "SS1 Gold", code: "sss-1-gold", isActive: true, classLevelId: "l-ss1" },
];

describe("normalizeClassName", () => {
  it("treats spacing, punctuation and school synonyms as one class", () => {
    expect(normalizeClassName("Basic1")).toBe(normalizeClassName("Primary 1"));
    expect(normalizeClassName("JS1")).toBe(normalizeClassName("JSS 1"));
    expect(normalizeClassName("SS 1")).toBe(normalizeClassName("SSS1"));
    expect(normalizeClassName("Pre-nursery")).toBe("prenursery");
  });
});

describe("resolveClassInput", () => {
  it("resolves a level name to its seeded default arm", () => {
    expect(resolveClassInput(levels, arms, "Reception")).toMatchObject({ kind: "arm", armId: "a-rec" });
    expect(resolveClassInput(levels, arms, "Basic1")).toMatchObject({ kind: "arm", armId: "a-p1" });
    expect(resolveClassInput(levels, arms, "JS1")).toMatchObject({ kind: "arm", armId: "a-j1" });
  });

  it("level name still picks the default when extra arms exist; arm name picks the extra", () => {
    expect(resolveClassInput(levels, arms, "SS1")).toMatchObject({ kind: "arm", armId: "a-s1" });
    expect(resolveClassInput(levels, arms, "SS1 Gold")).toMatchObject({ kind: "arm", armId: "a-s1g" });
  });

  it("asks for the default arm to be created when a level has none", () => {
    const bare = arms.filter((a) => a.classLevelId !== "l-rec");
    expect(resolveClassInput(levels, bare, "Reception")).toMatchObject({
      kind: "create-default",
      level: { id: "l-rec" },
    });
  });

  it("errors clearly for unknown, inactive and multi-arm-without-default", () => {
    expect(resolveClassInput(levels, arms, "Basic 9")).toMatchObject({ kind: "error" });
    const noDefault = arms
      .filter((a) => a.id !== "a-s1")
      .concat({ id: "a-s1b", name: "SS1 Blue", code: "sss-1-blue", isActive: true, classLevelId: "l-ss1" });
    expect(resolveClassInput(levels, noDefault, "SS1")).toMatchObject({ kind: "error" });
  });
});
