// SchoolKit staff app — service worker.
//
// Installability only. This worker deliberately caches NOTHING: the staff
// app shows one school's records on devices that may be shared, so no page,
// API response or asset is kept on the device by this worker. Every request
// goes to the network exactly as it would without a worker; offline, the
// browser shows its own error rather than a stale copy of school data.

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  // Drop caches an earlier worker (or another app on this origin) may have
  // left under our scope, then take control.
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Network-only: present so the app is installable, never respondWith a cache.
self.addEventListener("fetch", () => {});
