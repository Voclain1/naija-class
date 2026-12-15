import { describe, expect, it } from "vitest";

import { ApiError, ApiNetworkError } from "../api/client";
import type { ClassroomConfirmResult, PresenceClassroomStudent } from "./api";
import {
  describeConfirmError,
  describeConfirmResult,
  selectAllUnmarked,
  selectableStudents,
  sourceLabel,
  toggleSelection,
} from "./classroom-confirmation";

const result = (patch: Partial<ClassroomConfirmResult>): ClassroomConfirmResult => ({
  outcome: "CONFIRMED",
  reason: null,
  replayed: false,
  day: "2026-12-16",
  classArmId: "arm-1",
  source: "STUDENT_QR",
  student: { studentId: "s1", displayName: "Fictional Ada", admissionNumber: "A1" },
  classroomStatus: "PRESENT",
  confirmationSource: "STUDENT_QR",
  confirmedAt: "2026-12-16T07:00:00.000Z",
  ...patch,
});

const student = (patch: Partial<PresenceClassroomStudent>): PresenceClassroomStudent => ({
  studentId: "s1",
  displayName: "Fictional Ada",
  admissionNumber: "A1",
  classroomStatus: null,
  confirmationSource: null,
  confirmedByName: null,
  confirmedAt: null,
  gateArrivedAt: null,
  gateLateMinutes: null,
  ...patch,
});

describe("classroom confirmation feedback", () => {
  it("only calls server-confirmed outcomes confirmed", () => {
    expect(describeConfirmResult(result({})).confirmed).toBe(true);
    expect(describeConfirmResult(result({ outcome: "ALREADY_CONFIRMED" })).confirmed).toBe(true);
    expect(describeConfirmResult(result({ outcome: "CONFLICT", classroomStatus: "ABSENT" })).confirmed).toBe(false);
    expect(describeConfirmResult(result({ outcome: "REJECTED", reason: "WRONG_CLASS" })).confirmed).toBe(false);
  });

  it("names every rejection reason distinctly", () => {
    const reasons = [
      "CARD_REVOKED", "CARD_REPLACED", "CARD_EXPIRED", "CARD_NOT_STUDENT",
      "STUDENT_INACTIVE", "WRONG_CLASS", "NOT_ON_ROSTER",
    ] as const;
    const texts = reasons.map((reason) =>
      describeConfirmResult(result({ outcome: "REJECTED", reason })).text);
    expect(new Set(texts).size).toBe(reasons.length);
    expect(texts[0]).toContain("cancelled");
    expect(texts[1]).toContain("replaced");
    expect(texts[2]).toContain("expired");
    expect(texts[5]).toContain("not in this class");
  });

  it("explains a conflict as a register correction, never an overwrite", () => {
    const feedback = describeConfirmResult(result({ outcome: "CONFLICT", classroomStatus: "ABSENT" }));
    expect(feedback.text).toContain("marked absent");
    expect(feedback.text).toContain("Correct the register");
  });

  it("distinguishes invalid, wrong-school, unauthorised and network failures", () => {
    expect(describeConfirmError(new ApiError(404, { code: "CLASSROOM_CARD_INVALID", message: "x" })).text)
      .toContain("not a SchoolKit ID card");
    expect(describeConfirmError(new ApiError(404, { code: "CLASSROOM_CARD_WRONG_SCHOOL", message: "x" })).text)
      .toContain("another school");
    expect(describeConfirmError(new ApiError(403, { code: "FORBIDDEN", message: "x" })).text)
      .toContain("Only the form teacher");
    const network = describeConfirmError(new ApiNetworkError());
    expect(network.confirmed).toBe(false);
    expect(network.text).toContain("nothing was confirmed yet");
    expect(network.text).toContain("cannot confirm twice");
  });

  it("quick roster selects only unmarked students, and only on demand", () => {
    const students = [
      student({ studentId: "s1" }),
      student({ studentId: "s2", classroomStatus: "PRESENT", confirmationSource: "STUDENT_QR" }),
      student({ studentId: "s3", classroomStatus: "ABSENT", confirmationSource: "MANUAL_REGISTER" }),
      student({ studentId: "s4" }),
    ];
    expect(selectableStudents(students).map((s) => s.studentId)).toEqual(["s1", "s4"]);
    expect([...selectAllUnmarked(students)]).toEqual(["s1", "s4"]);
    expect([...toggleSelection(new Set(["s1"]), "s1")]).toEqual([]);
    expect([...toggleSelection(new Set(), "s4")]).toEqual(["s4"]);
  });

  it("labels confirmation sources for the roster", () => {
    expect(sourceLabel("STUDENT_QR")).toBe("by QR card");
    expect(sourceLabel("QUICK_ROSTER")).toBe("by quick roster");
    expect(sourceLabel("MANUAL_REGISTER")).toBe("in the register");
    expect(sourceLabel(null)).toBeNull();
  });
});
