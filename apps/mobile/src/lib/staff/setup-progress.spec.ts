import { describe, expect, it } from "vitest";

import type { SetupStepDto, SetupStepKey, SetupStepTier } from "@school-kit/types";

import { setupProgress } from "./setup-progress";

function step(key: SetupStepKey, tier: SetupStepTier, done: boolean): SetupStepDto {
  return { key, tier, done, count: done ? 1 : 0, title: `Do ${key}`, why: "because", href: `/${key}`, actionLabel: "Go" };
}

// #632: one completion measure. The school profile is a checklist step, so
// it is counted here exactly once — the old client-side profile half that
// made the chip disagree with the checklist is gone.
describe("setupProgress", () => {
  it("counts required and recommended steps, profile step included once", () => {
    const p = setupProgress([
      step("students", "required", true),
      step("enrollments", "required", false),
      step("staff", "recommended", true),
      step("school-profile", "recommended", false),
    ]);
    expect(p).toMatchObject({ done: 2, total: 4, percent: 50 });
  });

  it("leaves optional steps out, so they never hold the number down", () => {
    const p = setupProgress([step("students", "required", true), step("guardians", "optional", false)]);
    expect(p).toMatchObject({ done: 1, total: 1, percent: 100, next: null });
  });

  it("never rounds up to 100 while something is still missing", () => {
    const steps = Array.from({ length: 300 }, (_, i) => step("students", "required", i > 0));
    expect(setupProgress(steps).percent).toBe(99);
  });

  it("points at required work first, then recommended, in checklist order", () => {
    expect(
      setupProgress([step("staff", "recommended", false), step("enrollments", "required", false)]).next,
    ).toEqual({ label: "Do enrollments", href: "/enrollments" });
    expect(setupProgress([step("school-profile", "recommended", false)]).next).toEqual({
      label: "Do school-profile",
      href: "/school-profile",
    });
  });
});
