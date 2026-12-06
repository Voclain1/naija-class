import { describe, expect, it } from "vitest";

import { academicSummary, attendanceSummary, attendanceTrend, examStatus, financeSummary, FEW, MIN_GROUP, type GroupSizes } from "./insight-summaries.js";

const sizes = (total: number, groups: Record<string, number> = {}): GroupSizes => ({ total, levels: new Map(Object.entries(groups)), arms: new Map(Object.entries(groups)) });

const week = (weekStart: string, rate: number | null, n = 40) => ({ weekStart, rateHundredths: rate, recordsMarked: rate === null ? 0 : n });

describe("insight summaries: what the model may be told", () => {
  it("finance: a percent and a count, no money, the lowest-collecting classes first", () => {
    const out = financeSummary({
      fees: { percent: 71.6, billed: 987654321, collected: 700000000 },
      outstanding: { amount: 287654321, debtorCount: 14 },
      collectionByGroup: [
        { groupId: "a", label: "JSS 1A", billed: 5, collected: 5, percent: 90 },
        { groupId: "b", label: "JSS 2A", billed: 5, collected: 1, percent: 20 },
        { groupId: "c", label: "JSS 3A", billed: 0, collected: 0, percent: 0 },
      ],
    } as never, sizes(60, { a: 30, b: 30, c: 30 }));
    expect(out).toMatchObject({ collectionPercent: 72, debtorCount: 14, lowestCollectingClasses: [{ class: "JSS 2A", collectedPercent: 20 }, { class: "JSS 1A", collectedPercent: 90 }] });
    expect(JSON.stringify(out)).not.toMatch(/987654321|700000000|287654321/);
  });

  it("attendance trend: improving, steady, declining, and too little data", () => {
    const wk = ["w1", "w2", "w3", "w4"];
    const cls = (rates: number[]) => [{ weeks: rates.map((r, i) => week(wk[i]!, r)) }];
    expect(attendanceTrend({ weeks: wk, classes: cls([8000, 8000, 9000, 9000]) as never })).toBe("improving");
    expect(attendanceTrend({ weeks: wk, classes: cls([9000, 9000, 8000, 8000]) as never })).toBe("declining");
    expect(attendanceTrend({ weeks: wk, classes: cls([9000, 9000, 9100, 9000]) as never })).toBe("steady");
    expect(attendanceTrend({ weeks: wk.slice(0, 2), classes: cls([9000, 9000]) as never })).toBe("not enough data");
  });

  it("attendance: students below the line are a count, never names", () => {
    const out = attendanceSummary({
      weeks: ["w1", "w2", "w3"], thresholdPercent: 80,
      classes: [{ groupId: "a", label: "JSS 2A", termRateHundredths: 8500, weeks: [week("w1", 9000), week("w2", 8500), week("w3", 8000)] }],
      chronicAbsence: [{ name: "Ada Obi", admissionNumber: "SK/001" }, { name: "Bayo Eze", admissionNumber: "SK/002" }],
      missingRegisters: [{}, {}, {}],
    } as never, sizes(30, { a: 30 }));
    expect(out.studentsBelowThreshold).toBe(FEW);
    expect(out.classesWithMissingRegisters).toBe(0); // those registers' classes are unknown here, so not counted
    expect(JSON.stringify(out)).not.toMatch(/Ada|Bayo|SK\//);
  });

  it(`academic: a class with fewer than ${MIN_GROUP} released results shows no average, and no student is ever named`, () => {
    const out = academicSummary({
      classes: [
        { groupId: "a", label: "JSS 1A", classLevelName: "JSS 1", releasedCount: 3, averageHundredths: 9900, previousAverageHundredths: null, changeHundredths: null },
        { groupId: "b", label: "JSS 2A", classLevelName: "JSS 2", releasedCount: 20, averageHundredths: 5850, previousAverageHundredths: 6000, changeHundredths: -200 },
      ],
      subjects: [{ subjectId: "m", subjectName: "Maths" }, { subjectId: "e", subjectName: "English" }],
      cells: [
        { groupId: "b", subjectId: "m", averageHundredths: 4000, studentCount: 20 },
        { groupId: "b", subjectId: "e", averageHundredths: 7000, studentCount: 20 },
        { groupId: "a", subjectId: "m", averageHundredths: 100, studentCount: 2 },
      ],
      rankings: [{ top: [{ name: "Ada Obi", admissionNumber: "SK/001", averageHundredths: 9900 }], bottom: [] }],
    } as never);
    expect(out.classes.find((c) => c.class === "JSS 1A")).toMatchObject({ averagePercent: null, changeSinceLastTerm: null });
    expect(out.classes.find((c) => c.class === "JSS 2A")).toMatchObject({ averagePercent: 59, changeSinceLastTerm: -2 });
    expect(out.weakestSubjects[0]).toEqual({ subject: "Maths", averagePercent: 40 });
    expect(JSON.stringify(out)).not.toMatch(/Ada|SK\//);
  });

  it("exam status: not started, currently sitting and submitted are three different counts", () => {
    const row = (attempts: Array<{ submittedAt: string | null }>, extra = {}) => ({ attempts, needsChoice: false, total: null, ...extra });
    const rows = [
      ...Array.from({ length: 6 }, () => row([{ submittedAt: "x" }], { total: 7 })),
      ...Array.from({ length: 7 }, () => row([{ submittedAt: null }])),
      ...Array.from({ length: 9 }, () => row([])), // on the register, never signed in
    ];
    const out = examStatus([{ summary: { subjectName: "Maths", classLevelName: "JSS 2", status: "PUBLISHED", candidateCount: 22 }, results: { rows } as never }]);
    expect(out.exams[0]).toMatchObject({ candidates: 22, notStarted: 9, currentlySitting: 7, submitted: 6, readyForGradebook: 6 });
  });

  it("exam status: small groups never give an individual away, directly or by subtraction", () => {
    const row = (done: boolean | null) => ({ attempts: done === null ? [] : [{ submittedAt: done ? "x" : null }], needsChoice: false, total: null });
    // 20 candidates, exactly one has submitted: the 1 is a band, and so is the smallest exact count beside it.
    const one = examStatus([{ summary: { subjectName: "M", classLevelName: "J", status: "PUBLISHED", candidateCount: 20 }, results: { rows: [row(true), ...Array.from({ length: 7 }, () => row(false)), ...Array.from({ length: 12 }, () => row(null))] } as never }]);
    expect(one.exams[0]).toMatchObject({ submitted: FEW, currentlySitting: FEW, notStarted: 12 });
    // A paper of 3 gets no breakdown at all, and an unavailable result says so instead of reporting zeros.
    const tiny = examStatus([{ summary: { subjectName: "M", classLevelName: "J", status: "PUBLISHED", candidateCount: 3 }, results: { rows: [row(true), row(false), row(null)] } as never }]);
    expect(tiny.exams[0]).toMatchObject({ candidates: FEW, notStarted: null, currentlySitting: null, submitted: null });
    const gone = examStatus([{ summary: { subjectName: "M", classLevelName: "J", status: "PUBLISHED", candidateCount: 30 }, results: null }]);
    expect(gone.exams[0]).toMatchObject({ submitted: null, note: expect.stringMatching(/not available/) });
  });

  it("finance: a one-child level, a tiny school and a handful of debtors identify nobody", () => {
    const d = (debtors: number) => ({
      fees: { percent: 50, billed: 1, collected: 1 }, outstanding: { amount: 1, debtorCount: debtors },
      collectionByGroup: [
        { groupId: "small", label: "SS 3 Gold", billed: 9, collected: 0, percent: 0 },
        { groupId: "big", label: "JSS 1", billed: 9, collected: 9, percent: 100 },
        { groupId: "unassigned", label: "Not enrolled", billed: 9, collected: 9, percent: 100 },
      ],
    }) as never;
    const out = financeSummary(d(2), sizes(40, { small: 1, big: 30 }));
    expect(out.lowestCollectingClasses.map((c) => c.class)).toEqual(["JSS 1"]); // the one-child level and the synthetic bucket are left out
    expect(out.debtorCount).toBe(FEW);
    const tiny = financeSummary(d(2), sizes(3, { small: 1, big: 2 }));
    expect(tiny).toMatchObject({ collectionPercent: null, debtorCount: null, lowestCollectingClasses: [] });
  });

  it("attendance: classes under the minimum are not listed and do not move the school's rate or trend", () => {
    const classes = [
      { groupId: "big", label: "JSS 2A", termRateHundredths: 9000, weeks: [week("w1", 9000), week("w2", 9000), week("w3", 9000)] },
      { groupId: "one", label: "JSS 2B", termRateHundredths: 0, weeks: [week("w1", 0, 5), week("w2", 0, 5), week("w3", 0, 5)] },
    ];
    const r = { weeks: ["w1", "w2", "w3"], thresholdPercent: 80, classes, chronicAbsence: [], missingRegisters: [{ groupId: "one" }, { groupId: "big" }] } as never;
    const out = attendanceSummary(r, sizes(31, { big: 30, one: 1 }));
    expect(out.lowestClasses.map((c) => c.class)).toEqual(["JSS 2A"]);
    expect(out.termRatePercent).toBe(90);
    expect(out.classesWithMissingRegisters).toBe(1);
    expect(attendanceSummary(r, sizes(4, { one: 1 }))).toMatchObject({ termRatePercent: null, lowestClasses: [], studentsBelowThreshold: null });
  });
});
