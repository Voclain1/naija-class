// SchoolKit Exams — service worker (docs/modules/cbt.md D9).
//
// Keeps the app's OWN files so a lab machine that opened the exam page once,
// online, can open it again with the network down (after a power cut, say).
//   * /_next/static/* is content-hashed, so a cached copy is always right:
//     cache first.
//   * Pages: network first, falling back to the last copy.
// Never the API: exam packs and answers live in IndexedDB, handled by the app.
// Bump CACHE to drop every old copy at the next visit.

const CACHE = "school-kit-cbt-v2";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function cacheFirst(request) {
  const hit = await caches.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) (await caches.open(CACHE)).put(request, res.clone());
  return res;
}

async function networkFirst(request) {
  try {
    const res = await fetch(request);
    if (res.ok) (await caches.open(CACHE)).put(request, res.clone());
    return res;
  } catch (e) {
    const hit = await caches.match(request, { ignoreVary: true });
    if (hit) return hit;
    throw e;
  }
}

// The page already open, and the files it loaded before this worker took control, are kept on request from the page.
// Same-origin GETs only, and only the app's own pages and content-hashed files: never the API.
self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "keep" || !Array.isArray(data.urls)) return;
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      for (const raw of data.urls.slice(0, 200)) {
        try {
          const url = new URL(String(raw), self.location.href);
          if (url.origin !== self.location.origin) continue;
          const isAsset = url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/brand/");
          const isPage = !url.pathname.startsWith("/api") && !isAsset && !url.pathname.startsWith("/_next/");
          if (!isAsset && !isPage) continue;
          const res = await fetch(url.href);
          if (res.ok) await cache.put(url.href, res);
        } catch {
          // Offline right now, or gone: the next visit will try again.
        }
      }
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/brand/")) {
    event.respondWith(cacheFirst(request));
  } else {
    event.respondWith(networkFirst(request));
  }
});
