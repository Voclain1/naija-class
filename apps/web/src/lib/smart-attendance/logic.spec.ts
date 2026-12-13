import { describe, expect, it } from "vitest";

import {
  csvCell, formatMinutes, isMobileCredential, minutesToTime, outcomeLabel,
  scanFeedback, shortHolderId, summarizeDays, timeToMinutes, todayLagos,
} from "./logic";

describe("smart attendance logic", () => {
  it("uses the Lagos school day", () => {
    // 23:30 UTC is already the next day in Lagos (UTC+1).
    expect(todayLagos(new Date("2026-12-13T23:30:00Z"))).toBe("2026-12-14");
    expect(todayLagos(new Date("2026-12-13T10:00:00Z"))).toBe("2026-12-13");
  });
  it("formats minutes and times", () => {
    expect(formatMinutes(45)).toBe("45m");
    expect(formatMinutes(125)).toBe("2h 5m");
    expect(formatMinutes(null)).toBe("—");
    expect(minutesToTime(450)).toBe("07:30");
    expect(timeToMinutes("07:30")).toBe(450);
    expect(timeToMinutes("25:00")).toBeNull();
  });
  it("labels outcomes and feedback without simulating confirmation", () => {
    expect(outcomeLabel("ALREADY_IN")).toBe("Already in");
    expect(scanFeedback("RECORDED", "IN").tone).toBe("success");
    expect(scanFeedback("ALREADY_IN", "IN").tone).toBe("duplicate");
    expect(scanFeedback("NO_OPEN_VISIT", "OUT").tone).toBe("warning");
  });
  it("summarizes a bounded day page", () => {
    const summary = summarizeDays([
      { holderKind: "STUDENT", holderId: "a", schoolDay: "2026-12-13", firstIn: "x", lastOut: null, openSince: "x", completedMinutes: 0, lateMinutes: 12, missingCheckout: false, reviewRequired: true, policyVersion: 1 },
      { holderKind: "STAFF", holderId: "b", schoolDay: "2026-12-13", firstIn: "x", lastOut: "y", openSince: null, completedMinutes: 400, lateMinutes: 0, missingCheckout: true, reviewRequired: false, policyVersion: 1 },
    ]);
    expect(summary).toMatchObject({ total: 2, present: 2, open: 1, late: 1, missingCheckout: 1, reviewRequired: 1, completedMinutes: 400 });
  });
  it("recognises rotating mobile credentials and escapes CSV", () => {
    expect(isMobileCredential(`sk-presence:v1:${"a".repeat(43)}`)).toBe(true);
    expect(isMobileCredential("printed-card-code")).toBe(false);
    expect(shortHolderId("12345678-1234-1234-1234-123456789abc")).toBe("…789abc");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
  });
});
