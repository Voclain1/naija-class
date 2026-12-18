import { describe, expect, it } from "vitest";

import { formatDisplayDate, formatDisplayDateTime } from "./format-date";

describe("formatDisplayDate (#633)", () => {
  it("renders dd MMM yyyy, unambiguous day-first", () => {
    expect(formatDisplayDate("2026-12-17T00:00:00.000Z")).toBe("17 Dec 2026");
    expect(formatDisplayDate("2026-01-05T00:00:00.000Z")).toBe("05 Jan 2026");
  });

  it("accepts Date objects", () => {
    expect(formatDisplayDate(new Date(Date.UTC(2026, 11, 17)))).toBe("17 Dec 2026");
  });

  it("renders an em dash for missing or invalid values", () => {
    expect(formatDisplayDate(null)).toBe("—");
    expect(formatDisplayDate(undefined)).toBe("—");
    expect(formatDisplayDate("not-a-date")).toBe("—");
  });

  it("date-time keeps the same day-first date", () => {
    expect(formatDisplayDateTime("2026-12-17T10:30:00.000Z")).toContain("17 Dec 2026");
    expect(formatDisplayDateTime(null)).toBe("—");
  });
});
