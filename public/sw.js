// Flex Log service worker.
// - Keeps the app working offline (cache-first app shell).
// - A new deploy changes VERSION, so phones install the new code in the
//   background and the app shows "Update available" until the driver taps it.
// VERSION and NOTES are rewritten by `npm run release` / `npm run deploy`.
const VERSION = "1.0.0";
const NOTES = "";

const CACHE = "flexlog-shell-" + VERSION;
const FONT_CACHE = "flexlog-fonts";
// Relative to this file, so the app works at a site root (Cloudflare) or in a
// sub-folder such as ihmpartners.github.io/flextrack/ (GitHub Pages).
const SHELL = [
  "./",
  "./app.js",
  "./config.js",
  "./styles.css",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))),
  );
  // No skipWaiting here: the new version waits until the driver taps "Update",
  // so a half-filled form is never reloaded out from under them.
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith("flexlog-shell-") && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
  if (event.data && event.data.type === "GET_VERSION") {
    event.source && event.source.postMessage({ type: "VERSION", version: VERSION, notes: NOTES });
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (url.pathname.includes("/api/")) return; // data always goes to the network; the app queues offline
    if (req.mode === "navigate") {
      event.respondWith(caches.match("./").then((hit) => hit || fetch(req)));
      return;
    }
    if (url.pathname.endsWith("/config.js")) {
      // Network first, so a changed API address reaches phones without a new app version.
      event.respondWith(fetch(req).then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone()));
        return res;
      }).catch(() => caches.match(req, { ignoreSearch: true })));
      return;
    }
    event.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)));
    return;
  }

  // Google Fonts: serve the saved copy, refresh it in the background.
  if (url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
    event.respondWith((async () => {
      const cache = await caches.open(FONT_CACHE);
      const hit = await cache.match(req);
      const net = fetch(req).then((res) => {
        if (res.ok || res.type === "opaque") cache.put(req, res.clone());
        return res;
      }).catch(() => hit);
      return hit || net;
    })());
  }
});
