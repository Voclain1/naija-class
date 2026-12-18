import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { INVITE_APPOINTMENT_ROLE_KEYS } from "@school-kit/types";

// Schema <-> options parity for the invite form's extra-duty select.
// The page cannot export its schema/options for a test (Next.js page
// export rules), so this reads the page source: every rendered option
// must be accepted by the form zod enum, and both must match the shared
// INVITE_APPOINTMENT_ROLE_KEYS the API enforces. Regression: HOD / Exam
// Officer / Guidance Counsellor options rendered while the enum omitted
// them, so choosing one failed validation with no visible error.
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

function appointmentEnumValues(): string[] {
  const match = source.match(/appointment:\s*z\.enum\(\[([^\]]*)\]\)/);
  if (!match) throw new Error("appointment zod enum not found in page.tsx");
  return [...match[1]!.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
}

function appointmentOptionValues(): string[] {
  const start = source.indexOf('id="invite-appointment"');
  if (start === -1) throw new Error("invite-appointment select not found");
  const select = source.slice(start, source.indexOf("</select>", start));
  return [...select.matchAll(/<option value="([^"]*)">/g)].map((m) => m[1]!);
}

describe("invite page extra-duty parity", () => {
  it("form enum, rendered options and shared API keys agree", () => {
    const expected = ["", ...INVITE_APPOINTMENT_ROLE_KEYS];
    expect(appointmentEnumValues().sort()).toEqual([...expected].sort());
    expect(appointmentOptionValues().sort()).toEqual([...expected].sort());
  });

  it("includes HOD, Exam Officer and Guidance Counsellor", () => {
    for (const key of ["hod_coordinator", "exam_officer", "guidance_counsellor"]) {
      expect(appointmentEnumValues()).toContain(key);
      expect(appointmentOptionValues()).toContain(key);
    }
  });
});
