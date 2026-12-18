import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const studentPortalAccessSource = readFileSync(
  resolve(process.cwd(), "../portal/src/components/student-portal-access.tsx"),
  "utf8",
);

describe("guardian student-access fallback copy", () => {
  it("does not expose a raw HTTP status when the response has no safe message", () => {
    expect(studentPortalAccessSource).toContain("return `${fallback} Try again.`;");
    expect(studentPortalAccessSource).not.toContain("(error ${res.status})");
  });

  it("labels the student app as not yet released to families", () => {
    // The invite is live in the parent portal while the student app is not
    // store-released; the card must not read as a live feature. Remove this
    // assertion in the same change that removes the label at release.
    expect(studentPortalAccessSource).toContain("not yet available to");
    expect(studentPortalAccessSource).toContain("Not yet released");
  });
});
