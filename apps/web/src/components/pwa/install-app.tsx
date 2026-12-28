"use client";

import { Download, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth/use-auth";
import { withBasePath } from "@/lib/base-path";
import {
  INSTALL_PROMPT_DELAY_MS,
  INSTALL_SNOOZE_KEY,
  INSTALL_SNOOZE_MS,
  installBannerDecision,
  isIos,
  isSnoozed,
  isStandalone,
} from "@/lib/pwa-install";

// "Install SchoolKit" — the staff app as an installable PWA, ahead of the
// app stores. Real app shell, same SchoolKit inside, updates instantly.
//
// Two surfaces, one state:
//   * a banner a few seconds after sign-in (owner's ask, 2026-12-28), only
//     when the browser has offered installation (beforeinstallprompt);
//   * a permanent "Install app" button in the topbar (InstallAppButton),
//     which triggers that same offer, or — iOS Safari and browsers that
//     never offer — shows the manual Add to Home Screen steps.
//
// The beforeinstallprompt event can fire on the sign-in page, before anyone
// is signed in, so it is captured here at the root and held until sign-in.
// The service worker (public/sw.js) caches nothing: shared devices must
// never keep a copy of a school's records.

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

interface InstallContextValue {
  installed: boolean;
  /** Trigger the browser install offer, or show manual steps if none. */
  install: () => void;
}

const InstallContext = createContext<InstallContextValue>({ installed: false, install: () => {} });

export function useInstallApp(): InstallContextValue {
  return useContext(InstallContext);
}

export function InstallAppProvider({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const deferred = useRef<BeforeInstallPromptEvent | null>(null);
  const [hasPrompt, setHasPrompt] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [bannerReady, setBannerReady] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [showSteps, setShowSteps] = useState(false);
  const [ios, setIos] = useState(false);

  // Register the (network-only) worker and capture the install offer.
  useEffect(() => {
    setIos(isIos(navigator.userAgent));
    setInstalled(
      isStandalone(
        window.matchMedia("(display-mode: standalone)").matches,
        (navigator as { standalone?: boolean }).standalone === true,
      ),
    );
    if (process.env.NODE_ENV === "production" && "serviceWorker" in navigator) {
      navigator.serviceWorker.register(withBasePath("/sw.js")).catch(() => undefined);
    }
    const onPrompt = (event: Event) => {
      event.preventDefault();
      deferred.current = event as BeforeInstallPromptEvent;
      setHasPrompt(true);
    };
    const onInstalled = () => {
      deferred.current = null;
      setHasPrompt(false);
      setInstalled(true);
      setShowSteps(false);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  // A few seconds after sign-in — not on the sign-in page, not instantly.
  useEffect(() => {
    if (status !== "authed") {
      setBannerReady(false);
      return;
    }
    const timer = setTimeout(() => setBannerReady(true), INSTALL_PROMPT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [status]);

  const install = useCallback(() => {
    const event = deferred.current;
    if (!event) {
      setShowSteps(true);
      return;
    }
    void (async () => {
      await event.prompt();
      const choice = await event.userChoice;
      // The offer is single-use either way.
      deferred.current = null;
      setHasPrompt(false);
      if (choice.outcome === "dismissed") setDismissed(true);
    })();
  }, []);

  const snooze = useCallback(() => {
    try {
      localStorage.setItem(INSTALL_SNOOZE_KEY, String(Date.now() + INSTALL_SNOOZE_MS));
    } catch {
      // Private mode etc.: session dismissal below still applies.
    }
    setDismissed(true);
  }, []);

  let snoozed = false;
  try {
    snoozed = typeof window !== "undefined" && isSnoozed(localStorage.getItem(INSTALL_SNOOZE_KEY), Date.now());
  } catch {
    snoozed = false;
  }

  const showBanner =
    bannerReady &&
    installBannerDecision({
      authed: status === "authed",
      hasInstallPrompt: hasPrompt,
      standalone: installed,
      snoozed,
      dismissedThisSession: dismissed,
    }) === "show";

  return (
    <InstallContext.Provider value={{ installed, install }}>
      {children}

      {showBanner && (
        <div
          role="region"
          aria-label="Install SchoolKit"
          className="fixed inset-x-3 bottom-3 z-50 mx-auto flex max-w-md items-center gap-3 rounded-xl border border-border bg-card p-3 shadow-lg sm:inset-x-auto sm:right-6 sm:bottom-6"
          style={{ marginBottom: "env(safe-area-inset-bottom)" }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- public/ brand file, base-path prefixed */}
          <img src={withBasePath("/brand/schoolkit-favicon-128.png")} alt="" className="h-10 w-10 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">Install SchoolKit</p>
            <p className="text-xs text-muted-foreground">
              Put it on this phone like an app — faster to open, always up to date.
            </p>
          </div>
          <Button size="sm" onClick={install} className="shrink-0">
            Install
          </Button>
          <Button size="icon" variant="ghost" onClick={snooze} aria-label="Not now" className="shrink-0">
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}

      {showSteps && !installed && (
        <div
          role="region"
          aria-label="How to install SchoolKit"
          className="fixed inset-x-3 bottom-3 z-50 mx-auto max-w-md rounded-xl border border-border bg-card p-4 shadow-lg sm:inset-x-auto sm:right-6 sm:bottom-6"
          style={{ marginBottom: "env(safe-area-inset-bottom)" }}
        >
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold">Install SchoolKit</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {ios
                  ? "Tap Share in Safari, then “Add to Home Screen”."
                  : "Open your browser menu, then tap “Install app” or “Add to Home screen”."}
              </p>
            </div>
            <Button size="icon" variant="ghost" onClick={() => setShowSteps(false)} aria-label="Close" className="shrink-0">
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </InstallContext.Provider>
  );
}

/** Permanent topbar place to tap — icon on phones, labelled from sm up. */
export function InstallAppButton() {
  const { installed, install } = useInstallApp();
  if (installed) return null;
  return (
    <Button variant="ghost" size="sm" onClick={install} aria-label="Install SchoolKit app" className="gap-1.5 px-2 sm:px-3">
      <Download className="h-4 w-4" aria-hidden />
      <span className="hidden sm:inline">Install app</span>
    </Button>
  );
}
