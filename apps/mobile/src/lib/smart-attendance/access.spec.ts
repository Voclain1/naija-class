import { describe, expect, it } from "vitest";

import { hasSmartAttendanceAccess, type PresenceAccess } from "./api";

// The menu entry follows the server's capability answer exactly: any one
// grant earns it, and a missing or empty answer never does.

const NONE: PresenceAccess = {
  administer: false,
  overview: false,
  review: false,
  export: false,
  gateStations: [],
  classroomArms: [],
  enabled: false,
  platformEnabled: false,
};

describe("hasSmartAttendanceAccess", () => {
  it("is false before the server answers and when it grants nothing", () => {
    expect(hasSmartAttendanceAccess(undefined)).toBe(false);
    expect(hasSmartAttendanceAccess(null)).toBe(false);
    expect(hasSmartAttendanceAccess(NONE)).toBe(false);
    // The school/platform switches alone are not a personal grant.
    expect(hasSmartAttendanceAccess({ ...NONE, enabled: true, platformEnabled: true })).toBe(false);
  });

  it("is true for each single capability", () => {
    expect(hasSmartAttendanceAccess({ ...NONE, administer: true })).toBe(true);
    expect(hasSmartAttendanceAccess({ ...NONE, overview: true })).toBe(true);
    expect(hasSmartAttendanceAccess({ ...NONE, review: true })).toBe(true);
    expect(hasSmartAttendanceAccess({ ...NONE, export: true })).toBe(true);
    expect(hasSmartAttendanceAccess({
      ...NONE,
      gateStations: [{ id: "station-1", name: "Main gate", direction: "BOTH" }],
    })).toBe(true);
    expect(hasSmartAttendanceAccess({
      ...NONE,
      classroomArms: [{ id: "arm-1", name: "JSS 2A", classLevelName: "JSS 2" }],
    })).toBe(true);
  });
});
