import { beforeEach, describe, expect, it, vi } from "vitest";

const sessionFindFirst = vi.fn();
const resolveSession = vi.fn();

vi.mock("@school-kit/db", () => ({
  withTenant: async (_schoolId: string, fn: (db: unknown) => unknown) =>
    fn({ platformSupportSession: { findFirst: sessionFindFirst } }),
  basePrisma: { $queryRaw: (...args: unknown[]) => resolveSession(...args) },
}));

const assertUserActiveAndHasOneOf = vi.fn();
vi.mock("./role-check", () => ({
  assertUserActiveAndHasOneOf: (...args: unknown[]) =>
    assertUserActiveAndHasOneOf(...args),
}));

import { assertImportBackgroundAuthority } from "./background-authority";

const base = {
  schoolId: "school-1",
  userId: "admin-1",
  jobLabel: "import validate",
  importType: "STUDENTS",
  supportSessionId: "session-1",
};

describe("assertImportBackgroundAuthority — support sessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionFindFirst.mockResolvedValue({ tokenHash: "hash-1" });
    resolveSession.mockResolvedValue([
      {
        support_session_id: "session-1",
        school_id: "school-1",
        platform_admin_user_id: "admin-1",
        scope: "SETUP",
        expires_at: new Date(Date.now() + 60_000),
        revoked_at: null,
        is_platform_admin: true,
        user_is_active: true,
        school_suspended: false,
      },
    ]);
  });

  it("allows a live session for the same school and admin, STUDENTS only", async () => {
    await expect(assertImportBackgroundAuthority(base)).resolves.toBeUndefined();
    const where = sessionFindFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({
      id: "session-1",
      schoolId: "school-1",
      platformAdminUserId: "admin-1",
      scope: "SETUP",
      revokedAt: null,
    });
    expect(where.expiresAt.gt).toBeInstanceOf(Date);
    expect(assertUserActiveAndHasOneOf).not.toHaveBeenCalled();
  });

  it.each(["GUARDIANS", "TEACHERS", "STUDENTS_SCAN"])(
    "refuses %s even with a live session",
    async (importType) => {
      await expect(
        assertImportBackgroundAuthority({ ...base, importType }),
      ).rejects.toThrow(/AUTHORITY_REVOKED/);
      expect(sessionFindFirst).not.toHaveBeenCalled();
    },
  );

  it("refuses when the session is expired, revoked, or for another school/admin", async () => {
    // The where-clause pins id+school+admin+unrevoked+unexpired, so any of
    // those mismatches reads back as no session.
    sessionFindFirst.mockResolvedValue(null);
    await expect(assertImportBackgroundAuthority(base)).rejects.toThrow(
      /AUTHORITY_REVOKED/,
    );
  });

  it("refuses when the school is suspended, the admin is inactive, or no longer a platform admin", async () => {
    const live = (await resolveSession())[0];
    for (const patch of [
      { school_suspended: true },
      { user_is_active: false },
      { is_platform_admin: false },
      { revoked_at: new Date() },
      { expires_at: new Date(Date.now() - 1_000) },
      { school_id: "school-2" },
      { platform_admin_user_id: "admin-2" },
    ]) {
      resolveSession.mockResolvedValue([{ ...live, ...patch }]);
      await expect(assertImportBackgroundAuthority(base)).rejects.toThrow(
        /AUTHORITY_REVOKED/,
      );
    }
  });

  it("without a support session, owner/admin revalidation still applies", async () => {
    assertUserActiveAndHasOneOf.mockResolvedValue(undefined);
    await expect(
      assertImportBackgroundAuthority({ ...base, supportSessionId: undefined }),
    ).resolves.toBeUndefined();
    expect(assertUserActiveAndHasOneOf).toHaveBeenCalled();
    expect(sessionFindFirst).not.toHaveBeenCalled();
  });
});
