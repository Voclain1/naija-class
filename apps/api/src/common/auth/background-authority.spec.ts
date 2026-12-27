import { beforeEach, describe, expect, it, vi } from "vitest";

const sessionFindFirst = vi.fn();
const schoolFindUnique = vi.fn();
const userFindUnique = vi.fn();

vi.mock("@school-kit/db", () => ({
  withTenant: async (_schoolId: string, fn: (db: unknown) => unknown) =>
    fn({
      platformSupportSession: { findFirst: sessionFindFirst },
      school: { findUnique: schoolFindUnique },
      user: { findUnique: userFindUnique },
    }),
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
    sessionFindFirst.mockResolvedValue({ id: "session-1" });
    schoolFindUnique.mockResolvedValue({ suspendedAt: null });
    userFindUnique.mockResolvedValue({ isActive: true });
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

  it("refuses when the school is suspended or the admin is inactive", async () => {
    schoolFindUnique.mockResolvedValue({ suspendedAt: new Date() });
    await expect(assertImportBackgroundAuthority(base)).rejects.toThrow(
      /AUTHORITY_REVOKED/,
    );
    schoolFindUnique.mockResolvedValue({ suspendedAt: null });
    userFindUnique.mockResolvedValue({ isActive: false });
    await expect(assertImportBackgroundAuthority(base)).rejects.toThrow(
      /AUTHORITY_REVOKED/,
    );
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
