import { describe, expect, it } from "vitest";

import {
  DEPUTY_OVERSIGHT_PERMISSIONS,
  EXAM_OFFICER_PERMISSIONS,
  HOD_COORDINATOR_PERMISSIONS,
  SCHOOL_OVERSIGHT_PERMISSIONS,
} from "@school-kit/types";

import { GRADING_CHANGE_WRITE_ROLES, canRunAcademicChangeKind } from "../academic-changes/academic-changes.service";
import { GRADING_SCHEME_READ_ROLES, GRADING_SCHEME_WRITE_ROLES } from "./grading.service";

// Sprint 3 defaults (Voclain, 2026-12-18): the HOD reviews/flags results
// but cannot change the grading scheme; the Exam Officer, Principal and
// Head Teacher can. Deputies read the scheme only.
describe("grading scheme authority", () => {
  it("write roles are owner/admin/Principal/Head/Exam — never HOD or deputies", () => {
    expect([...GRADING_SCHEME_WRITE_ROLES]).toEqual([
      "owner", "admin", "principal", "head_teacher", "exam_officer",
    ]);
    for (const role of ["hod_coordinator", "vice_principal", "assistant_head_teacher", "teacher", "guidance_counsellor", "secretary"]) {
      expect(GRADING_SCHEME_WRITE_ROLES, role).not.toContain(role);
    }
  });

  it("HOD and deputies read the scheme; only Exam/Principal/Head bundles write it", () => {
    for (const bundle of [HOD_COORDINATOR_PERMISSIONS, DEPUTY_OVERSIGHT_PERMISSIONS]) {
      expect(bundle).toContain("grading-scheme.read");
      for (const write of [
        "grading-scheme.update", "grading-component.create",
        "grading-component.update", "grading-component.delete", "grade-boundary.update",
      ]) {
        expect(bundle, write).not.toContain(write);
      }
    }
    for (const bundle of [EXAM_OFFICER_PERMISSIONS, SCHOOL_OVERSIGHT_PERMISSIONS]) {
      expect(bundle).toContain("grading-scheme.update");
      expect(bundle).toContain("grade-boundary.update");
    }
    expect(GRADING_SCHEME_READ_ROLES).toContain("hod_coordinator");
    expect(GRADING_SCHEME_READ_ROLES).toContain("vice_principal");
  });

  it("academic-changes write list mirrors the grading service list", () => {
    expect([...GRADING_CHANGE_WRITE_ROLES]).toEqual([...GRADING_SCHEME_WRITE_ROLES]);
  });

  it("academic-changes pipeline: grading kinds widen, other kinds stay owner/admin", () => {
    for (const role of ["principal", "head_teacher", "exam_officer"]) {
      for (const kind of ["GRADING_SCHEME_CHANGE", "GRADE_BOUNDARY_CHANGE", "GRADING_OVERRIDE_CHANGE"]) {
        expect(canRunAcademicChangeKind([role], kind), `${role}/${kind}`).toBe(true);
      }
      for (const kind of ["TERM_SET_CURRENT", "STRUCTURE_REMOVE", "STRUCTURE_ARCHIVE", "ENROLMENT_REASSIGN", "RESULT_REOPEN", "SNAPSHOT_RESTORE"]) {
        expect(canRunAcademicChangeKind([role], kind), `${role}/${kind}`).toBe(false);
      }
    }
    for (const role of ["hod_coordinator", "vice_principal", "assistant_head_teacher", "teacher"]) {
      expect(canRunAcademicChangeKind([role], "GRADING_SCHEME_CHANGE"), role).toBe(false);
    }
    expect(canRunAcademicChangeKind(["owner"], "TERM_SET_CURRENT")).toBe(true);
    expect(canRunAcademicChangeKind(["admin"], "SNAPSHOT_RESTORE")).toBe(true);
    // A combined role acts through its strongest grant.
    expect(canRunAcademicChangeKind(["teacher", "exam_officer"], "GRADING_SCHEME_CHANGE")).toBe(true);
    expect(canRunAcademicChangeKind(["teacher", "hod_coordinator"], "GRADING_SCHEME_CHANGE")).toBe(false);
  });
});
