import { describe, expect, it } from "vitest";

import {
  REPORT_CARD_APPROVER_ROLES,
  REPORT_CARD_FORM_REVIEW_ROLES,
} from "./report-card-workflow.service";

// Sprint 3 CONFIRMED deputy scope: deputies approve/release (incl.
// promotion, principal note, accessMode) with Principal/Head; HOD
// form-review whole-school.
describe("report card workflow roles", () => {
  it("approve/release/promotion/principal-note include deputies", () => {
    expect(REPORT_CARD_APPROVER_ROLES).toEqual([
      "owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher",
    ]);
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
