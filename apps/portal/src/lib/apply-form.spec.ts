import { describe, expect, it } from "vitest";

import { filterClassLevels, parseApplyDraft, serializeApplyDraft, validateApplyForm } from "./apply-form";

const form = {
  fields: { middleName: "OPTIONAL", previousSchool: "REQUIRED", secondGuardian: "OPTIONAL" } as Record<string, "REQUIRED" | "OPTIONAL" | "OFF">,
  questions: [{ id: "q1", label: "Boarding or day?", kind: "CHOICE", options: ["Boarding", "Day"], required: true }],
};
const good = {
  values: {
    classLevelId: "level-1",
    childFirstName: "Chiamaka",
    childLastName: "Obi",
    dateOfBirth: "2015-06-02",
    gender: "FEMALE",
    previousSchool: "Sunrise Primary",
    guardianFirstName: "Ifeoma",
    guardianLastName: "Obi",
    guardianPhone: "08031112222",
    guardianEmail: "ifeoma@example.test",
  },
  second: { relationship: "FATHER" },
  answers: { q1: "Day" },
  form,
  documents: [{ slot: "PHOTO", label: "Passport photograph", mode: "REQUIRED" as const, file: { name: "p.png", size: 10, type: "image/png", lastModified: 1 } }],
  consent: true,
  today: "2026-12-19",
};

describe("validateApplyForm", () => {
  it("accepts a complete application", () => {
    expect(validateApplyForm(good)).toEqual({});
  });

  it("names every missing or wrong field, anchored by field id", () => {
    const errors = validateApplyForm({
      ...good,
      values: { ...good.values, classLevelId: "", childFirstName: " ", dateOfBirth: "2999-01-01", gender: "", guardianPhone: "abc", guardianEmail: "nope", previousSchool: "" },
      answers: {},
      documents: [{ slot: "PHOTO", label: "Passport photograph", mode: "REQUIRED" as const }],
      consent: false,
    });
    expect(Object.keys(errors).sort()).toEqual(
      ["childFirstName", "classLevelId", "consent", "dateOfBirth", "document-PHOTO", "gender", "guardianEmail", "guardianPhone", "previousSchool", "question-q1"].sort(),
    );
    expect(errors.consent).toBe("Tick the consent box to send the application.");
  });

  it("a half-started second guardian must be finished or cleared", () => {
    const errors = validateApplyForm({ ...good, second: { relationship: "FATHER", firstName: "Emeka" } });
    expect(errors.secondLastName).toBeTruthy();
    expect(errors.secondPhone).toBeTruthy();
  });

  it("flags the same file attached to two document slots", () => {
    const file = { name: "scan.pdf", size: 10, type: "application/pdf", lastModified: 7 };
    const errors = validateApplyForm({
      ...good,
      documents: [
        { slot: "PHOTO", label: "Passport photograph", mode: "OPTIONAL" as const, file },
        { slot: "BIRTH_CERTIFICATE", label: "Birth certificate", mode: "OPTIONAL" as const, file },
      ],
    });
    expect(errors["document-BIRTH_CERTIFICATE"]).toContain("same file");
  });
});

describe("apply draft autosave", () => {
  it("round-trips answers and ignores empty or malformed drafts", () => {
    const draft = { values: { childFirstName: "Chiamaka" }, second: {}, answers: { q1: "Day" } };
    expect(parseApplyDraft(serializeApplyDraft(draft))).toEqual(draft);
    expect(parseApplyDraft(null)).toBeNull();
    expect(parseApplyDraft("not json")).toBeNull();
    expect(parseApplyDraft(serializeApplyDraft({ values: { relationship: "MOTHER" }, second: {}, answers: {} }))).toBeNull();
  });
});

describe("filterClassLevels", () => {
  it("searches by name and always keeps the chosen class", () => {
    const levels = [
      { id: "1", name: "Primary 1" },
      { id: "2", name: "Primary 2" },
      { id: "3", name: "JSS 1" },
    ];
    expect(filterClassLevels(levels, "jss", "").map((l) => l.id)).toEqual(["3"]);
    expect(filterClassLevels(levels, "jss", "1").map((l) => l.id)).toEqual(["1", "3"]);
    expect(filterClassLevels(levels, "  ", "")).toEqual(levels);
  });
});
