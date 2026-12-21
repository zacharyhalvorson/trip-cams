const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(fetcher = async () => new Response('live')) {
  const stores = new Map(), events = {}, messages = [], timers = new Map();
  let now = Date.now(), nextTimer = 0, storageFails = false, quotaOn = null;
  const clone = value => value?.clone();
  const keyOf = key => typeof key === 'string' ? key : key.url;
  const caches = {
    async open(name) {
      if (storageFails) throw new Error('QuotaExceededError');
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async match(key) { return clone(store.get(keyOf(key))); },
        async put(key, value) {
          if (quotaOn === name) { quotaOn = null; throw new DOMException('full', 'QuotaExceededError'); }
          store.set(keyOf(key), clone(value));
        },
        async keys() { return [...store.keys()].map(url => new Request(url)); },
        async delete(key) { return store.delete(keyOf(key)); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };
  const self = {
    registration: { scope: 'https://tripcams.test/' }, location: { origin: 'https://tripcams.test' },
    navigator: { onLine: true },
    clients: { claim: async () => {}, get: async () => ({ postMessage: data => messages.push(data) }) },
    addEventListener(name, fn) { (events[name] ||= []).push(fn); },
  };
  const context = vm.createContext({
    self, caches, URL, Request, Response, Headers, AbortController, DOMException, console,
    fetch: (...args) => fetcher(...args),
    Date: class extends Date { static now() { return now; } },
    setTimeout: fn => { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../sw.js'), 'utf8') +
    '\nthis.sw = { handleRequest, network, canonicalKey, STATIC_ASSETS, API_CACHE, IMAGE_CACHE, META_CACHE, CACHE_NAME };', context);
  return {
    ...context.sw, caches, stores, self, messages, events, timers,
    quotaNext: name => { quotaOn = name; },
    advance: ms => { now += ms; }, failStorage: () => { storageFails = true; },
    async get(url, options) {
      const jobs = [];
      const response = await context.sw.handleRequest(new Request(url, options), p => jobs.push(p), 'client');
      await Promise.all(jobs);
      return response;
    },
  };
}
const opaque = { ok: false, type: 'opaque', status: 0, clone() { return this; } };

test('vector map data and satellite images stay distinct and available offline', async () => {
  let requests = 0;
  const f = fixture(async request => {
    requests++;
    return new Response(new URL(request.url).pathname);
  });
  const base = 'https://tiles.openfreemap.org/planet/20261122_124456_pt/8/41/89.pbf';
  const imagery = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/8/89/41';
  for (const url of [base, imagery]) await f.get(url);
  f.advance(2 * 24 * 60 * 60 * 1000);
  f.self.navigator.onLine = false;
  for (const url of [base, imagery]) {
    assert.equal(await (await f.get(url)).text(), new URL(url).pathname);
  }
  assert.equal(requests, 2);
  assert.equal(f.messages.length, 0, 'offline map tiles must not produce camera warnings');
});

test('opaque camera images survive an offline restart and a cache-buster change', async () => {
  let requests = 0;
  const f = fixture(async () => { requests++; return opaque; });
  assert.equal(await f.get('https://images.wsdot.wa.gov/a.jpg?_t=1'), opaque);
  f.advance(10 * 60 * 1000);
  f.self.navigator.onLine = false;
  assert.equal(await f.get('https://images.wsdot.wa.gov/a.jpg?_t=2'), opaque);
  assert.equal(requests, 1);
  assert.equal(f.messages[0].type, 'CACHED_IMAGE');
});

test('canonical image keys preserve signed query parameters', () => {
  const f = fixture();
  assert.equal(f.canonicalKey(new Request('https://cams.test/a.jpg?token=abc&_t=1&_fresh=1')), 'https://cams.test/a.jpg?token=abc');
});

test('HTTP failures use saved images and saved JSON instead of broken responses', async () => {
  let fail = false;
  const f = fixture(async () => new Response(fail ? 'bad gateway' : 'good', { status: fail ? 502 : 200 }));
  await f.get('https://cams.test/a.jpg');
  await f.get('https://worker.workers.dev/?url=cameras');
  f.advance(60 * 60 * 1000);
  fail = true;
  assert.equal(await (await f.get('https://cams.test/a.jpg')).text(), 'good');
  const json = await f.get('https://worker.workers.dev/?url=cameras');
  assert.equal(await json.text(), 'good');
  assert.equal(json.headers.get('x-tripcams-cached'), '1');
});

test('cache storage failures never discard successful live responses', async () => {
  const f = fixture();
  f.failStorage();
  assert.equal(await (await f.get('https://cams.test/a.jpg')).text(), 'live');
  assert.equal(await (await f.get('https://worker.workers.dev/?url=cameras')).text(), 'live');
});

test('versioned shell does not mix new scripts into an existing release', async () => {
  let requests = 0;
  const f = fixture(async () => { requests++; return new Response('new script'); });
  const cache = await f.caches.open(f.CACHE_NAME);
  await cache.put('https://tripcams.test/js/app.js', new Response('installed script'));
  assert.equal(await (await f.get('https://tripcams.test/js/app.js')).text(), 'installed script');
  assert.equal(requests, 0);
});

test('force refresh bypasses a fresh runtime response', async () => {
  let count = 0;
  const f = fixture(async () => new Response(String(++count)));
  const url = 'https://worker.workers.dev/?url=cameras';
  assert.equal(await (await f.get(url)).text(), '1');
  assert.equal(await (await f.get(url)).text(), '1');
  assert.equal(await (await f.get(url, { cache: 'reload' })).text(), '2');
});

test('API body deadlines remain armed after response headers arrive', async () => {
  let signal;
  const f = fixture(async (_url, options) => {
    signal = options.signal;
    return { blob: () => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))) };
  });
  const pending = f.network(new Request('https://api.test/cameras'), 10, true);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(f.timers.size, 1);
  [...f.timers.values()][0]();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.timers.size, 0);
});

