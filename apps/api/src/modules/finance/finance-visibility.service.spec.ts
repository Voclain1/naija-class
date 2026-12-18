import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { ForbiddenError } from "@school-kit/types";

import { AuthService } from "../auth/auth.service.js";
import { FinanceVisibilityService } from "./finance-visibility.service.js";

// Settings → Finance visibility: owner/admin only, audited, person
// overrides role. Real DB harness, same shape as the dashboard spec.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const r = Math.floor(Math.random() * 100_000_000)
    .toString()
    .padStart(8, "0");
  return `+23485${(phoneCounter % 100).toString().padStart(2, "0")}${r}`;
}

describe("FinanceVisibilityService (integration)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const auth = new AuthService();
  const svc = new FinanceVisibilityService();
  const schoolIds = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  function ctx(schoolId: string, userId: string) {
    return { sessionId: "sess", userId, schoolId };
  }

  it("admin sets role then person grant; audit rows written; principal cannot manage", async () => {
    const signed = await auth.signupOwner(
      {
        schoolName: `Fv Settings ${runId}`,
        schoolSlug: `fv-settings-${runId}`,
        ownerFirstName: "Bisi",
        ownerLastName: "Admin",
        ownerEmail: `fv-settings-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "correct horse battery staple",
        ndprConsent: true,
      },
      { ipAddress: "127.0.0.1", userAgent: "test" },
    );
    const schoolId = signed.school.id;
    schoolIds.add(schoolId);
    await basePrisma.school.update({
      where: { id: schoolId },
      data: { status: "ACTIVE", onboardingStep: 5 },
    });
    const owner = ctx(schoolId, signed.user.id);

    const principalId = await withTenant(schoolId, async (db) => {
      const role = await db.role.findFirstOrThrow({
        where: { key: "principal" },
        select: { id: true },
      });
      const user = await db.user.create({
        data: {
          schoolId,
          email: `fv-principal-${runId}@example.test`,
          firstName: "Prin",
          lastName: "Cipal",
        },
        select: { id: true },
      });
      await db.userRole.create({ data: { userId: user.id, roleId: role.id } });
      return user.id;
    });

    // Default: principal off.
    let settings = await svc.settings(owner);
    expect(settings.roles.find((r) => r.roleKey === "principal")?.grant).toBeNull();
    expect(settings.people.find((p) => p.id === principalId)?.effectiveLevel).toBe("OFF");

    // Principal cannot manage finance visibility.
    await expect(svc.settings(ctx(schoolId, principalId))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      svc.set(
        ctx(schoolId, principalId),
        { subjectType: "ROLE", roleKey: "principal", level: "FULL", options: [] },
        { ipAddress: "127.0.0.1" },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Role SUMMARY, then person CUSTOM invoices-only overrides it.
    settings = await svc.set(
      owner,
      { subjectType: "ROLE", roleKey: "principal", level: "SUMMARY", options: [] },
      { ipAddress: "127.0.0.1" },
    );
    expect(settings.people.find((p) => p.id === principalId)?.effectiveLevel).toBe("SUMMARY");

    settings = await svc.set(
      owner,
      { subjectType: "USER", userId: principalId, level: "CUSTOM", options: ["invoices"] },
      { ipAddress: "127.0.0.1" },
    );
    const person = settings.people.find((p) => p.id === principalId);
    expect(person?.effectiveLevel).toBe("CUSTOM");
    expect(person?.effectiveOptions).toEqual(["invoices"]);

    // Clearing the person grant falls back to the role grant.
    settings = await svc.clear(
      owner,
      { subjectType: "USER", userId: principalId },
      { ipAddress: "127.0.0.1" },
    );
    expect(settings.people.find((p) => p.id === principalId)?.effectiveLevel).toBe("SUMMARY");

    const audits = await withTenant(schoolId, (db) =>
      db.auditLog.findMany({
        where: { schoolId, action: { startsWith: "finance.visibility." } },
        orderBy: { createdAt: "asc" },
        select: { action: true, entityType: true, entityId: true, metadata: true },
      }),
    );
    expect(audits.map((a) => a.action)).toEqual([
      "finance.visibility.update",
      "finance.visibility.update",
      "finance.visibility.clear",
    ]);
    expect(audits[0]?.entityId).toBe("principal");
    expect(audits[1]?.entityId).toBe(principalId);
  });
});
