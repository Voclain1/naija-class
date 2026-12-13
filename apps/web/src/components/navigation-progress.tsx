"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { stripBasePath } from "@/lib/base-path";

const SHOW_DELAY_MS = 150;
const MAX_FEEDBACK_MS = 15_000;

function routeKey(pathname: string, query: string) {
  return `${pathname}?${query}`;
}

function browserRoute(url: URL | Location) {
  return routeKey(stripBasePath(url.pathname), new URLSearchParams(url.search).toString());
}

export function NavigationProgress() {
  const [visible, setVisible] = useState(false);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const route = routeKey(pathname, searchParams.toString());
  const committedRoute = useRef(route);
  const clearFeedback = useRef<(() => void) | null>(null);

  useEffect(() => {
    let delay: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    function clearTimers() {
      clearTimeout(delay);
      clearTimeout(deadline);
      delay = undefined;
      deadline = undefined;
    }

    function clearPending() {
      clearTimers();
      setVisible(false);
    }

    function beginPending() {
      clearTimers();
      delay = setTimeout(() => setVisible(true), SHOW_DELAY_MS);
      // A failed or abandoned transition may never commit a different route.
      deadline = setTimeout(clearPending, MAX_FEEDBACK_MS);
    }

    function onClick(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

      const anchor = (event.target as Element | null)?.closest?.("a");
      if (!anchor || anchor.hasAttribute("download")) return;
      if (anchor.target && anchor.target !== "_self") return;

      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#")) return;

      let url: URL;
      try {
        url = new URL(href, window.location.href);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      if (browserRoute(url) !== browserRoute(window.location)) beginPending();
    }

    function onPopState() {
      // Hash entries change browser history without committing a Next route.
      // Returning to the displayed route also ends an interrupted transition.
      if (browserRoute(window.location) === committedRoute.current) {
        clearPending();
      } else {
        beginPending();
      }
    }

    function onHashChange() {
      if (browserRoute(window.location) === committedRoute.current) clearPending();
    }

    clearFeedback.current = clearPending;
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("pagehide", clearPending);
    window.addEventListener("pageshow", clearPending);
    return () => {
      clearTimers();
      clearFeedback.current = null;
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("pagehide", clearPending);
      window.removeEventListener("pageshow", clearPending);
    };
  }, []);

  useEffect(() => {
    committedRoute.current = route;
    clearFeedback.current?.();
  }, [route]);

  if (!visible) return null;

  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-0.5" data-navigation-progress>
      <span className="sr-only">Loading page</span>
      <div aria-hidden="true" className="h-full bg-primary motion-safe:animate-pulse" />
    </div>
  );
}
