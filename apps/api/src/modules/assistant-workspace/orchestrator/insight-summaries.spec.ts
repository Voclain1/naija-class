import { describe, expect, it } from "vitest";

import { academicSummary, attendanceSummary, attendanceTrend, examStatus, financeSummary, MIN_GROUP } from "./insight-summaries.js";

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
    } as never);
    expect(out).toEqual({ collectionPercent: 72, debtorCount: 14, lowestCollectingClasses: [{ class: "JSS 2A", collectedPercent: 20 }, { class: "JSS 1A", collectedPercent: 90 }] });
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
    } as never);
    expect(out.studentsBelowThreshold).toBe(2);
    expect(out.classesWithMissingRegisters).toBe(3);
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

  it("exam status: counts only", () => {
    const out = examStatus([
      {
        summary: { subjectName: "Maths", classLevelName: "JSS 2", status: "PUBLISHED", candidateCount: 3 },
        results: {
          rows: [
            { attempts: [{ submittedAt: "x" }], needsChoice: false, total: 7, firstName: "Ada" },
            { attempts: [{ submittedAt: null }], needsChoice: false, total: null, firstName: "Bayo" },
            { attempts: [{ submittedAt: "x" }, { submittedAt: "x" }], needsChoice: true, total: null, firstName: "Chi" },
          ],
        } as never,
      },
    ]);
    expect(out.exams[0]).toEqual({ subject: "Maths", level: "JSS 2", state: "published", students: 3, finished: 2, notFinished: 1, needingAComputerChoice: 1, readyForGradebook: 1 });
    expect(JSON.stringify(out)).not.toMatch(/Ada|Bayo|Chi/);
  });
});
