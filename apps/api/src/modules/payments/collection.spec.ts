import { describe, expect, it } from "vitest";

import { buildCollectionReference, parseCollectionReference } from "@school-kit/types";

import { virtualAccountRailEnabled, VIRTUAL_ACCOUNT_PROVIDERS } from "./virtual-account-provider.js";

describe("collection reference", () => {
  const input = { schoolSlug: "st-paul", schoolName: "St Paul Seminary",
    admissionNumber: "2026/001", firstName: "Amara", lastName: "Okafor" };
  it("evidently carries school, admission and student name", () => {
    const ref = buildCollectionReference(input);
    expect(ref).toMatch(/^ST-PAUL-2026-001-AMARA-OKAFOR-[0-9A-Z]{2}$/);
    expect(buildCollectionReference(input)).toBe(ref);
  });
  it("parses from bank narration and validates checksum", () => {
    const ref = buildCollectionReference(input);
    const parsed = parseCollectionReference(`Transfer ${ref} school fees`);
    expect(parsed?.reference).toBe(ref);
    expect(parsed?.checksumValid).toBe(true);
    expect(parseCollectionReference(ref.slice(0, -1) + "0")?.checksumValid).toBe(false);
    expect(parseCollectionReference("no reference here")).toBeNull();
  });
});

describe("virtual account rail", () => {
  it("is disabled until a verified issuer is plugged in", () => {
    expect(VIRTUAL_ACCOUNT_PROVIDERS).toEqual([]);
    expect(virtualAccountRailEnabled()).toBe(false);
  });
});
