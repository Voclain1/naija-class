import { describe, expect, it } from "vitest";

import { invitationRoleLabel, PERMISSIONS_MATRIX, STAFF_ROLE_OPTIONS } from "./role-labels";

describe("role labels (#626)", () => {
  it("filter vocabulary includes Head Teacher and Principal", () => {
    const keys = STAFF_ROLE_OPTIONS.map((r) => r.key);
    expect(keys).toContain("head_teacher");
    expect(keys).toContain("principal");
    expect(keys).toContain("vice_principal");
    for (const k of ["assistant_head_teacher", "hod_coordinator", "exam_officer", "guidance_counsellor", "secretary"]) expect(keys).toContain(k);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it("appointment is shown alongside the main role, never instead of it", () => {
    expect(invitationRoleLabel("teacher", ["head_teacher"])).toBe("Teacher + Head Teacher (Headmistress/Headmaster)");
    expect(invitationRoleLabel("admin", ["principal"])).toBe("Administrator + Principal");
    expect(invitationRoleLabel("teacher", ["vice_principal"])).toBe("Teacher + Vice Principal");
    expect(invitationRoleLabel("teacher", ["assistant_head_teacher"])).toBe("Teacher + Assistant Head Teacher");
    expect(invitationRoleLabel("secretary", ["guidance_counsellor"])).toBe("Secretary / Admin Officer + Guidance Counsellor");
    expect(invitationRoleLabel("bursar")).toBe("Bursar");
  });
  it("matrix explains appointments need a main role", () => {
    const row = PERMISSIONS_MATRIX.find((r) => r.job.includes("extra duty"));
    expect(row?.cannot).toMatch(/main role/);
  });
});