test('runtime image cache and its metadata remain bounded under concurrent loads', async () => {
  const f = fixture();
  await Promise.all(Array.from({ length: 180 }, (_, i) => f.get(`https://cams.test/${i}.jpg`)));
  assert.equal((await (await f.caches.open(f.IMAGE_CACHE)).keys()).length, 150);
  assert.equal((await (await f.caches.open(f.META_CACHE)).keys()).length, 150);
});

test('activation preserves unrelated applications caches on the same origin', async () => {
  const f = fixture();
  await f.caches.open('another-app');
  await f.caches.open('tripcams-v1');
  const jobs = [];
  f.events.activate[0]({ waitUntil: p => jobs.push(p) });
  await Promise.all(jobs);
  assert.ok((await f.caches.keys()).includes('another-app'));
  assert.ok(!(await f.caches.keys()).includes('tripcams-v1'));
});

test('offline app shell includes every local dependency and bundled regional fallback', () => {
  const f = fixture();
  for (const asset of f.STATIC_ASSETS) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', asset)), asset);
  }
  assert.ok(f.STATIC_ASSETS.includes('vendor/leaflet/leaflet.js'));
  assert.ok(f.STATIC_ASSETS.includes('data/cameras-wa.json'));
});

test('a full image cache evicts old entries and retries saving the newly visited camera', async () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) await f.get(`https://cams.test/${i}.jpg`);
  f.quotaNext(f.IMAGE_CACHE);
  await f.get('https://cams.test/next.jpg');
  const cache = await f.caches.open(f.IMAGE_CACHE);
  assert.ok(await cache.match('https://cams.test/next.jpg'));
  assert.equal((await cache.keys()).length, 6);
});

test('weather timestamps use their own cache instead of displacing camera data',async()=>{
  let calls=0;const f=fixture(async()=>{calls++;return new Response('weather');});
  const target='https://geo.weather.gc.ca/geomet?service=WMS&request=GetMap&TIME=2026-12-04T16:00:00Z';
  for(const url of [target,'https://trip-cams-cors.road-trip-cameras-app.workers.dev/?url='+encodeURIComponent(target)]){
    await f.get(url);await f.get(url);
  }
  assert.equal(calls,4);assert.equal(f.stores.size,0);
  await f.caches.open('tripcams-weather-v2');const jobs=[];f.events.activate[0]({waitUntil:p=>jobs.push(p)});await Promise.all(jobs);
  assert.ok((await f.caches.keys()).includes('tripcams-weather-v2'));
});

test('a cancelled image refresh does not report a camera outage', async () => {
  const f = fixture();
  const url = 'https://cams.test/a.jpg';
  await f.get(url);
  f.advance(10 * 60 * 1000);
  await assert.rejects(f.get(url, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(f.messages.length, 0);
});
