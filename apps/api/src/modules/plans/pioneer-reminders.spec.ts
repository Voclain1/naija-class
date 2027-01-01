import { describe, expect, it } from "vitest";
import { pioneerReminderDue } from "./pioneer-reminders.service.js";
describe("pioneer reminders", () => {
  const end = new Date("2027-04-01T22:59:59Z");
  it("fires at 30/14/7/expiry only", () => {
    expect(pioneerReminderDue(end, new Date("2027-03-02T22:59:59Z"))).toBe(30);
    expect(pioneerReminderDue(end, new Date("2027-03-18T22:59:59Z"))).toBe(14);
    expect(pioneerReminderDue(end, new Date("2027-03-25T22:59:59Z"))).toBe(7);
    expect(pioneerReminderDue(end, new Date("2027-04-02T10:00:00Z"))).toBe(0);
    expect(pioneerReminderDue(end, new Date("2027-03-10T00:00:00Z"))).toBeNull();
  });
});
