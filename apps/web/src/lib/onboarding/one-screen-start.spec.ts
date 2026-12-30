import { describe, expect, it } from "vitest";

import { initialCalendarState } from "@/lib/academic-calendar/calendar-form-state";

import {
  DEFAULT_CLASS_GROUPS,
  oneScreenProblems,
  termSummaryLine,
  toggleClassGroup,
} from "./one-screen-start";

describe("one-screen start", () => {
  it("starts with Nursery + Primary ticked", () => {
    expect(DEFAULT_CLASS_GROUPS).toEqual(["nursery", "primary"]);
  });

  it("toggles a class group on and off", () => {
    expect(toggleClassGroup(["nursery"], "jss")).toEqual(["nursery", "jss"]);
    expect(toggleClassGroup(["nursery", "jss"], "nursery")).toEqual(["jss"]);
  });

  it("shows the current term as one line", () => {
    const { state } = initialCalendarState(new Date(Date.UTC(2026, 11, 30)));
    expect(termSummaryLine(state)).toBe(
      "Second Term · 8 Jan 2027 – 5 Apr 2027 · 2026/2027 school year",
    );
  });

  it("names each problem in plain words", () => {
    expect(
      oneScreenProblems({
        name: "",
        phone: "123",
        classGroups: [],
        needsConsent: true,
        consented: false,
      }),
    ).toEqual([
      "Enter your school's name.",
      "Enter a phone number with 10–15 digits.",
      "Choose at least one group of classes.",
      "Tick the box to agree before finishing setup.",
    ]);
  });

  it("is ready with name, phone and one group — no consent re-ask", () => {
    expect(
      oneScreenProblems({
        name: "Sunrise Academy",
        phone: "+2348012345678",
        classGroups: ["primary"],
        needsConsent: false,
        consented: false,
      }),
    ).toEqual([]);
  });
});
