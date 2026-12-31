import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { AuthService } from "../auth/auth.service";
import { UsersService } from "../users/users.service";
import { StaffJoinService } from "./staff-join.service";

// Staff join link (docs/modules/staff-join-link.md) — real DB, real RLS.
// One shared link, staff submit their own details, admin approval issues
// the ordinary invitation, rotation kills the old link, cross-tenant
// isolation of both new tables.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0");
  return `+23487${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

describe("staff join link", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };
  const authService = new AuthService();
  const service = new StaffJoinService(new UsersService());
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
        schoolName: `Staff Join ${suffix}`,
        schoolSlug: `sj-${suffix}-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `sj-${suffix}-${runId}@example.test`,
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
    return {
      schoolId: signed.school.id,
      authCtx: { sessionId: "sess", userId: signed.user.id, schoolId: signed.school.id },
    };
  }

  function tokenOf(joinUrl: string): string {
    return joinUrl.split("/join/")[1]!;
  }

  function submission(suffix: string) {
    return {
      firstName: "Ada",
      lastName: `Teacher${suffix}`,
      email: `ada-${suffix}-${runId}@example.test`,
      phone: randomPhone(),
      position: "Maths teacher",
      ndprConsent: true as const,
    };
  }

  it("one link, many staff; approval issues the ordinary invitation", async () => {
    const { schoolId, authCtx } = await school("a");
    const { joinUrl } = await service.createLink(authCtx, {}, reqCtx);
    const token = tokenOf(joinUrl);

    const pub = await service.getPublicJoin(token);
    expect(pub.schoolName).toBe("Staff Join a");

    const first = await service.submitRequest(token, submission("one"), reqCtx);
    const second = await service.submitRequest(token, submission("two"), reqCtx);
    expect(first.status).toBe("PENDING");
    expect(second.status).toBe("PENDING");

    // Same email again while pending: refused, no second row.
    await expect(service.submitRequest(token, submission("one"), reqCtx)).rejects.toMatchObject({
      code: "JOIN_REQUEST_ALREADY_PENDING",
    });

    // No account or invitation exists before approval.
    const before = await withTenant(schoolId, async (db) => ({
      users: await db.user.count(),
      invitations: await db.invitation.count(),
    }));
    expect(before.invitations).toBe(0);

    const approved = await service.approveRequest(authCtx, first.id, { roleKey: "teacher" }, reqCtx);
    expect(approved.request.status).toBe("APPROVED");
    expect(approved.acceptUrl).toContain("/invitations/");
    const invitation = await withTenant(schoolId, (db) =>
      db.invitation.findUnique({ where: { id: approved.invitationId } }),
    );
    expect(invitation?.email).toBe(first.email);
    expect(invitation?.roleKey).toBe("teacher");

    // Approving again is refused; the invitation is not re-issued.
    await expect(
      service.approveRequest(authCtx, first.id, { roleKey: "teacher" }, reqCtx),
    ).rejects.toMatchObject({ code: "JOIN_REQUEST_ALREADY_REVIEWED" });

    const rejected = await service.rejectRequest(authCtx, second.id, reqCtx);
    expect(rejected.status).toBe("REJECTED");

    const pending = await service.listRequests(authCtx, { status: "PENDING" });
    expect(pending.data).toHaveLength(0);
  });

  it("rotating the link kills the old one; revoking stops submissions", async () => {
    const { authCtx } = await school("b");
    const first = await service.createLink(authCtx, {}, reqCtx);
    const second = await service.createLink(authCtx, {}, reqCtx);

    await expect(
      service.submitRequest(tokenOf(first.joinUrl), submission("old"), reqCtx),
    ).rejects.toMatchObject({ code: "JOIN_LINK_EXPIRED" });

    const ok = await service.submitRequest(tokenOf(second.joinUrl), submission("new"), reqCtx);
    expect(ok.status).toBe("PENDING");

    await service.revokeLink(authCtx, second.link.id, reqCtx);
    await expect(
      service.submitRequest(tokenOf(second.joinUrl), submission("late"), reqCtx),
    ).rejects.toMatchObject({ code: "JOIN_LINK_EXPIRED" });
  });

  it("a forged or unknown token finds nothing", async () => {
    const { authCtx } = await school("c");
    await service.createLink(authCtx, {}, reqCtx);
    await expect(service.getPublicJoin("skj_not-a-token")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const forged = `skj_${authCtx.schoolId}_${"A".repeat(43)}`;
    await expect(service.getPublicJoin(forged)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("cross-tenant: school B cannot see or approve school A's requests", async () => {
    const a = await school("d");
    const b = await school("e");
    const { joinUrl } = await service.createLink(a.authCtx, {}, reqCtx);
    const request = await service.submitRequest(tokenOf(joinUrl), submission("x"), reqCtx);

    const bPending = await service.listRequests(b.authCtx, { status: "PENDING" });
    expect(bPending.data).toHaveLength(0);
    await expect(
      service.approveRequest(b.authCtx, request.id, { roleKey: "teacher" }, reqCtx),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.rejectRequest(b.authCtx, request.id, reqCtx)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
