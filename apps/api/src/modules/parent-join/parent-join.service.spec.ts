import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { AuthService } from "../auth/auth.service";
import type { GuardiansService } from "../guardians/guardians.service";
import { ParentJoinService } from "./parent-join.service";

// Parent join link (docs/modules/parent-join-link.md) — real DB, real
// RLS. One shared link, parents type child name + class, matching tiers
// gate bulk approval, approval links the guardian and issues the
// ordinary invitation (stubbed here; GuardiansService has its own
// specs), duplicate claims flag both sides, unlink revokes access,
// rotation kills the old link, cross-tenant isolation.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0");
  return `+23485${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

describe("parent join link", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };
  const authService = new AuthService();
  const invitedGuardians: string[] = [];
  const guardiansStub = {
    invite: async (_authCtx: unknown, guardianId: string) => {
      if (invitedGuardians.includes(guardianId)) {
        throw Object.assign(new Error("already invited"), {
          code: "INVITATION_ALREADY_PENDING",
        });
      }
      invitedGuardians.push(guardianId);
      return {
        guardianId,
        portalInvitedAt: new Date(),
        acceptUrl: "https://portal.example.test/invitations/token",
      };
    },
  } as unknown as GuardiansService;
  const service = new ParentJoinService(guardiansStub);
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
        schoolName: `Parent Join ${suffix}`,
        schoolSlug: `pj-${suffix}-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `pj-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "Str0ng!Passw0rd",
        ndprConsent: true,
      },
      { ipAddress: "127.0.0.1", userAgent: "vitest" },
    );
    schoolIds.add(signed.school.id);
    await basePrisma.school.update({
      where: { id: signed.school.id },
      data: { status: "ACTIVE", onboardingStep: 5 },
    });
    const setup = await withTenant(signed.school.id, async (db) => {
      const ay = await db.academicYear.create({
        data: {
          schoolId: signed.school.id,
          label: `2026/27-${suffix}`,
          startDate: new Date("2026-09-01"),
          endDate: new Date("2027-07-31"),
          isCurrent: true,
        },
      });
      const term = await db.term.create({
        data: {
          schoolId: signed.school.id,
          academicYearId: ay.id,
          sequence: 2,
          name: "Second Term",
          startDate: new Date("2027-01-04"),
          endDate: new Date("2027-04-16"),
          isCurrent: true,
        },
      });
      const level = await db.classLevel.findFirstOrThrow({
        where: { schoolId: signed.school.id },
        orderBy: { orderIndex: "asc" },
      });
      const arm1 = await db.classArm.create({
        data: { schoolId: signed.school.id, classLevelId: level.id, name: "Basic 1", code: `basic-1-${suffix}` },
      });
      const arm2 = await db.classArm.create({
        data: { schoolId: signed.school.id, classLevelId: level.id, name: "Basic 2", code: `basic-2-${suffix}` },
      });
      return { termId: term.id, academicYearId: ay.id, arm1Id: arm1.id, arm2Id: arm2.id };
    });
    return {
      schoolId: signed.school.id,
      authCtx: { sessionId: "sess", userId: signed.user.id, schoolId: signed.school.id },
      ...setup,
    };
  }

  async function addStudent(
    ctx: Awaited<ReturnType<typeof school>>,
    name: { firstName: string; middleName?: string; lastName: string },
    classArmId: string,
    suffix: string,
  ) {
    return withTenant(ctx.schoolId, async (db) => {
      const student = await db.student.create({
        data: {
          schoolId: ctx.schoolId,
          admissionNumber: `PJ-${suffix}-${runId}`,
          firstName: name.firstName,
          middleName: name.middleName ?? null,
          lastName: name.lastName,
          dateOfBirth: null,
          dateOfBirthUnknown: true,
          gender: "FEMALE",
        },
        select: { id: true },
      });
      await db.enrollment.create({
        data: {
          schoolId: ctx.schoolId,
          studentId: student.id,
          termId: ctx.termId,
          academicYearId: ctx.academicYearId,
          classArmId,
          status: "ENROLLED",
        },
      });
      return student.id;
    });
  }

  function tokenOf(joinUrl: string): string {
    return joinUrl.split("/parent-join/")[1]!;
  }

  function submission(email: string, children: Array<{ childName: string; classArmId: string; dateOfBirth?: string }>) {
    return {
      firstName: "Ngozi",
      lastName: "Okafor",
      relationship: "MOTHER" as const,
      email,
      phone: randomPhone(),
      children,
      ndprConsent: true as const,
    };
  }

  it("siblings submit together, approve separately; guardian reused, DOB applied, invitation issued once", async () => {
    const ctx = await school("siblings");
    const adaezeId = await addStudent(ctx, { firstName: "Adaeze", middleName: "Chiamaka", lastName: "Okafor" }, ctx.arm1Id, "adaeze");
    const chidiId = await addStudent(ctx, { firstName: "Chidi", lastName: "Okafor" }, ctx.arm2Id, "chidi");
    const { joinUrl } = await service.createLink(ctx.authCtx, {}, reqCtx);
    const token = tokenOf(joinUrl);

    const pub = await service.getPublicJoin(token);
    expect(pub.schoolName).toBe("Parent Join siblings");
    expect(pub.classes.map((c) => c.name)).toContain("Basic 1");

    const email = `ngozi-${runId}@example.test`;
    const submitted = await service.submitRequest(
      token,
      submission(email, [
        { childName: "Okafor Adaeze", classArmId: ctx.arm1Id, dateOfBirth: "2017-05-06" },
        { childName: "Chidi Okafor", classArmId: ctx.arm2Id },
      ]),
      reqCtx,
    );
    // Generic answer: no tier, no student, nothing to probe with.
    expect(submitted).toMatchObject({ submitted: 2 });
    expect(JSON.stringify(submitted)).not.toContain("STRONG");

    // No guardian or link exists before approval.
    const before = await withTenant(ctx.schoolId, async (db) => ({
      guardians: await db.guardian.count(),
      links: await db.studentGuardian.count(),
    }));
    expect(before).toEqual({ guardians: 0, links: 0 });

    // Same parent + child again while pending: refused plainly.
    await expect(
      service.submitRequest(token, submission(email, [{ childName: "Adaeze Okafor", classArmId: ctx.arm1Id }]), reqCtx),
    ).rejects.toMatchObject({ code: "JOIN_REQUEST_ALREADY_PENDING" });

    const queue = await service.listRequests(ctx.authCtx, { status: "PENDING", limit: 500 });
    expect(queue.data).toHaveLength(2);
    expect(queue.data.every((r) => r.matchTier === "STRONG")).toBe(true);

    // Approve one sibling; the other stays pending (separate approval).
    const first = queue.data.find((r) => r.matchedStudentId === adaezeId)!;
    const approved = await service.approveRequest(ctx.authCtx, first.id, {}, reqCtx);
    expect(approved.invitationStatus).toBe("SENT");
    expect(approved.acceptUrl).toContain("/invitations/");
    await expect(service.approveRequest(ctx.authCtx, first.id, {}, reqCtx)).rejects.toMatchObject({
      code: "JOIN_REQUEST_ALREADY_REVIEWED",
    });
    const stillPending = await service.listRequests(ctx.authCtx, { status: "PENDING", limit: 500 });
    expect(stillPending.data.map((r) => r.matchedStudentId)).toEqual([chidiId]);

    // Bulk approve takes the remaining STRONG claim; same guardian reused.
    const bulk = await service.bulkApproveStrong(ctx.authCtx, reqCtx);
    expect(bulk).toEqual({ approved: 1, skipped: [] });
    const after = await withTenant(ctx.schoolId, async (db) => ({
      guardians: await db.guardian.count(),
      links: await db.studentGuardian.count(),
      adaeze: await db.student.findUniqueOrThrow({
        where: { id: adaezeId },
        select: { dateOfBirth: true, dateOfBirthUnknown: true },
      }),
    }));
    expect(after.guardians).toBe(1);
    expect(after.links).toBe(2);
    expect(after.adaeze.dateOfBirth?.toISOString().slice(0, 10)).toBe("2017-05-06");
    expect(after.adaeze.dateOfBirthUnknown).toBe(false);
  });

  it("CHECK and NO_MATCH never bulk-approve; admin can pick the candidate or reject", async () => {
    const ctx = await school("tiers");
    const funmiId = await addStudent(ctx, { firstName: "Funmi", lastName: "Ade" }, ctx.arm1Id, "funmi");
    const { joinUrl } = await service.createLink(ctx.authCtx, {}, reqCtx);
    const token = tokenOf(joinUrl);

    await service.submitRequest(token, submission(`wrong-class-${runId}@example.test`, [
      { childName: "Funmi Ade", classArmId: ctx.arm2Id },
    ]), reqCtx);
    await service.submitRequest(token, submission(`fuzzy-${runId}@example.test`, [
      { childName: "Funmi Adey", classArmId: ctx.arm1Id },
    ]), reqCtx);
    await service.submitRequest(token, submission(`nomatch-${runId}@example.test`, [
      { childName: "Zainab Bello", classArmId: ctx.arm1Id },
    ]), reqCtx);

    const queue = await service.listRequests(ctx.authCtx, { status: "PENDING", limit: 500 });
    expect(queue.data.map((r) => r.matchTier).sort()).toEqual(["CHECK", "CHECK", "NO_MATCH"]);

    const bulk = await service.bulkApproveStrong(ctx.authCtx, reqCtx);
    expect(bulk.approved).toBe(0);
    expect((await service.listRequests(ctx.authCtx, { status: "PENDING", limit: 500 })).data).toHaveLength(3);

    const wrongClass = queue.data.find((r) => r.childName === "Funmi Ade")!;
    expect(wrongClass.candidates.map((c) => c.studentId)).toEqual([funmiId]);
    const approved = await service.approveRequest(ctx.authCtx, wrongClass.id, { studentId: funmiId }, reqCtx);
    expect(approved.request.status).toBe("APPROVED");

    const noMatch = queue.data.find((r) => r.matchTier === "NO_MATCH")!;
    await expect(service.approveRequest(ctx.authCtx, noMatch.id, {}, reqCtx)).rejects.toMatchObject({
      code: "PARENT_JOIN_NO_STUDENT",
    });
    const rejected = await service.rejectRequest(ctx.authCtx, noMatch.id, reqCtx);
    expect(rejected.status).toBe("REJECTED");
  });

  it("second claim on the same child flags both; unlink removes access", async () => {
    const ctx = await school("duplicate");
    const studentId = await addStudent(ctx, { firstName: "Tobi", lastName: "Bello" }, ctx.arm1Id, "tobi");
    const { joinUrl } = await service.createLink(ctx.authCtx, {}, reqCtx);
    const token = tokenOf(joinUrl);

    await service.submitRequest(token, submission(`first-${runId}@example.test`, [
      { childName: "Tobi Bello", classArmId: ctx.arm1Id },
    ]), reqCtx);
    let queue = await service.listRequests(ctx.authCtx, { status: "PENDING", limit: 500 });
    expect(queue.data[0]!.matchTier).toBe("STRONG");

    await service.submitRequest(token, submission(`second-${runId}@example.test`, [
      { childName: "Tobi Bello", classArmId: ctx.arm1Id },
    ]), reqCtx);
    queue = await service.listRequests(ctx.authCtx, { status: "PENDING", limit: 500 });
    expect(queue.data).toHaveLength(2);
    expect(queue.data.every((r) => r.matchTier === "CHECK")).toBe(true);
    expect((await service.bulkApproveStrong(ctx.authCtx, reqCtx)).approved).toBe(0);

    const first = queue.data.find((r) => r.email.startsWith("first-"))!;
    const second = queue.data.find((r) => r.email.startsWith("second-"))!;
    await service.approveRequest(ctx.authCtx, first.id, {}, reqCtx);
    await service.rejectRequest(ctx.authCtx, second.id, reqCtx);

    const linked = await withTenant(ctx.schoolId, (db) =>
      db.studentGuardian.count({ where: { studentId } }),
    );
    expect(linked).toBe(1);
    const unlinked = await service.unlinkRequest(ctx.authCtx, first.id, reqCtx);
    expect(unlinked.unlinkedAt).not.toBeNull();
    const afterUnlink = await withTenant(ctx.schoolId, (db) =>
      db.studentGuardian.count({ where: { studentId } }),
    );
    expect(afterUnlink).toBe(0);
  });

  it("rotation kills the old link; forged token and cross-tenant access fail", async () => {
    const a = await school("rls-a");
    const b = await school("rls-b");
    await addStudent(a, { firstName: "Sade", lastName: "Ojo" }, a.arm1Id, "sade");
    const first = await service.createLink(a.authCtx, {}, reqCtx);
    const second = await service.createLink(a.authCtx, {}, reqCtx);
    await expect(service.getPublicJoin(tokenOf(first.joinUrl))).rejects.toMatchObject({
      code: "JOIN_LINK_EXPIRED",
    });
    await expect(service.getPublicJoin("skp_not-a-token")).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Forged school prefix: school B's id with school A's secret finds nothing.
    const forged = `skp_${b.schoolId}_${tokenOf(second.joinUrl).split("_").slice(2).join("_")}`;
    await expect(service.getPublicJoin(forged)).rejects.toMatchObject({ code: "NOT_FOUND" });

    await service.submitRequest(tokenOf(second.joinUrl), submission(`sade-${runId}@example.test`, [
      { childName: "Sade Ojo", classArmId: a.arm1Id },
    ]), reqCtx);
    const queueA = await service.listRequests(a.authCtx, { status: "PENDING", limit: 500 });
    expect(queueA.data).toHaveLength(1);
    expect((await service.listRequests(b.authCtx, { status: "PENDING", limit: 500 })).data).toEqual([]);
    await expect(
      service.approveRequest(b.authCtx, queueA.data[0]!.id, {}, reqCtx),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const links = await service.listLinks(a.authCtx);
    const live = links.data.find((l) => !l.revokedAt)!;
    await service.revokeLink(a.authCtx, live.id, reqCtx);
    await expect(service.getPublicJoin(tokenOf(second.joinUrl))).rejects.toMatchObject({
      code: "JOIN_LINK_EXPIRED",
    });
  });
});
