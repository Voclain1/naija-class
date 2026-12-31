import { describe, expect, it } from "vitest";
import { SUPPORT_SETUP_PERMISSIONS, supportRouteAllowed } from "./support-access";

describe("platform support access scope", () => {
  it("allows setup routes only", () => {
    expect(supportRouteAllowed("PATCH", "/schools/me")).toBe(true);
    expect(supportRouteAllowed("POST", "/schools/me/logo")).toBe(true);
    expect(supportRouteAllowed("POST", "/class-levels")).toBe(true);
    expect(supportRouteAllowed("POST", "/academic-years/abc/terms")).toBe(true);
    expect(supportRouteAllowed("POST", "/fee-items/band")).toBe(true);
    expect(supportRouteAllowed("GET", "/auth/me")).toBe(true);
    expect(supportRouteAllowed("POST", "/imports/students/upload")).toBe(true);
    expect(supportRouteAllowed("POST", "/imports/abc/mapping")).toBe(true);
    expect(supportRouteAllowed("POST", "/imports/abc/commit")).toBe(true);
    expect(supportRouteAllowed("GET", "/imports/abc")).toBe(true);
    expect(supportRouteAllowed("GET", "/schools/me/admission-numbers")).toBe(true);
    expect(supportRouteAllowed("PATCH", "/schools/me/admission-numbers")).toBe(true);
    expect(supportRouteAllowed("POST", "/class-levels/abc/class-arms")).toBe(true);
    expect(supportRouteAllowed("GET", "/subjects")).toBe(true);
    expect(supportRouteAllowed("POST", "/subjects/bulk")).toBe(true);
    expect(supportRouteAllowed("POST", "/class-levels/abc/class-subjects/bulk")).toBe(true);
    expect(supportRouteAllowed("GET", "/promotions/preview")).toBe(true);
    expect(supportRouteAllowed("POST", "/promotions/commit")).toBe(true);
    // Staff + parents onboarding (2026-12-31).
    expect(supportRouteAllowed("GET", "/staff")).toBe(true);
    expect(supportRouteAllowed("GET", "/users")).toBe(true);
    expect(supportRouteAllowed("GET", "/users/invitations")).toBe(true);
    expect(supportRouteAllowed("POST", "/users/invite")).toBe(true);
    expect(supportRouteAllowed("POST", "/users/invitations/abc/resend")).toBe(true);
    expect(supportRouteAllowed("POST", "/users/invitations/abc/revoke")).toBe(true);
    expect(supportRouteAllowed("POST", "/staff-join/links")).toBe(true);
    expect(supportRouteAllowed("GET", "/staff-join/requests")).toBe(true);
    expect(supportRouteAllowed("POST", "/staff-join/requests/abc/approve")).toBe(true);
    expect(supportRouteAllowed("GET", "/guardians")).toBe(true);
    expect(supportRouteAllowed("POST", "/guardians/abc/invite")).toBe(true);
    expect(supportRouteAllowed("POST", "/parent-join/links")).toBe(true);
    expect(supportRouteAllowed("GET", "/parent-join/requests")).toBe(true);
    expect(supportRouteAllowed("POST", "/parent-join/requests/bulk-approve-strong")).toBe(true);
    expect(supportRouteAllowed("POST", "/parent-join/requests/abc/approve")).toBe(true);
    expect(supportRouteAllowed("POST", "/parent-join/requests/abc/unlink")).toBe(true);
  });
  it("refuses PII, health, payroll, finance and deletes", () => {
    for (const [m, p] of [["GET","/students"],["POST","/imports/guardians/upload"],["POST","/imports/teachers/upload"],["DELETE","/imports/abc"],["GET","/health/records"],["GET","/hr/payroll"],["POST","/payments"],["GET","/invoices"],["DELETE","/terms/abc"],["DELETE","/class-levels/abc"],["GET","/schools/me/paystack"],["PATCH","/schools/me/bank-account"],["DELETE","/schools/me/admission-numbers"],["GET","/subject-hides"],["GET","/promotions"],["DELETE","/promotions/commit"],["GET","/staff/abc"],["GET","/staff/abc/activity"],["GET","/staff/roles"],["PATCH","/staff/abc"],["POST","/staff/abc/roles"],["POST","/staff/abc/suspend"],["POST","/staff/abc/sessions/revoke"],["POST","/guardians"],["PATCH","/guardians/abc"],["DELETE","/guardians/abc"],["GET","/guardians/abc"],["POST","/students/abc/guardians"],["POST","/guardians/abc/portal/deactivate"],["POST","/guardians/abc/portal/reactivate"],["POST","/guardians/abc/portal/send-password-reset"]] as const) {
      expect(supportRouteAllowed(m, p)).toBe(false);
    }
  });
  it("permissions exclude sensitive areas", () => {
    const joined = SUPPORT_SETUP_PERMISSIONS.join(" ");
    for (const bad of ["health", "payroll", "payment", "invoice", "role.", "user.update", "user.deactivate", "guardian.create", "guardian.update", "guardian.delete", "teacher.import", "student.read", "student.create", "student.update", "student.delete"]) {
      expect(joined).not.toContain(bad);
    }
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("fee-item.create");
    expect(SUPPORT_SETUP_PERMISSIONS).not.toContain("fee-item.delete");
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("student.import");
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("promotion.read");
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("promotion.commit");
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("user.invite");
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("guardian.invite");
  });
});
