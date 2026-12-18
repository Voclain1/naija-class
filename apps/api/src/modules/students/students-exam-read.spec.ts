import { describe, expect, it } from "vitest";

import {
  STUDENT_READ_ROLES,
  isExamOfficerOnlyStudentRead,
  minimiseStudentDtoForExamOfficer,
} from "./students.service";

// Sprint 3 (M8): Exam Officer roster read is minimised — no full bio, no
// guardian contacts — unless they also hold a full-read role.
describe("exam officer student read", () => {
  it("minimises exam-only and Teacher+Exam, not full-read combinations", () => {
    expect(isExamOfficerOnlyStudentRead(["exam_officer"])).toBe(true);
    expect(isExamOfficerOnlyStudentRead(["teacher", "exam_officer"])).toBe(true);
    expect(isExamOfficerOnlyStudentRead(["exam_officer", "secretary"])).toBe(false);
    expect(isExamOfficerOnlyStudentRead(["exam_officer", "guidance_counsellor"])).toBe(false);
    expect(isExamOfficerOnlyStudentRead(["exam_officer", "vice_principal"])).toBe(false);
    expect(isExamOfficerOnlyStudentRead(["secretary"])).toBe(false);
    expect(STUDENT_READ_ROLES).toContain("exam_officer");
    expect(STUDENT_READ_ROLES).not.toContain("hod_coordinator");
  });

  it("keeps roster identity, nulls bio/contact fields", () => {
    const dto = {
      id: "s-1", admissionNumber: "A001", firstName: "Ada", middleName: null,
      lastName: "Bello", dateOfBirth: new Date("2014-01-01"), gender: "FEMALE",
      photoUrl: null, hasPhoto: true, address: "1 Street", phone: "0800",
      email: "a@example.test", religion: "X", stateOfOrigin: "Lagos",
      nationality: "Nigerian", status: "ACTIVE", admittedAt: new Date(),
      withdrawnAt: null, graduatedAt: null, notes: "private",
      createdAt: new Date(), updatedAt: new Date(),
    } as never;
    const minimised = minimiseStudentDtoForExamOfficer(dto) as Record<string, unknown>;
    expect(minimised.id).toBe("s-1");
    expect(minimised.admissionNumber).toBe("A001");
    expect(minimised.firstName).toBe("Ada");
    expect(minimised.hasPhoto).toBe(true);
    for (const field of [
      "dateOfBirth", "address", "phone", "email", "religion",
      "stateOfOrigin", "nationality", "admittedAt", "notes",
      "createdAt", "updatedAt",
    ]) {
      expect(minimised[field], field).toBeNull();
    }
  });
});
