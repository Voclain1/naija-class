import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import {
  applyStudentImportMappingSchema,
  parseStudentImportRow,
  submitClaimSchema,
} from "@school-kit/types";

import { AuthService } from "../auth/auth.service";
import { runStudentValidationEngine } from "../imports/validate-students.engine";
import { commitStudentRow } from "../imports/workers/commit-students.row";
import { AdmissionNumberSettingsService } from "../schools/admission-number-settings.service";
import { ParentCompletionService } from "./parent-completion.service";

// Parent completion (docs/modules/parent-completion.md) — real DB, real RLS.
// A name+class+gender import, a claim link, the approval queue, the portal
// proposal path, per-class completeness, and cross-tenant isolation of the
// two new tables.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0");
  return `+23486${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

describe("parent completion", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const reqCtx = { ipAddress: "127.0.0.1" };
  const authService = new AuthService();
  const service = new ParentCompletionService();
  const settings = new AdmissionNumberSettingsService();
  const schoolIds = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  async function school(suffix: string) {
    const signed = await authService.signupOwner(
      {
        schoolName: `Parent Completion ${suffix}`,
        schoolSlug: `pc-${suffix}-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `pc-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "correct-horse-battery-staple",
        ndprConsent: true,
      },
      { ipAddress: "127.0.0.1", userAgent: "vitest" },
    );
    schoolIds.add(signed.school.id);
    await basePrisma.school.update({
      where: { id: signed.school.id },
      data: { status: "ACTIVE", onboardingStep: 5 },
    });
    return {
      schoolId: signed.school.id,
      authCtx: { sessionId: "sess", userId: signed.user.id, schoolId: signed.school.id },
    };
  }

  async function classSetup(schoolId: string, suffix: string) {
    return withTenant(schoolId, async (db) => {
      const ay = await db.academicYear.create({
        data: {
          schoolId,
          label: `2025/26-${suffix}`,
          startDate: new Date("2025-09-01"),
          endDate: new Date("2026-07-31"),
          isCurrent: true,
        },
      });
      const term = await db.term.create({
        data: {
          schoolId,
          academicYearId: ay.id,
          sequence: 1,
          name: "First Term",
          startDate: new Date("2025-09-01"),
          endDate: new Date("2025-12-15"),
          isCurrent: true,
        },
      });
      const level = await db.classLevel.findFirstOrThrow({
        where: { schoolId },
        orderBy: { orderIndex: "asc" },
      });
      const arm = await db.classArm.create({
        data: { schoolId, classLevelId: level.id, name: "Basic 1", code: `basic-1-${suffix}` },
      });
      return { termId: term.id, academicYearId: ay.id, classArmId: arm.id };
    });
  }

  it("parses a name+class+gender row: fullName split, DOB unknown, no guardian needed", () => {
    const parsed = parseStudentImportRow(
      2,
      { "Full name": "Adaeze Chiamaka Okafor", Class: "Basic 1", Gender: "F" },
      { "Full name": "fullName", Class: "classArm", Gender: "gender" },
      { dateFormat: "YYYY-MM-DD", treatBlankAs: "skip" },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.row.parsedRow).toMatchObject({
      firstName: "Adaeze",
      middleName: "Chiamaka",
      lastName: "Okafor",
      gender: "FEMALE",
      classArm: "Basic 1",
      dateOfBirthUnknown: true,
    });
    expect(parsed.row.parsedRow.dateOfBirth).toBeUndefined();
    expect(parsed.row.parsedRow.admissionNumber).toBeUndefined();

    // Mapping: fullName satisfies first+last; dateOfBirth is not required.
    const mapping = applyStudentImportMappingSchema.safeParse({
      columnMapping: { "Full name": "fullName", Class: "classArm", Gender: "gender" },
    });
    expect(mapping.success).toBe(true);
  });

  it("imports name+class+gender with auto admission, then claim -> approve completes the record", async () => {
    const { schoolId, authCtx } = await school("claim");
    const { termId, academicYearId } = await classSetup(schoolId, "claim");
    await settings.update(authCtx, { mode: "AUTO", format: "PC/{YYYY}/{NNNN}", order: "SCHOOL" }, {
      ipAddress: "127.0.0.1",
      userAgent: "vitest",
    });

    const csv = Buffer.from("Full name,Class,Gender\nAdaeze Okafor,Basic 1,F\nChidi Eze,Basic 1,M\n");
    const mapping = { "Full name": "fullName", Class: "classArm", Gender: "gender" };
    const validated = await withTenant(schoolId, (db) =>
      runStudentValidationEngine(db, csv, mapping, { dateFormat: "YYYY-MM-DD", treatBlankAs: "skip" }, schoolId),
    );
    expect(validated.bad).toEqual([]);
    expect(validated.good).toHaveLength(2);

    for (const good of validated.good) {
      await withTenant(schoolId, (db) =>
        commitStudentRow(good.parsedRow, schoolId, db, { termId, academicYearId }),
      );
    }
    const students = await withTenant(schoolId, (db) =>
      db.student.findMany({
        orderBy: { admissionNumber: "asc" },
        select: {
          id: true, admissionNumber: true, dateOfBirth: true,
          dateOfBirthUnknown: true, guardians: { select: { id: true } },
          enrollments: { select: { classArmId: true } },
        },
      }),
    );
    expect(students).toHaveLength(2);
    for (const student of students) {
      expect(student.admissionNumber).toMatch(/^PC\/\d{4}\/\d{4}$/);
      expect(student.dateOfBirth).toBeNull();
      expect(student.dateOfBirthUnknown).toBe(true);
      expect(student.guardians).toEqual([]);
      expect(student.enrollments).toHaveLength(1);
    }

    // Completeness before any parent acts.
    const before = await service.completeness(authCtx, {});
    const basic1 = before.classes.find((c) => c.classArmName === "Basic 1");
    expect(basic1).toMatchObject({
      totalStudents: 2, missingDateOfBirth: 2, missingGuardian: 2,
      completeStudents: 0, percentComplete: 0,
    });

    // Claim link: parent sees only the minimum, submits, nothing applies yet.
    const adaeze = students[0]!;
    const link = await service.createClaimLink(authCtx, adaeze.id, {}, reqCtx);
    const token = link.claimUrl.split("/claim/")[1]!;
    const publicClaim = await service.getClaim(token);
    expect(publicClaim).toMatchObject({
      context: "PARENT",
      studentFirstName: "Adaeze", classArmName: "Basic 1", needsDateOfBirth: true,
    });

    const submitted = await service.submitClaim(
      token,
      {
        dateOfBirth: "2017-03-04",
        guardianFirstName: "Ngozi",
        guardianLastName: "Okafor",
        relationship: "MOTHER",
        guardianPhone: "+2348012345678",
        guardianEmail: "ngozi@example.test",
      },
      reqCtx,
    );
    expect(submitted.status).toBe("PENDING");
    expect(submitted.current.dateOfBirthUnknown).toBe(true);

    const stillIncomplete = await withTenant(schoolId, (db) =>
      db.student.findUniqueOrThrow({
        where: { id: adaeze.id },
        select: { dateOfBirth: true, guardians: { select: { id: true } } },
      }),
    );
    expect(stillIncomplete.dateOfBirth).toBeNull();
    expect(stillIncomplete.guardians).toEqual([]);

    // A second submission while one is pending is refused.
    await expect(
      service.submitClaim(
        token,
        {
          guardianFirstName: "Ngozi", guardianLastName: "Okafor",
          relationship: "MOTHER", guardianPhone: "+2348012345678",
        },
        reqCtx,
      ),
    ).rejects.toMatchObject({ code: "COMPLETION_REQUEST_PENDING" });

    // Approval applies DOB + creates/links the guardian, consumes the link.
    const approved = await service.approveRequest(authCtx, submitted.id, {}, reqCtx);
    expect(approved.status).toBe("APPROVED");
    expect(approved.guardianId).toBeTruthy();
    const completed = await withTenant(schoolId, (db) =>
      db.student.findUniqueOrThrow({
        where: { id: adaeze.id },
        select: {
          dateOfBirth: true, dateOfBirthUnknown: true,
          guardians: { select: { isPrimary: true, guardian: { select: { email: true, phone: true } } } },
        },
      }),
    );
    expect(completed.dateOfBirth?.toISOString().slice(0, 10)).toBe("2017-03-04");
    expect(completed.dateOfBirthUnknown).toBe(false);
    expect(completed.guardians).toHaveLength(1);
    expect(completed.guardians[0]).toMatchObject({
      isPrimary: true,
      guardian: { email: "ngozi@example.test", phone: "+2348012345678" },
    });
    await expect(service.getClaim(token)).rejects.toMatchObject({ code: "CLAIM_LINK_ALREADY_USED" });

    // Audit: submit + approve recorded, without proposed values.
    const audits = await withTenant(schoolId, (db) =>
      db.auditLog.findMany({
        where: { entityId: submitted.id },
        select: { action: true, metadata: true },
        orderBy: { createdAt: "asc" },
      }),
    );
    expect(audits.map((a) => a.action)).toEqual([
      "parent-completion.request.submit",
      "parent-completion.request.approve",
    ]);
    expect(JSON.stringify(audits)).not.toContain("ngozi@example.test");
    expect(JSON.stringify(audits)).not.toContain("2017-03-04");

    const after = await service.completeness(authCtx, {});
    expect(after.classes.find((c) => c.classArmName === "Basic 1")).toMatchObject({
      totalStudents: 2, missingDateOfBirth: 1, missingGuardian: 1,
      completeStudents: 1, percentComplete: 50,
    });
  });

  it("portal proposal waits for approval; class is not a proposable field", async () => {
    const { schoolId, authCtx } = await school("portal");
    const { studentId, guardianId } = await withTenant(schoolId, async (db) => {
      const guardian = await db.guardian.create({
        data: {
          schoolId, firstName: "Emeka", lastName: "Eze", relationship: "FATHER",
          phone: "+2348098765432", email: "emeka@example.test",
        },
        select: { id: true },
      });
      const student = await db.student.create({
        data: {
          schoolId, admissionNumber: `PC-PORTAL-${runId}`, firstName: "Chidi",
          lastName: "Eze", dateOfBirth: null, dateOfBirthUnknown: true, gender: "MALE",
        },
        select: { id: true },
      });
      await db.studentGuardian.create({
        data: { schoolId, studentId: student.id, guardianId: guardian.id, isPrimary: true },
      });
      return { studentId: student.id, guardianId: guardian.id };
    });

    // The schema refuses a class field outright (admin-only placement).
    expect(
      submitClaimSchema.safeParse({
        guardianFirstName: "Emeka", guardianLastName: "Eze", relationship: "FATHER",
        guardianPhone: "+2348098765432", classArmId: "00000000-0000-4000-8000-000000000000",
      }).success,
    ).toBe(false);

    const guardianCtx = { sessionId: "sess", guardianId, schoolId };
    const submitted = await service.submitPortalRequest(
      guardianCtx, studentId, { dateOfBirth: "2016-06-07", guardianPhone: "+2348011112222" }, reqCtx,
    );
    expect(submitted.source).toBe("PORTAL");

    const rejected = await service.rejectRequest(authCtx, submitted.id, { note: "Check the year." }, reqCtx);
    expect(rejected.status).toBe("REJECTED");
    const unchanged = await withTenant(schoolId, (db) =>
      db.student.findUniqueOrThrow({ where: { id: studentId }, select: { dateOfBirth: true } }),
    );
    expect(unchanged.dateOfBirth).toBeNull();

    // Resubmit after rejection, approve, phone + DOB land.
    const again = await service.submitPortalRequest(
      guardianCtx, studentId, { dateOfBirth: "2016-06-07", guardianPhone: "+2348011112222" }, reqCtx,
    );
    await service.approveRequest(authCtx, again.id, {}, reqCtx);
    const after = await withTenant(schoolId, async (db) => ({
      student: await db.student.findUniqueOrThrow({
        where: { id: studentId },
        select: { dateOfBirth: true, dateOfBirthUnknown: true },
      }),
      guardian: await db.guardian.findUniqueOrThrow({
        where: { id: guardianId },
        select: { phone: true },
      }),
    }));
    expect(after.student.dateOfBirth?.toISOString().slice(0, 10)).toBe("2016-06-07");
    expect(after.student.dateOfBirthUnknown).toBe(false);
    expect(after.guardian.phone).toBe("+2348011112222");
  });

  it("RLS: another school cannot see or approve this school's claim/request rows", async () => {
    const a = await school("rls-a");
    const b = await school("rls-b");
    const studentId = await withTenant(a.schoolId, async (db) => {
      const student = await db.student.create({
        data: {
          schoolId: a.schoolId, admissionNumber: `PC-RLS-${runId}`, firstName: "Funmi",
          lastName: "Ade", dateOfBirth: null, dateOfBirthUnknown: true, gender: "FEMALE",
        },
        select: { id: true },
      });
      return student.id;
    });
    const link = await service.createClaimLink(a.authCtx, studentId, {}, reqCtx);
    const token = link.claimUrl.split("/claim/")[1]!;
    const submitted = await service.submitClaim(
      token,
      {
        guardianFirstName: "Bola", guardianLastName: "Ade",
        relationship: "MOTHER", guardianPhone: "+2348033334444",
      },
      reqCtx,
    );

    const seenByB = await withTenant(b.schoolId, async (db) => ({
      links: await db.studentClaimLink.findMany({ select: { id: true } }),
      requests: await db.parentCompletionRequest.findMany({ select: { id: true } }),
    }));
    expect(seenByB.links).toEqual([]);
    expect(seenByB.requests).toEqual([]);
    await expect(service.approveRequest(b.authCtx, submitted.id, {}, reqCtx)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    // A forged school prefix on the token finds nothing under that tenant.
    const forged = token.replace(a.schoolId, b.schoolId);
    await expect(service.getClaim(forged)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("teacher + parent, same person: contexts stay separate, no bleed, no merge", async () => {
    const { schoolId, authCtx } = await school("dual");
    const email = `dual-${runId}@example.test`;
    const setup = await withTenant(schoolId, async (db) => {
      // Staff membership: teacher at this school.
      const teacherRole = await basePrisma.role.findFirstOrThrow({
        where: { schoolId: null, key: "teacher", isSystem: true },
        select: { id: true },
      });
      const teacher = await db.user.create({
        data: {
          schoolId, email, firstName: "Dual", lastName: "Person",
          passwordHash: "argon2id$placeholder", emailVerified: true,
        },
        select: { id: true },
      });
      await db.userRole.create({ data: { userId: teacher.id, roleId: teacherRole.id } });
      // Parent identity: separate Guardian row, same email, linked to ONE child.
      const guardian = await db.guardian.create({
        data: {
          schoolId, firstName: "Dual", lastName: "Person", relationship: "FATHER",
          phone: "+2348055556666", email,
        },
        select: { id: true },
      });
      const ownChild = await db.student.create({
        data: {
          schoolId, admissionNumber: `PC-DUAL-OWN-${runId}`, firstName: "Own",
          lastName: "Person", dateOfBirth: null, dateOfBirthUnknown: true, gender: "FEMALE",
        },
        select: { id: true },
      });
      const otherChild = await db.student.create({
        data: {
          schoolId, admissionNumber: `PC-DUAL-OTHER-${runId}`, firstName: "Other",
          lastName: "Child", dateOfBirth: null, dateOfBirthUnknown: true, gender: "MALE",
        },
        select: { id: true },
      });
      await db.studentGuardian.create({
        data: { schoolId, studentId: ownChild.id, guardianId: guardian.id, isPrimary: true },
      });
      return { teacherId: teacher.id, guardianId: guardian.id, ownChildId: ownChild.id, otherChildId: otherChild.id };
    });

    // Parent context: own child only — proposing for another child fails
    // even though the same person teaches at this school.
    const guardianCtx = { sessionId: "sess", guardianId: setup.guardianId, schoolId };
    const own = await service.submitPortalRequest(
      guardianCtx, setup.ownChildId, { dateOfBirth: "2018-01-02" }, reqCtx,
    );
    expect(own.context).toBe("PARENT");
    await expect(
      service.submitPortalRequest(guardianCtx, setup.otherChildId, { dateOfBirth: "2018-01-02" }, reqCtx),
    ).rejects.toBeTruthy();
    await expect(service.listPortalRequests(guardianCtx, setup.otherChildId)).rejects.toBeTruthy();

    // Staff context is role-bound: a teacher cannot read or approve the
    // queue, and being the parent grants no staff power.
    const teacherCtx = { sessionId: "sess", userId: setup.teacherId, schoolId };
    await expect(service.listRequests(teacherCtx, { status: "PENDING", limit: 100 })).rejects.toBeTruthy();
    await expect(service.approveRequest(teacherCtx, own.id, {}, reqCtx)).rejects.toBeTruthy();
    await expect(service.completeness(teacherCtx, {})).rejects.toBeTruthy();

    // Admin approval applies to the guardian record only; the staff
    // membership is untouched and no identity merge happens.
    await service.approveRequest(authCtx, own.id, {}, reqCtx);
    const after = await withTenant(schoolId, async (db) => ({
      teacher: await db.user.findUniqueOrThrow({
        where: { id: setup.teacherId },
        select: { email: true, roles: { select: { role: { select: { key: true } } } } },
      }),
      guardians: await db.guardian.findMany({ where: { email }, select: { id: true } }),
      users: await db.user.findMany({ where: { email }, select: { id: true } }),
      audits: await db.auditLog.findMany({
        where: { entityId: own.id },
        select: { action: true, metadata: true },
        orderBy: { createdAt: "asc" },
      }),
    }));
    expect(after.teacher.roles.map((r) => r.role.key)).toEqual(["teacher"]);
    expect(after.guardians).toHaveLength(1);
    expect(after.users).toHaveLength(1);
    expect(after.audits.map((a) => (a.metadata as Record<string, unknown>).context)).toEqual([
      "PARENT",
      "STAFF",
    ]);
  });

});
