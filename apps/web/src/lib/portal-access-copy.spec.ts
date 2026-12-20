import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const studentPortalAccessSource = readFileSync(
  resolve(process.cwd(), "../portal/src/components/student-portal-access.tsx"),
  "utf8",
);
const studentInvitePageSource = readFileSync(
  resolve(process.cwd(), "../portal/src/app/student-invite/[token]/page.tsx"),
  "utf8",
);

describe("guardian student-access fallback copy", () => {
  it("does not expose a raw HTTP status when the response has no safe message", () => {
    expect(studentPortalAccessSource).toContain("return `${fallback} Try again.`;");
    expect(studentPortalAccessSource).not.toContain("(error ${res.status})");
  });

  it("tells parents the student portal is active on the school website", () => {
    // Voclain, 2026-12-21: students sign in on the school site (and the
    // app) with school code + admission number + password. The old
    // pilot/not-yet-released copy must not come back.
    expect(studentPortalAccessSource).toContain("signs in on the school website");
    expect(studentPortalAccessSource).not.toContain("Pilot:");
    expect(studentPortalAccessSource).not.toContain("not yet released");
  });

  it("does not call a network failure an invalid invite link", () => {
    // Asking for a new link revokes the good one; an unreachable API must
    // offer a retry and say the link has not been used.
    expect(studentInvitePageSource).toContain("unreachable");
    expect(studentInvitePageSource).toContain("your link has not been used");
    expect(studentInvitePageSource).toContain("Try again");
  });
});
