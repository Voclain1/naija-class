import { describe, expect, it } from "vitest";

import {
  applyEitherOrChoice,
  eitherOrGroups,
  stageNameNotes,
  subjectsForStage,
} from "./subject-choice";

function subject(id: string, code: string, name: string, stages: string[] = ["PRIMARY"]) {
  return { id, code, name, stages: stages as never[], isActive: true };
}

const catalogue = [
  subject("1", "english", "English Language"),
  subject("2", "crs", "Christian Religious Studies"),
  subject("3", "irs", "Islamic Religious Studies"),
  subject("4", "yoruba", "Yoruba"),
  subject("5", "igbo", "Igbo"),
  subject("6", "hausa", "Hausa"),
  subject("7", "biology", "Biology", ["SSS"]),
];

describe("eitherOrGroups", () => {
  it("asks the religion and language questions from the school's own list", () => {
    const groups = eitherOrGroups(catalogue);
    expect(groups.map((g) => g.key)).toEqual(["religion", "language"]);
    expect(groups[0]!.subjects.map((s) => s.code)).toEqual(["crs", "irs"]);
    expect(groups[1]!.subjects.map((s) => s.code)).toEqual(["yoruba", "igbo", "hausa"]);
  });

  it("does not ask when the school only has one of a pair", () => {
    expect(eitherOrGroups(catalogue.filter((s) => s.code !== "irs"))).toHaveLength(1);
  });
});

describe("applyEitherOrChoice", () => {
  it("CRS only unselects IRS and leaves everything else alone", () => {
    const [religion] = eitherOrGroups(catalogue);
    const selected = catalogue.map((s) => s.id);
    expect(applyEitherOrChoice(selected, religion!, ["2"])).not.toContain("3");
    expect(applyEitherOrChoice(selected, religion!, ["2"])).toContain("1");
  });

  it("both and neither are real answers for mixed or secular schools", () => {
    const [religion] = eitherOrGroups(catalogue);
    expect(applyEitherOrChoice([], religion!, ["2", "3"])).toEqual(["2", "3"]);
    expect(applyEitherOrChoice(["2", "3"], religion!, [])).toEqual([]);
  });

  it("one language unselects the other two", () => {
    const language = eitherOrGroups(catalogue)[1]!;
    expect(applyEitherOrChoice(["4", "5", "6"], language, ["4"])).toEqual(["4"]);
  });
});

describe("subjectsForStage", () => {
  it("a Primary picker does not list SSS Biology", () => {
    expect(subjectsForStage(catalogue, "PRIMARY").map((s) => s.code)).not.toContain("biology");
    expect(subjectsForStage(catalogue, "SSS").map((s) => s.code)).toEqual(["biology"]);
  });

  it("keeps a teacher-assigned subject and the already-chosen subject", () => {
    const picked = subjectsForStage(catalogue, "PRIMARY", { assignedIds: ["7"], keepId: "7" });
    expect(picked.map((s) => s.code)).toContain("biology");
  });

  it("falls back to every active subject when nothing is tagged for the stage", () => {
    expect(subjectsForStage(catalogue, "NURSERY")).toHaveLength(catalogue.length);
  });
});

describe("stageNameNotes", () => {
  it("explains a near-duplicate pair instead of asking the owner to delete one", () => {
    const notes = stageNameNotes([
      subject("1", "basic-science", "Basic Science", ["KG", "JSS"]),
      subject("2", "basic-science-technology", "Basic Science and Technology"),
    ]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("same subject at different stages");
  });
});
