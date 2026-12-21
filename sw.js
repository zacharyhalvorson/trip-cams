/* Trip Cams: versioned app shell plus bounded runtime caches. */
const CACHE_NAME = 'tripcams-v67';
const STATIC_ASSETS = [
  './', 'index.html', 'css/styles.css', 'js/app.js', 'js/viewport.js', 'js/api.js',
  'js/cameras.js', 'js/map.js', 'js/basemap.js', 'js/status-bar.js', 'js/scroll-follow.js', 'js/weather.js', 'js/weather-palette.js', 'js/camera-timeline.js', 'data/route.json', 'data/region-bounds.json',
  'data/cameras-ab.json', 'data/cameras-bc.json', 'data/cameras-wa.json',
  'img/placeholder.svg', 'img/icon-192.png', 'img/icon-512.png',
  'img/apple-touch-icon.png', 'img/favicon.png', 'manifest.json',
  'vendor/leaflet/leaflet.css', 'vendor/leaflet/leaflet.js',
  'vendor/leaflet/images/marker-icon.png', 'vendor/leaflet/images/marker-icon-2x.png',
  'vendor/leaflet/images/marker-shadow.png', 'vendor/leaflet/images/layers.png',
  'vendor/leaflet/images/layers-2x.png',
  'vendor/markercluster/MarkerCluster.css', 'vendor/markercluster/MarkerCluster.Default.css',
  'vendor/markercluster/leaflet.markercluster.js',
  'vendor/protomaps/protomaps-leaflet.js',
];
const API_CACHE = 'tripcams-api-v2';
const IMAGE_CACHE = 'tripcams-images-v2';
const TILE_CACHE = 'tripcams-tiles-v2';
const META_CACHE = 'tripcams-runtime-meta-v1';
const API_CACHE_DURATION = 5 * 60 * 1000;
const ROUTING_CACHE_DURATION = 24 * 60 * 60 * 1000;
const IMAGE_CACHE_DURATION = 2 * 60 * 1000;
const TILE_CACHE_DURATION = 24 * 60 * 60 * 1000;
const LIMITS = { [API_CACHE]: 120, [IMAGE_CACHE]: 150, [TILE_CACHE]: 400 };
const staticUrls = new Set(STATIC_ASSETS.map(p => new URL(p, self.registration.scope).href));

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache =>
    cache.addAll(STATIC_ASSETS.map(url => new Request(new URL(url, self.registration.scope), { cache: 'reload' })))));
});
self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keep = new Set([CACHE_NAME, API_CACHE, IMAGE_CACHE, TILE_CACHE, META_CACHE, 'tripcams-weather-v2']);
    // Only clean our caches; preserve other applications on the same origin.
    await Promise.all((await caches.keys()).filter(k => k.startsWith('tripcams-') && !keep.has(k)).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const background = [];
  const response = handleRequest(event.request, task => background.push(task), event.clientId);
  event.respondWith(response);
  // Keep writes alive after returning a response, including opaque images.
  event.waitUntil(response.then(() => Promise.allSettled(background)).catch(() => {}));
});

async function safeMatch(name, key) {
  try { return await (await caches.open(name)).match(key); } catch { return null; }
}
function canonicalKey(request) {
  const url = new URL(request.url);
  // Remove only our cache buster, never signed/authentication query parameters.
  url.searchParams.delete('_t');
  url.searchParams.delete('_fresh');
  return url.href;
}
async function cachedAt(key) {
  try { return Number(await (await safeMatch(META_CACHE, key))?.text()) || 0; } catch { return 0; }
}

