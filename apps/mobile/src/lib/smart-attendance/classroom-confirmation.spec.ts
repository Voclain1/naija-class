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

  it("replay after no correction keeps normal success feedback", () => {
    const feedback = describeConfirmResult(result({ replayed: true }));
    expect(feedback.confirmed).toBe(true);
    expect(feedback.tone).toBe("info");
    expect(feedback.text).toContain("already recorded from that scan");
    expect(feedback.text).toContain("confirmed in class");
  });

  it("replay after correction to ABSENT reports the correction, not a confirmation", () => {
    const feedback = describeConfirmResult(result({
      replayed: true, classroomStatus: "ABSENT", confirmationSource: "MANUAL_REGISTER",
    }));
    expect(feedback.confirmed).toBe(false);
    expect(feedback.tone).toBe("warning");
    expect(feedback.text).toContain("confirmation was recorded earlier");
    expect(feedback.text).toContain("corrected to absent");
    expect(feedback.text).not.toContain("Confirmed in class");
  });

  it("replay after correction to EXCUSED reports the correction, not a confirmation", () => {
    const feedback = describeConfirmResult(result({
      replayed: true, classroomStatus: "EXCUSED", confirmationSource: "MANUAL_REGISTER",
    }));
    expect(feedback.confirmed).toBe(false);
    expect(feedback.text).toContain("corrected to excused");
    expect(feedback.text).not.toContain("Confirmed in class");
  });

  it("quick-roster replay follows the same correction accuracy rules", () => {
    const stillPresent = describeConfirmResult(result({
      source: "QUICK_ROSTER", confirmationSource: "QUICK_ROSTER", replayed: true,
    }));
    expect(stillPresent.confirmed).toBe(true);
    expect(stillPresent.text).toContain("quick-roster confirmation");

    const corrected = describeConfirmResult(result({
      source: "QUICK_ROSTER", replayed: true,
      classroomStatus: "ABSENT", confirmationSource: "MANUAL_REGISTER",
    }));
    expect(corrected.confirmed).toBe(false);
    expect(corrected.text).toContain("corrected to absent");
    expect(corrected.text).not.toContain("Confirmed in class");
  });

  it("replay after re-marking present or late describes the current register honestly", () => {
    const remarked = describeConfirmResult(result({
      replayed: true, classroomStatus: "PRESENT", confirmationSource: "MANUAL_REGISTER",
    }));
    expect(remarked.confirmed).toBe(true);
    expect(remarked.text).toContain("now shows them present in the register");

    const late = describeConfirmResult(result({
      replayed: true, classroomStatus: "LATE", confirmationSource: "MANUAL_REGISTER",
    }));
    expect(late.confirmed).toBe(true);
    expect(late.text).toContain("marked late");

    const alreadyCorrected = describeConfirmResult(result({
      outcome: "ALREADY_CONFIRMED", replayed: true,
      classroomStatus: "ABSENT", confirmationSource: "MANUAL_REGISTER",
    }));
    expect(alreadyCorrected.confirmed).toBe(false);
    expect(alreadyCorrected.text).toContain("already confirmed earlier");
    expect(alreadyCorrected.text).toContain("corrected to absent");
  });

  it("explains a conflict as a register correction, never an overwrite", () => {
    const feedback = describeConfirmResult(result({ outcome: "CONFLICT", classroomStatus: "ABSENT" }));
    expect(feedback.text).toContain("marked absent");
    expect(feedback.text).toContain("Correct the register");
  });

  it("replay with no current mark never reports the student as currently confirmed", () => {
    const confirmed = describeConfirmResult(result({
      replayed: true, classroomStatus: null, confirmationSource: null, confirmedAt: null,
    }));
    expect(confirmed.confirmed).toBe(false);
    expect(confirmed.tone).toBe("warning");
    expect(confirmed.text).toContain("confirmation was recorded earlier");
    expect(confirmed.text).toContain("no longer has a mark");
    expect(confirmed.text).not.toContain("Confirmed in class");

    const already = describeConfirmResult(result({
      outcome: "ALREADY_CONFIRMED", replayed: true,
      classroomStatus: null, confirmationSource: null, confirmedAt: null,
    }));
    expect(already.confirmed).toBe(false);
    expect(already.text).toContain("already confirmed earlier");
    expect(already.text).toContain("no longer has a mark");
    expect(already.text).not.toContain("Confirmed in class");

    const roster = describeConfirmResult(result({
      source: "QUICK_ROSTER", replayed: true,
      classroomStatus: null, confirmationSource: null, confirmedAt: null,
    }));
    expect(roster.confirmed).toBe(false);
    expect(roster.text).toContain("no longer has a mark");
  });

  it("conflict replay with no current mark does not call the student absent", () => {
    const feedback = describeConfirmResult(result({
      outcome: "CONFLICT", replayed: true,
      classroomStatus: null, confirmationSource: null, confirmedAt: null,
    }));
    expect(feedback.confirmed).toBe(false);
    expect(feedback.text).toContain("original attempt hit a register conflict");
    expect(feedback.text).toContain("no register mark currently stands");
    expect(feedback.text).toContain("did not confirm them");
    expect(feedback.text).toContain("check the class register");
    expect(feedback.text).not.toContain("absent");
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
