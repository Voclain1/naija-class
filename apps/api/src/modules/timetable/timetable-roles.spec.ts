import { describe, expect, it } from "vitest";

import {
  TIMETABLE_MANAGER_ROLES,
  TIMETABLE_READER_ROLES,
} from "./timetable.service";

// Sprint 3 (B3/M10): oversight + HOD read the whole-school timetable;
// managing it stays owner/admin.
describe("timetable roles", () => {
  it("readers include oversight deputies and HOD", () => {
    for (const role of [
      "principal", "head_teacher", "vice_principal",
      "assistant_head_teacher", "hod_coordinator",
    ]) {
      expect(TIMETABLE_READER_ROLES, role).toContain(role);
    }
  });

  it("exam/counsellor/secretary/teacher do not read the builder; managers are owner/admin", () => {
    for (const role of ["exam_officer", "guidance_counsellor", "secretary", "teacher"]) {
      expect(TIMETABLE_READER_ROLES, role).not.toContain(role);
    }
    expect(TIMETABLE_MANAGER_ROLES).toEqual(["owner", "admin"]);
  });
});
