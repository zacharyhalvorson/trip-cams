const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const URL_TEMPLATE = 'https://tiles.openfreemap.org/planet/test_20261204/{z}/{x}/{y}.pbf';
const FONT = "-apple-system, 'Inter', system-ui, sans-serif";

function fixture({ saved, checked, online = true, metadata = { tiles: [URL_TEMPLATE], maxzoom: 14 }, failStorage = false, stalledTile = false } = {}) {
  const layers = [], requests = [], timers = new Map(), storage = new Map();
  if (saved) storage.set('tripcams_vector_source_v1', saved);
  if (checked) storage.set('tripcams_vector_source_checked_v1', String(checked));
  let nextTimer = 0, fetches = 0;
  const ctx = vm.createContext({
    console, URL, AbortController, Map, performance,
    navigator: { onLine: online }, window: { devicePixelRatio: 3 },
    document: { documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: () => FONT }),
    localStorage: { getItem: key => { if (failStorage) throw new Error('denied'); return storage.get(key); }, setItem: (key, value) => storage.set(key, value) },
    setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id),
    fetch: async () => { fetches++; return { ok: true, json: async () => metadata }; },
  });
  // Use the pinned renderer's actual rule classes, tile cache and coordinate
  // transforms; stub only map DOM attachment and the network tile source.
  vm.runInContext(read('vendor/protomaps/protomaps-leaflet.js'), ctx);
  function layer(options) {
    const value = { options, ...options, views: new Map(), layouts: 0, renders: 0,
      addTo(map) { map.active.add(this); return this; },
      clearLayout() { this.layouts++; }, rerenderTiles() { this.renders++; } };
    layers.push(value); return value;
  }
  ctx.protomapsL = { ...ctx.protomapsL, leafletLayer: layer,
    ZxySource: class {
      constructor(url) { this.url = url; this.zoomaborts = []; }
      get(coords, size) {
        const request = { controller: new AbortController(), z: coords.z };
        this.zoomaborts.push(request);
        requests.push({ coords, size, url: this.url, request, upstream: this });
        if (!stalledTile) return Promise.resolve(new Map());
        return new Promise((resolve, reject) => request.controller.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      }
    },
  };
  ctx.L = { tileLayer: (url, options) => layer({ ...options, url }) };
  const map = { active: new Set(), hasLayer(value) { return this.active.has(value); }, removeLayer(value) { this.active.delete(value); } };
  vm.runInContext(read('js/basemap.js').replace('return { create, rules };', 'return { create, rules, sourceURL };'), ctx);
  const basemap = ctx.TripBasemap.create(map);
  return { ctx, layers, requests, timers, storage, map, basemap, fetches: () => fetches };
}

test('every label category uses the exact app font without font or sprite downloads', () => {
  const f = fixture();
  for (const dark of [false, true]) for (const satellite of [false, true]) {
    const rules = f.ctx.TripBasemap.rules({ dark, satellite, font: FONT });
    for (const rule of rules.labelRules) {
      const symbolizer = rule.symbolizer.centered?.symbolizer || rule.symbolizer;
      assert.ok(symbolizer.font.get(12).endsWith(FONT));
    }
    assert.equal(rules.labelRules.some(r => r.dataLayer === 'transportation_name'), true);
  }
});

test('base and above-weather labels share decoded tiles and concurrent requests', async () => {
  const f = fixture();
  const [base, labels] = f.layers;
  assert.equal(base.views, labels.views);
  assert.equal(labels.options.pane, 'mapLabels');
  assert.equal(labels.options.interactive, false);
  assert.equal(base.options.devicePixelRatio, 2, 'bound canvas memory on high-density phones');
  const coords = { z: 10, x: 165, y: 357 };
  await Promise.all([base.views.get('').getDisplayTile(coords), labels.views.get('').getDisplayTile(coords)]);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, URL_TEMPLATE);
  assert.equal(f.requests[0].upstream.zoomaborts.length, 0, 'completed controllers must be released');
  await labels.views.get('').getDisplayTile(coords);
  assert.equal(f.requests.length, 1, 'repaint/revisit uses decoded data');
});

