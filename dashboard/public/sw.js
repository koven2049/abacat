// The server prepends assetPrefix and the integrity map for this release.
const cachePrefix = "aiusage-offline-";
const cacheName = cachePrefix + assetPrefix;
const offlinePage = assetPrefix + "/offline.html";

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    const requests = Object.entries(integrity).map(([path, hash]) => new Request(new URL(path, self.location.origin), {
      mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store", integrity: hash,
    }));
    await cache.addAll(requests);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(cachePrefix) && name !== cacheName)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
    // Retire subscriptions left by older installations, without prompting for permission.
    try {
      const subscription = await self.registration?.pushManager?.getSubscription();
      await subscription?.unsubscribe();
    } catch { /* The server has already revoked the subscription. */ }
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.search) return;

  if (request.mode === "navigate" && url.pathname === "/") {
    // Preserve every HTTP response, including authentication and server errors.
    event.respondWith(fetch(request).catch(async () =>
      await caches.match(offlinePage, { cacheName }) || Response.error()));
  } else if (Object.hasOwn(integrity, url.pathname)) {
    event.respondWith(caches.match(url.pathname, { cacheName }).then((response) => response || fetch(request)));
  }
});
