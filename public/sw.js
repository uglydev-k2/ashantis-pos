/* Ashanti's till service worker: lets the installed app reopen with no network.
 * - Page navigations: network first (fresh app when online), cached app shell when offline.
 * - /_next/static assets: cache first (file names are content-hashed).
 * - Supabase API and /api/* are never cached: sales data lives in IndexedDB, not here.
 * - Product photos and the logo (from the shop's website): kept after first view, so they show offline.
 */
const PHOTOS = "akpos-photos-v1";
const SHOP_SITE = "https://ashantiskitchenware.com";
const CACHE = "akpos-shell-v1";
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];

async function cacheShell() {
  const cache = await caches.open(CACHE);
  const res = await fetch("/", { cache: "no-store" });
  if (!res.ok) return;
  const html = await res.clone().text();
  await cache.put("/", res);
  const assets = new Set(SHELL.slice(1));
  for (const m of html.matchAll(/\/_next\/static\/[^"'\s)\\]+/g)) assets.add(m[0]);
  await Promise.all(
    [...assets].map((u) =>
      fetch(u)
        .then((r) => (r.ok ? cache.put(u, r) : undefined))
        .catch(() => undefined),
    ),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(cacheShell().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== PHOTOS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
}

/* Asked for with CORS so the cache stores the real (small) size; pictures without CORS are shown but not kept. */
async function photo(req) {
  const cache = await caches.open(PHOTOS);
  const hit = await cache.match(req.url);
  if (hit) return hit;
  try {
    const res = await fetch(req.url, { mode: "cors", credentials: "omit" });
    if (res.ok) await cache.put(req.url, res.clone());
    return res;
  } catch {
    return fetch(req);
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin === SHOP_SITE && (url.pathname === "/_next/image" || url.pathname === "/logo.png")) {
    event.respondWith(photo(req));
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const res = await Promise.race([fetch(req), timeout(5000)]);
          if (res.ok && url.pathname === "/") {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put("/", copy));
          }
          return res;
        } catch {
          const cached = (await caches.match(url.pathname)) || (await caches.match("/"));
          return cached || new Response("<h1>Offline</h1><p>Open the app once with internet first.</p>", { headers: { "Content-Type": "text/html" } });
        }
      })(),
    );
    return;
  }

  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icons/")) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
    return;
  }

  if (url.pathname === "/manifest.webmanifest") {
    event.respondWith(fetch(req).catch(() => caches.match(req)));
  }
});