test('appearance and satellite changes retain app-font labels and reuse the same three layers', () => {
  const f = fixture(), [base, labels, imagery] = f.layers;
  f.basemap.setAppearance(false, false);
  assert.equal(f.map.active.has(base), true);
  assert.equal(f.map.active.has(labels), true);
  const paints = base.renders;
  f.basemap.setAppearance(false, false);
  assert.equal(base.renders, paints, 'unchanged appearance must not rerender');
  f.basemap.setAppearance(true, true);
  assert.equal(f.map.active.has(base), false);
  assert.equal(f.map.active.has(imagery), true);
  assert.equal(f.map.active.has(labels), true);
  assert.match(imagery.options.url, /World_Imagery/);
  assert.equal(labels.labelRules[2].symbolizer.centered.symbolizer.font.family, FONT);
  f.basemap.setAppearance(true, false);
  assert.equal(f.map.active.has(base), true);
  assert.equal(f.map.active.has(imagery), false);
  assert.equal(f.layers.length, 3);
});

test('cached metadata displays immediately offline, including when storage is unavailable', async () => {
  const f = fixture({ saved: URL_TEMPLATE, online: false });
  await f.layers[0].views.get('').getDisplayTile({ z: 8, x: 40, y: 88 });
  assert.equal(f.fetches(), 0);
  assert.equal(f.requests[0].url, URL_TEMPLATE);
  const noStorage = fixture({ online: false, failStorage: true });
  await noStorage.layers[0].views.get('').getDisplayTile({ z: 8, x: 40, y: 88 });
  assert.match(noStorage.requests[0].url, /^https:\/\/tiles.openfreemap.org\/planet\//);
});

test('recent source metadata avoids a network wait while expired sources use and save the same new dataset', async () => {
  const old = URL_TEMPLATE.replace('test_20261204', 'old_20261122');
  const recent = fixture({ saved: old, checked: Date.now() });
  await recent.layers[0].views.get('').getDisplayTile({ z: 8, x: 40, y: 88 });
  assert.equal(recent.fetches(), 0);
  assert.equal(recent.requests[0].url, old);
  const expired = fixture({ saved: old, checked: 1 });
  await expired.layers[0].views.get('').getDisplayTile({ z: 8, x: 40, y: 88 });
  assert.equal(expired.requests[0].url, URL_TEMPLATE);
  assert.equal(expired.storage.get('tripcams_vector_source_v1'), URL_TEMPLATE);
});

test('untrusted or incompatible tile metadata cannot redirect map requests', async () => {
  for (const metadata of [{ tiles: ['https://unexpected.test/{z}/{x}/{y}.pbf'], maxzoom: 14 }, { tiles: [URL_TEMPLATE], maxzoom: 10 }]) {
    const f = fixture({ metadata });
    await f.layers[0].views.get('').getDisplayTile({ z: 8, x: 40, y: 88 });
    assert.notEqual(f.requests[0].url, metadata.tiles[0]);
    assert.match(f.requests[0].url, /20261122_124456_pt/);
  }
});

test('stalled tile requests abort, release their controllers and can be retried', async () => {
  const f = fixture({ stalledTile: true, online: false });
  const pending = f.layers[0].views.get('').getDisplayTile({ z: 8, x: 40, y: 88 });
  while (!f.requests.length) await Promise.resolve();
  const deadline = [...f.timers.values()].find(timer => timer.ms === 6000);
  assert.ok(deadline);
  deadline.fn();
  await assert.rejects(pending, /aborted/);
  assert.equal(f.requests[0].upstream.zoomaborts.length, 0);
  assert.equal(f.layers[0].views.get('').tileCache.inflight.size, 0);
});
