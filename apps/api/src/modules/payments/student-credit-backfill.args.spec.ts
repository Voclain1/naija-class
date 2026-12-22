import { describe, expect, it } from "vitest";

import { parseStudentCreditBackfillArgs } from "./student-credit-backfill.args.js";

describe("student credit backfill arguments", () => {
  it("defaults one reviewed school to a dry run", () => {
    expect(parseStudentCreditBackfillArgs(["--school-id", "school-a"])).toEqual({
      apply: false,
      schoolId: "school-a",
      actorUserId: undefined,
      actorSchoolId: undefined,
      limit: 100,
    });
  });

  it("rejects zero and multiple schools", () => {
    expect(() => parseStudentCreditBackfillArgs([])).toThrow(/exactly one/i);
    expect(() =>
      parseStudentCreditBackfillArgs([
        "--school-id", "school-a", "--school-id", "school-b",
      ]),
    ).toThrow(/one school/i);
  });

  it("requires an audited actor and exact typed confirmation before apply", () => {
    const base = ["--apply", "--school-id", "school-a"];
    expect(() => parseStudentCreditBackfillArgs(base)).toThrow(/actor-user-id/i);
    expect(() => parseStudentCreditBackfillArgs([
      ...base,
      "--actor-user-id", "operator",
      "--actor-school-id", "operator-school",
      "--confirm-school-id", "school-b",
    ])).toThrow(/matching/i);
    expect(parseStudentCreditBackfillArgs([
      ...base,
      "--actor-user-id", "operator",
      "--actor-school-id", "operator-school",
      "--confirm-school-id", "school-a",
    ])).toMatchObject({ apply: true, schoolId: "school-a", actorUserId: "operator" });
  });

  it("bounds the batch limit and rejects unknown flags", () => {
    expect(parseStudentCreditBackfillArgs([
      "--school-id", "school-a", "--limit", "25",
    ]).limit).toBe(25);
    for (const bad of ["0", "501", "2.5", "many"]) {
      expect(() => parseStudentCreditBackfillArgs([
        "--school-id", "school-a", "--limit", bad,
      ])).toThrow(/--limit/);
    }
    // A mistyped --apply must fail loudly, never fall back to a dry run
    // the operator believes was an apply.
    expect(() => parseStudentCreditBackfillArgs([
      "--school-id", "school-a", "--aply",
    ])).toThrow(/unknown argument/i);
  });
});
