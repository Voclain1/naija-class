import { describe, expect, it } from "vitest";

import { homeRouteForRoles } from "./home-route";

const roles = (...keys: string[]) =>
  keys.map((key) => ({ key })) as Parameters<typeof homeRouteForRoles>[0];

// Sprint 3 (M10): extra duties win home over the teacher dashboard;
// oversight deputies land on the leadership oversight dashboard.
describe("homeRouteForRoles", () => {
  it("oversight incl. deputies lands on dashboard, even with Teacher", () => {
    for (const role of ["principal", "head_teacher", "vice_principal", "assistant_head_teacher"]) {
      expect(homeRouteForRoles(roles("teacher", role)), role).toBe("/dashboard");
      expect(homeRouteForRoles(roles(role)), role).toBe("/dashboard");
    }
  });

  it("Teacher+HOD/Exam lands on results, Teacher+Counsellor on welfare", () => {
    expect(homeRouteForRoles(roles("teacher", "hod_coordinator"))).toBe("/reports");
    expect(homeRouteForRoles(roles("teacher", "exam_officer"))).toBe("/reports");
    expect(homeRouteForRoles(roles("teacher", "guidance_counsellor"))).toBe("/behaviour");
    expect(homeRouteForRoles(roles("hod_coordinator"))).toBe("/reports");
    expect(homeRouteForRoles(roles("exam_officer"))).toBe("/reports");
    expect(homeRouteForRoles(roles("guidance_counsellor"))).toBe("/behaviour");
  });

  it("plain teacher and base roles keep their home", () => {
    expect(homeRouteForRoles(roles("teacher"))).toBe("/teacher/dashboard");
    expect(homeRouteForRoles(roles("secretary"))).toBe("/admissions");
    expect(homeRouteForRoles(roles("bursar", "exam_officer"))).toBe("/finance/dashboard");
    expect(homeRouteForRoles(roles("owner", "teacher"))).toBe("/dashboard");
  });
});
