import { describe, expect, it } from "vitest";

import {
  canSeeStudentWalletAnnouncement,
  studentWalletAnnouncementKey,
} from "./student-wallet-announcement";

describe("student wallet announcement", () => {
  it("shows only to owner, admin and bursar", () => {
    for (const role of ["owner", "admin", "bursar"]) {
      expect(canSeeStudentWalletAnnouncement([role])).toBe(true);
    }
    for (const role of ["teacher", "principal", "head_teacher", "secretary"]) {
      expect(canSeeStudentWalletAnnouncement([role])).toBe(false);
    }
    expect(canSeeStudentWalletAnnouncement(["teacher", "bursar"])).toBe(true);
    expect(canSeeStudentWalletAnnouncement([])).toBe(false);
  });

  it("keys dismissal by school and user", () => {
    expect(studentWalletAnnouncementKey("school-a", "user-a")).not.toBe(
      studentWalletAnnouncementKey("school-a", "user-b"),
    );
    expect(studentWalletAnnouncementKey("school-a", "user-a")).not.toBe(
      studentWalletAnnouncementKey("school-b", "user-a"),
    );
  });
});