// Serialize writes and eviction so concurrent image loads cannot overrun limits.
const writeQueues = new Map();
function saveRuntime(name, key, response) {
  const copy = response.clone();
  const task = (writeQueues.get(name) || Promise.resolve()).then(async () => {
    try {
      const cache = await caches.open(name);
      const meta = await caches.open(META_CACHE);
      try {
        await cache.put(key, copy.clone()); // Cache.put supports opaque responses as-is.
      } catch (error) {
        if (error.name !== 'QuotaExceededError') throw error;
        // Recover from a full cache rather than remaining permanently unable
        // to save any of the cameras encountered later in the trip.
        const old = await cache.keys();
        for (const item of old.slice(0, Math.max(1, Math.ceil(old.length / 2)))) {
          await cache.delete(item);
          await meta.delete(item);
        }
        await cache.put(key, copy);
      }
      await meta.put(key, new Response(String(Date.now())));
      const keys = await cache.keys();
      for (const oldest of keys.slice(0, Math.max(0, keys.length - LIMITS[name]))) {
        await cache.delete(oldest);
        await meta.delete(oldest);
      }
    } catch { /* quota/private-mode failures must never discard a network response */ }
  });
  writeQueues.set(name, task);
  return task;
}
function markedCached(response, timestamp) {
  if (response.type === 'opaque') return response;
  const headers = new Headers(response.headers);
  headers.set('x-tripcams-cached', '1');
  headers.set('x-tripcams-cached-at', String(timestamp));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
async function network(request, timeoutMs, consume = false) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (request.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  request.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    const response = await fetch(request, { signal: controller.signal });
    if (!consume || response.type === 'opaque') return response;
    // JSON deadlines include a stalled body, not just response headers.
    return new Response(await response.blob(), { status: response.status, statusText: response.statusText, headers: response.headers });
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', abort);
  }
}
async function handleRequest(request, background, clientId) {
  const url = new URL(request.url);
  // Weather owns its timestamped, bounded cache. Never place radar frames in
  // the camera/API caches or replace a requested time with a different one.
  if (url.hostname === 'geo.weather.gc.ca' || url.hostname === 'api.rainviewer.com' || url.hostname === 'tilecache.rainviewer.com' ||
      (url.hostname === 'trip-cams-cors.road-trip-cameras-app.workers.dev' &&
       url.searchParams.get('url')?.startsWith('https://geo.weather.gc.ca/geomet?'))) return fetch(request);
  // A shell release is immutable. Revalidating individual JS files in this
  // cache can mix incompatible releases while the page is still running.
  const shell = request.mode === 'navigate' && url.origin === self.location.origin
    ? new URL('index.html', self.registration.scope).href : url.href;
  if (staticUrls.has(shell)) {
    const cached = await safeMatch(CACHE_NAME, shell);
    if (cached) return cached;
    try { return await network(request, 6000); } catch { return new Response('Offline', { status: 503 }); }
  }
  if (isMapTile(url)) return cachedMedia(request, TILE_CACHE, TILE_CACHE_DURATION, background, clientId);
  if (request.destination === 'image' || isCameraImage(url)) {
    return cachedMedia(request, IMAGE_CACHE, IMAGE_CACHE_DURATION, background, clientId);
  }
  if (isRoutingApi(url) || isApiRequest(url)) {
    const key = request.url;
    const saved = await safeMatch(API_CACHE, key);
    const at = saved ? await cachedAt(key) : 0;
    const ttl = isRoutingApi(url) ? ROUTING_CACHE_DURATION : API_CACHE_DURATION;
    if (saved && (self.navigator.onLine === false || (request.cache !== 'reload' && Date.now() - at < ttl))) return markedCached(saved, at);
    try {
      const response = await network(request, 10000, true);
      if (!response.ok && saved) return markedCached(saved, at);
      if (response.ok) background(saveRuntime(API_CACHE, key, response));
      return response;
    } catch {
      if (saved) return markedCached(saved, at);
      return new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
    }
  }
  return fetch(request);
}
async function cachedMedia(request, name, ttl, background, clientId) {
  const key = canonicalKey(request);
  const saved = await safeMatch(name, key);
  const at = saved ? await cachedAt(key) : 0;
  if (saved && !new URL(request.url).searchParams.has('_fresh') && request.cache !== 'reload' && Date.now() - at < ttl) return saved;
  if (saved && self.navigator.onLine === false) {
    if (name === IMAGE_CACHE) background(reportSavedImage(clientId, at));
    return saved;
  }
  try {
    const response = await network(request, 5000);
    if (!response.ok && response.type !== 'opaque') {
      if (saved) {
        if (name === IMAGE_CACHE) background(reportSavedImage(clientId, at));
        return saved;
      }
      return response;
    }
    background(saveRuntime(name, key, response));
    return response;
  } catch {
    if (request.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    if (saved) {
      if (name === IMAGE_CACHE) background(reportSavedImage(clientId, at));
      return saved;
    }
    return new Response('', { status: 503 });
  }
}
async function reportSavedImage(clientId, at) {
  try { (await self.clients.get(clientId))?.postMessage({ type: 'CACHED_IMAGE', cachedAt: at }); } catch { /* closed tab */ }
}
function isRoutingApi(url) { return url.hostname === 'router.project-osrm.org'; }
function isMapTile(url) {
  return url.hostname.endsWith('.arcgisonline.com') || url.hostname === 'who.maptiles.arcgis.com' ||
    (url.hostname === 'tiles.openfreemap.org' && url.pathname.endsWith('.pbf')) || url.hostname.endsWith('.tile.openstreetmap.org');
}
function isCameraImage(url) {
  if (url.pathname.startsWith('/api/')) return false;
  return /\.(jpe?g|png|gif|webp)$/i.test(url.pathname) || /\/cctv\//i.test(url.pathname);
}
function isApiRequest(url) {
  return url.origin !== self.location.origin && !isMapTile(url);
}

// ── Push Notifications ──────────────────────────────────────

function showIncidentNotification(data) {
  return self.registration.showNotification(data.title || 'Trip Cams', {
    body: data.body,
    icon: 'img/icon-192.png',
    badge: 'img/icon-192.png',
    tag: data.tag || 'incident',
    data: { lat: data.lat, lon: data.lon, zoom: data.zoom || 13 },
    renotify: true,
  });
}

self.addEventListener('push', (event) => {
  let data = { title: 'Trip Cams', body: 'New incident on your route' };
  if (event.data) {
    try { data = event.data.json(); } catch (e) {
      data.body = event.data.text();
    }
  }
  event.waitUntil(showIncidentNotification(data));
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SHOW_NOTIFICATION') {
    event.waitUntil(showIncidentNotification(event.data));
  }
});

// Handle notification click — navigate to incident location on map
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { lat, lon, zoom } = event.notification.data || {};
  const hashParam = (lat && lon) ? `#incident=${lat},${lon},${zoom || 13}` : '';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      // Focus existing window and navigate
      for (const client of windowClients) {
        if (client.url.includes(self.registration.scope)) {
          client.focus();
          client.postMessage({ type: 'NAVIGATE_INCIDENT', lat, lon, zoom: zoom || 13 });
          return;
        }
      }
      // No existing window — open a new one
      return clients.openWindow('./' + hashParam);
    })
  );
});
