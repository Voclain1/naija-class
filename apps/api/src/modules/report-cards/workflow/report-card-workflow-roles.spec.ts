import { describe, expect, it } from "vitest";

import {
  REPORT_CARD_APPROVER_ROLES,
  REPORT_CARD_FORM_REVIEW_ROLES,
  REPORT_CARD_PRINCIPAL_ONLY_ROLES,
} from "./report-card-workflow.service";

// Sprint 3 deputy scope + defaults (Voclain, 2026-12-18): deputies
// approve/release with Principal/Head, but promotion status and the
// principal's note are Principal/Head-only; HOD form-review whole-school.
describe("report card workflow roles", () => {
  it("approve/release include deputies", () => {
    expect(REPORT_CARD_APPROVER_ROLES).toEqual([
      "owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher",
    ]);
  });

  it("promotion status and principal note gate deputies out", () => {
    expect(REPORT_CARD_PRINCIPAL_ONLY_ROLES).toEqual([
      "owner", "admin", "principal", "head_teacher",
    ]);
    for (const role of ["vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer", "teacher"]) {
      expect(REPORT_CARD_PRINCIPAL_ONLY_ROLES, role).not.toContain(role);
    }
  });

  it("form review admits HOD, not deputies/exam/counsellor/secretary", () => {
    expect(REPORT_CARD_FORM_REVIEW_ROLES).toContain("hod_coordinator");
    for (const role of [
      "vice_principal", "assistant_head_teacher", "exam_officer",
      "guidance_counsellor", "secretary", "principal", "head_teacher",
    ]) {
      expect(REPORT_CARD_FORM_REVIEW_ROLES, role).not.toContain(role);
    }
  });
});
