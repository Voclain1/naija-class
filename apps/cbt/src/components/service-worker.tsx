"use client";

import { useEffect } from "react";

// Registers public/sw.js, which keeps the app's own files so a lab machine can
// open the exam with the network down once it has been opened online (D9).
// Production only: in development it would cache code being edited.
export function ServiceWorker() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    // The page that registers the worker, and the scripts it already loaded, were fetched BEFORE the worker controlled
    // anything, so the worker never saw them. Without this, a power cut right after the first visit leaves a computer
    // that cannot open the exam app offline. Tell the worker to keep them now (same-origin, content-hashed files only).
    const keep = async () => {
      const ready = await navigator.serviceWorker.ready;
      const urls = [location.pathname + location.search]
        .concat(performance.getEntriesByType("resource").map((e) => e.name))
        .filter((u) => {
          try {
            const url = new URL(u, location.href);
            return url.origin === location.origin && (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/brand/") || url.pathname === location.pathname);
          } catch {
            return false;
          }
        });
      ready.active?.postMessage({ type: "keep", urls });
    };
    navigator.serviceWorker.register("/sw.js").then(keep).catch(() => undefined);
  }, []);
  return null;
}
