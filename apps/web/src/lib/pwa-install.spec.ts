import { describe, expect, it } from "vitest";

import { installBannerDecision, isIos, isSnoozed, isStandalone } from "./pwa-install";

describe("installBannerDecision", () => {
  const base = {
    authed: true,
    hasInstallPrompt: true,
    standalone: false,
    snoozed: false,
    dismissedThisSession: false,
  };

  it("shows for a signed-in person the browser offered installation to", () => {
    expect(installBannerDecision(base)).toBe("show");
  });

  it("never shows before sign-in", () => {
    expect(installBannerDecision({ ...base, authed: false })).toBe("hide");
  });

  it("hides when already installed, snoozed, dismissed, or not offered", () => {
    expect(installBannerDecision({ ...base, standalone: true })).toBe("hide");
    expect(installBannerDecision({ ...base, snoozed: true })).toBe("hide");
    expect(installBannerDecision({ ...base, dismissedThisSession: true })).toBe("hide");
    expect(installBannerDecision({ ...base, hasInstallPrompt: false })).toBe("hide");
  });
});

describe("helpers", () => {
  it("snooze only while the stored time is in the future", () => {
    expect(isSnoozed(null, 100)).toBe(false);
    expect(isSnoozed("50", 100)).toBe(false);
    expect(isSnoozed("150", 100)).toBe(true);
    expect(isSnoozed("junk", 100)).toBe(false);
  });

  it("standalone from either signal", () => {
    expect(isStandalone(true, false)).toBe(true);
    expect(isStandalone(false, true)).toBe(true);
    expect(isStandalone(false, false)).toBe(false);
  });

  it("detects iOS for the Add to Home Screen instructions", () => {
    expect(isIos("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)")).toBe(true);
    expect(isIos("Mozilla/5.0 (Linux; Android 14)")).toBe(false);
  });
});
