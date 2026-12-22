import { describe, expect, it } from "vitest";

import { roleQueueFor } from "./role-queue";

const ALL = [
  "report-card.read",
  "reports.completeness.read",
  "timetable.read",
  "exam-paper.read",
  "question.read",
  "grading-scheme.read",
  "behaviour.read",
  "messages.read",
  "student.read",
  "admission.read",
  "calendar-event.read",
];

describe("roleQueueFor", () => {
  it("gives each delegated duty its own queue, in duty order", () => {
    expect(roleQueueFor(["teacher", "hod_coordinator"], ALL)?.cards.map((c) => c.href)).toEqual([
      "/report-cards",
      "/reports",
      "/timetable",
    ]);
    expect(roleQueueFor(["exam_officer"], ALL)?.heading).toBe("Exams and results queue");
    expect(roleQueueFor(["guidance_counsellor"], ALL)?.cards[0]?.href).toBe("/behaviour");
    expect(roleQueueFor(["secretary"], ALL)?.cards[0]?.href).toBe("/admissions");
  });

  it("never offers a page the viewer's permissions would refuse", () => {
    const queue = roleQueueFor(["secretary"], ["admission.read"]);
    expect(queue?.cards.map((c) => c.href)).toEqual(["/admissions"]);
    expect(roleQueueFor(["secretary"], [])).toBeNull();
  });

  it("never offers the page already on screen as a queue card", () => {
    expect(
      roleQueueFor(["guidance_counsellor"], ALL, "/behaviour")?.cards.map((c) => c.href),
    ).toEqual(["/messages", "/students"]);
    expect(
      roleQueueFor(["secretary"], ALL, "/admissions")?.cards.map((c) => c.href),
    ).toEqual(["/messages", "/students", "/events"]);
    expect(
      roleQueueFor(["hod_coordinator"], ALL, "/reports")?.cards.map((c) => c.href),
    ).toEqual(["/report-cards", "/timetable"]);
  });

  it("merges two duties without duplicate cards, and leaves owner/admin alone", () => {
    const both = roleQueueFor(["hod_coordinator", "exam_officer"], ALL);
    expect(both?.heading).toBe("Your queue");
    expect(new Set(both?.cards.map((c) => c.href)).size).toBe(both?.cards.length);
    expect(roleQueueFor(["admin", "secretary"], ALL)).toBeNull();
    expect(roleQueueFor(["teacher"], ALL)).toBeNull();
  });
});
