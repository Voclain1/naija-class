import { beforeEach, describe, expect, it, vi } from "vitest";

const auditCreate = vi.fn(async () => ({}));
const sessionCreate = vi.fn(async () => ({ id: "session-1" }));
const sessionUpdateMany = vi.fn(async () => ({ count: 0 }));
const schoolFindUnique = vi.fn(async () => ({
  id: "school-1",
  name: "Test School",
  slug: "test-school",
  suspendedAt: null,
}));

vi.mock("@school-kit/db", () => ({
  basePrisma: {
    school: { findUnique: (...a: unknown[]) => schoolFindUnique(...(a as [])) },
    auditLog: { create: (...a: unknown[]) => auditCreate(...(a as [])) },
  },
  withTenant: async (_schoolId: string, fn: (db: unknown) => unknown) =>
    fn({
      platformSupportSession: {
        create: sessionCreate,
        updateMany: sessionUpdateMany,
      },
      auditLog: { create: auditCreate },
    }),
}));

import { SupportAccessService } from "./support-access.service";

describe("SupportAccessService.enter", () => {
  beforeEach(() => vi.clearAllMocks());

  it("enters with audit rows and no owner/admin email notification", async () => {
    const service = new SupportAccessService();
    const result = await service.enter(
      { userId: "admin-1" } as never,
      "school-1",
      "guided setup requested by school",
      { ipAddress: "127.0.0.1", userAgent: "vitest" },
    );
    expect(result.supportSessionId).toBe("session-1");
    expect(result).not.toHaveProperty("ownerNotified");
    // Tenant entry audit + platform entry audit, nothing else.
    const actions = auditCreate.mock.calls.map(
      (c) => (c[0] as { data: { action: string } }).data.action,
    );
    expect(actions).toEqual([
      "platform_support.enter",
      "platform_admin.support-access.enter",
    ]);
  });
});
