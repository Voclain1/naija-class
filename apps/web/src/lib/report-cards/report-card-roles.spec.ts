import { describe, expect, it } from "vitest";

import { reportCardRoleFlags } from "./report-card-roles";

describe("reportCardRoleFlags", () => {
  it("deputies approve/release but never see promotion or principal-note controls", () => {
    for (const deputy of ["vice_principal", "assistant_head_teacher"]) {
      const flags = reportCardRoleFlags(["teacher", deputy]);
      expect(flags.canApproveRelease).toBe(true);
      expect(flags.canPrincipalOnly).toBe(false);
      expect(flags.canManage).toBe(false);
      expect(flags.canReadWholeSchool).toBe(true);
      // A deputy who is not this arm's form teacher gets no form-review
      // button (the API would 403); as form teacher they do.
      expect(flags.canFormReview).toBe(false);
      expect(reportCardRoleFlags(["teacher", deputy], { openedAsFormTeacher: true }).canFormReview).toBe(true);
    }
  });

  it("principal/head get promotion + note and approve/release, not build/render", () => {
    for (const key of ["principal", "head_teacher"]) {
      const flags = reportCardRoleFlags(["teacher", key]);
      expect(flags.canPrincipalOnly).toBe(true);
      expect(flags.canApproveRelease).toBe(true);
      expect(flags.canManage).toBe(false);
      expect(flags.canFormReview).toBe(false);
    }
  });

  it("owner/admin manage everything; HOD form-reviews, Exam Officer only reads", () => {
    expect(reportCardRoleFlags(["owner"])).toEqual({
      canManage: true,
      canApproveRelease: true,
      canPrincipalOnly: true,
      canFormReview: true,
      canReadWholeSchool: true,
    });
    const hod = reportCardRoleFlags(["teacher", "hod_coordinator"]);
    expect(hod.canFormReview).toBe(true);
    expect(hod.canApproveRelease).toBe(false);
    expect(hod.canReadWholeSchool).toBe(true);
    const exam = reportCardRoleFlags(["teacher", "exam_officer"]);
    expect(exam.canFormReview).toBe(false);
    expect(exam.canApproveRelease).toBe(false);
    expect(exam.canReadWholeSchool).toBe(true);
  });

  it("a plain teacher only form-reviews their own arm", () => {
    expect(reportCardRoleFlags(["teacher"]).canReadWholeSchool).toBe(false);
    expect(reportCardRoleFlags(["teacher"]).canFormReview).toBe(false);
    expect(reportCardRoleFlags(["teacher"], { openedAsFormTeacher: true }).canFormReview).toBe(true);
  });
});
