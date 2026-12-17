import { describe, expect, it } from "vitest";

import { isAssessmentTeacherScoped } from "./assessment.service";
import {
  AGGREGATE_ROLES,
  AGGREGATE_STATUS_READ_ROLES,
  canAggregateArm,
} from "./aggregation.service";

// Sprint 3 per-role scope rules (B3): HOD/Exam whole-school READ/review,
// Exam whole-school aggregate, neither widens a teacher's score write.
describe("assessment duty scope", () => {
  it("teacher alone is scoped on reads and writes", () => {
    expect(isAssessmentTeacherScoped(["teacher"], true)).toBe(true);
    expect(isAssessmentTeacherScoped(["teacher"])).toBe(true);
  });

  it("HOD and Exam Officer read whole-school, appointment-only or with Teacher", () => {
    for (const duty of ["hod_coordinator", "exam_officer"]) {
      expect(isAssessmentTeacherScoped([duty], true)).toBe(false);
      expect(isAssessmentTeacherScoped(["teacher", duty], true)).toBe(false);
    }
  });

  it("Teacher+HOD/Exam stays scoped on score writes and sign-off", () => {
    expect(isAssessmentTeacherScoped(["teacher", "hod_coordinator"])).toBe(true);
    expect(isAssessmentTeacherScoped(["teacher", "exam_officer"])).toBe(true);
  });

  it("owner/admin are unscoped; unrelated duties gain nothing", () => {
    expect(isAssessmentTeacherScoped(["owner"])).toBe(false);
    expect(isAssessmentTeacherScoped(["admin", "teacher"])).toBe(false);
    expect(isAssessmentTeacherScoped(["guidance_counsellor"], true)).toBe(false);
    expect(isAssessmentTeacherScoped(["teacher", "guidance_counsellor"], true)).toBe(true);
  });
});

describe("aggregation duty scope", () => {
  it("Exam Officer aggregates any arm; HOD only reads status", () => {
    expect(canAggregateArm(["exam_officer"], "form-teacher", "exam-1", "aggregate")).toBe(true);
    expect(canAggregateArm(["teacher", "exam_officer"], "form-teacher", "exam-1", "aggregate")).toBe(true);
    expect(canAggregateArm(["hod_coordinator"], "form-teacher", "hod-1", "aggregate")).toBe(false);
    expect(canAggregateArm(["hod_coordinator"], "form-teacher", "hod-1", "status-read")).toBe(true);
    expect(canAggregateArm(["teacher", "hod_coordinator"], "form-teacher", "hod-1", "aggregate")).toBe(false);
  });

  it("form teacher aggregates own arm only; deputies/counsellor/secretary cannot", () => {
    expect(canAggregateArm(["teacher"], "t-1", "t-1", "aggregate")).toBe(true);
    expect(canAggregateArm(["teacher"], "t-2", "t-1", "aggregate")).toBe(false);
    for (const role of ["vice_principal", "assistant_head_teacher", "guidance_counsellor", "secretary"]) {
      expect(canAggregateArm([role], null, "u-1", "aggregate"), role).toBe(false);
      expect(canAggregateArm([role], null, "u-1", "status-read"), role).toBe(false);
    }
    expect(canAggregateArm(["principal"], null, "u-1", "aggregate")).toBe(false);
  });

  it("gate lists match the rule", () => {
    expect(AGGREGATE_ROLES).toContain("exam_officer");
    expect(AGGREGATE_ROLES).not.toContain("hod_coordinator");
    expect(AGGREGATE_STATUS_READ_ROLES).toContain("hod_coordinator");
  });
});
