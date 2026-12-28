// Pure rules for the "Install SchoolKit" prompt (components/pwa/).
// Kept DOM-free so Vitest covers them — see vitest.config.ts.

/** Seconds after sign-in before the install banner appears. */
export const INSTALL_PROMPT_DELAY_MS = 3000;

/** "Not now" hides the banner for this long; the topbar button stays. */
export const INSTALL_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

export const INSTALL_SNOOZE_KEY = "schoolkit:pwa-install-snoozed-until";

export function isSnoozed(snoozedUntil: string | null, now: number): boolean {
  if (!snoozedUntil) return false;
  const until = Number(snoozedUntil);
  return Number.isFinite(until) && until > now;
}

/** Already running as the installed app (or iOS home-screen app). */
export function isStandalone(displayModeStandalone: boolean, iosStandalone: boolean): boolean {
  return displayModeStandalone || iosStandalone;
}

export function isIos(userAgent: string): boolean {
  return /iphone|ipad|ipod/i.test(userAgent);
}

export type InstallBannerDecision = "show" | "hide";

/**
 * The banner only ever interrupts a signed-in person, a few seconds in,
 * when the browser has actually offered installation and they have not
 * recently said "Not now". iOS Safari never offers it, so iOS gets the
 * topbar button + instructions instead of a banner.
 */
export function installBannerDecision(input: {
  authed: boolean;
  hasInstallPrompt: boolean;
  standalone: boolean;
  snoozed: boolean;
  dismissedThisSession: boolean;
}): InstallBannerDecision {
  if (!input.authed || !input.hasInstallPrompt) return "hide";
  if (input.standalone || input.snoozed || input.dismissedThisSession) return "hide";
  return "show";
}
