import { describe, expect, it } from "vitest";

import { switchLandingUrl } from "./switch-navigation";

describe("switchLandingUrl", () => {
  it("crosses to the other branch's own address", () => {
    expect(
      switchLandingUrl(
        "cedar-grove-college",
        "https://cedar-grove-nursery.schoolkit.ng/staff/students",
      ),
    ).toContain("https://cedar-grove-college.schoolkit.ng/");
  });

  it("stays on the shared app host", () => {
    expect(
      switchLandingUrl("cedar-grove-college", "https://app.schoolkit.ng/staff/students"),
    ).not.toContain("cedar-grove-college.schoolkit.ng");
  });

  it("stays put in local dev", () => {
    expect(switchLandingUrl("any-school", "http://localhost:3001/students")).toContain(
      "/dashboard",
    );
  });
});
