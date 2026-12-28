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
  });
  it("refuses PII, health, payroll, finance and deletes", () => {
    for (const [m, p] of [["GET","/students"],["POST","/imports/guardians/upload"],["POST","/imports/teachers/upload"],["DELETE","/imports/abc"],["GET","/health/records"],["GET","/hr/payroll"],["POST","/payments"],["GET","/invoices"],["DELETE","/terms/abc"],["DELETE","/class-levels/abc"],["POST","/users/invite"],["GET","/guardians"],["GET","/schools/me/paystack"],["PATCH","/schools/me/bank-account"],["DELETE","/schools/me/admission-numbers"],["GET","/staff"],["GET","/subject-hides"],["GET","/promotions"],["DELETE","/promotions/commit"]] as const) {
      expect(supportRouteAllowed(m, p)).toBe(false);
    }
  });
  it("permissions exclude sensitive areas", () => {
    const joined = SUPPORT_SETUP_PERMISSIONS.join(" ");
    for (const bad of ["guardian", "health", "payroll", "payment", "invoice", "user.", "role", "student.read", "student.create", "student.update", "student.delete"]) {
      expect(joined).not.toContain(bad);
    }
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("fee-item.create");
    expect(SUPPORT_SETUP_PERMISSIONS).not.toContain("fee-item.delete");
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("student.import");
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("promotion.read");
    expect(SUPPORT_SETUP_PERMISSIONS).toContain("promotion.commit");
  });
});
