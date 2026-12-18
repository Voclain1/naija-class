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

  it("labels the student app as a pilot, not yet released to families", () => {
    // The invite is live in the parent portal while the student app is not
    // store-released (empty submit.production, device checks open); the card
    // must not read as a downloadable feature. Remove this assertion in the
    // same change that removes the pilot label at store release.
    expect(studentPortalAccessSource).toContain("Pilot:");
    expect(studentPortalAccessSource).toContain("not yet released");
    expect(studentPortalAccessSource).toContain("not yet");
    expect(studentPortalAccessSource).toContain("available to families");
  });

  it("does not call a network failure an invalid invite link", () => {
    // Asking for a new link revokes the good one; an unreachable API must
    // offer a retry and say the link has not been used.
    expect(studentInvitePageSource).toContain("unreachable");
    expect(studentInvitePageSource).toContain("your link has not been used");
    expect(studentInvitePageSource).toContain("Try again");
  });
});
