import { describe, expect, it } from "vitest";

import { switchLandingUrl } from "./switch-navigation";

describe("switchLandingUrl", () => {
  it("crosses to the other branch's own address", () => {
    expect(
      switchLandingUrl(
        "standard-model-college",
        "https://standard-nursery.schoolkit.ng/staff/students",
      ),
    ).toContain("https://standard-model-college.schoolkit.ng/");
  });

  it("stays on the shared app host", () => {
    expect(
      switchLandingUrl("standard-model-college", "https://app.schoolkit.ng/staff/students"),
    ).not.toContain("standard-model-college.schoolkit.ng");
  });

  it("stays put in local dev", () => {
    expect(switchLandingUrl("any-school", "http://localhost:3001/students")).toContain(
      "/dashboard",
    );
  });
});
