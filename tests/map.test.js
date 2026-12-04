const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function fixture(fetcher, saved = new Map(), storageFails = false) {
  const lines = [], views = [], session = new Map();
  const map = { removeLayer() {}, setView: (point, zoom) => views.push({ point, zoom }), getCenter: () => ({ lat: 49, lng: -120 }), getZoom: () => 12 };
  const ctx = vm.createContext({
    console, fetch: fetcher, navigator: { onLine: true }, AbortController, setTimeout, clearTimeout,
    localStorage: { getItem: key => saved.get(key), setItem(key, value) { if (storageFails) throw new Error('QuotaExceededError'); saved.set(key, value); }, removeItem: key => saved.delete(key) },
    sessionStorage: { getItem: key => session.get(key), setItem: (key, value) => session.set(key, value) },
    L: { polyline: points => ({ addTo() { lines.push(points); return this; } }) },
  });
  const src = fs.readFileSync(path.join(__dirname, '../js/map.js'), 'utf8').replace('    init,', '    setTestMap(value) { map = value; },\n    init,');
  vm.runInContext(src + '\nthis.tripMap = TripMap;', ctx);
  ctx.tripMap.setTestMap(map);
  return { api: ctx.tripMap, lines, views, session, ctx };
}
const result = points => ({ ok: true, json: async () => ({ code: 'Ok', routes: [{ geometry: { coordinates: points } }] }) });
const route = [{ lat: 48, lon: -122 }, { lat: 52, lon: -114 }];

test('a late response from an earlier route cannot replace the current route line', async () => {
  const resolvers = [];
  const f = fixture(() => new Promise(resolve => resolvers.push(resolve)));
  const a = f.api.drawRoute(route);
  const b = f.api.drawRoute([{ lat: 49, lon: -120 }, { lat: 50, lon: -119 }]);
  resolvers[1](result([[-120, 49], [-119, 50]])); await b;
  resolvers[0](result([[-122, 48], [-114, 52]])); await a;
  assert.deepEqual(JSON.parse(JSON.stringify(f.lines.at(-1))), [[49, -120], [50, -119]]);
});

test('memory route cache avoids duplicate downloads when persistent storage is full', async () => {
  let requests = 0;
  const f = fixture(async () => { requests++; return result([[-122, 48], [-114, 52]]); }, new Map(), true);
  await f.api.fetchRoadGeometry(route);
  await f.api.fetchRoadGeometry(route);
  assert.equal(requests, 1);
});

test('expired saved road geometry is usable offline without another request', async () => {
  const saved = new Map([['tripcams_route_geo_48.000,-122.000|52.000,-114.000', JSON.stringify({ ts: 1, data: [[48, -122], [52, -114]] })]]);
  const f = fixture(() => assert.fail('offline routing must use saved geometry'), saved);
  f.ctx.navigator.onLine = false;
  assert.equal((await f.api.fetchRoadGeometry(route)).length, 2);
});

test('map snapshots restore only the same route and validate the saved viewport', () => {
  const f = fixture();
  f.api.setViewKey('seattle-red-deer'); f.api.saveView();
  assert.equal(f.api.setViewKey('another-trip', true), false);
  assert.equal(f.api.setViewKey('seattle-red-deer', true), true);
  assert.equal(f.views[0].zoom, 12);
  f.session.set('tripcams_map_view', JSON.stringify({ key: 'broken', lat: null, lon: -122, zoom: 200 }));
  assert.equal(f.api.setViewKey('broken', true), false);
});

function basemapFixture(dark = false) {
  const f = fixture(), tiles = [], active = new Set(), panes = new Map();
  let appearanceChanged, fits = 0;
  const theme = { matches: dark, addEventListener: (name, fn) => { appearanceChanged = fn; } };
  const map = {
    createPane(name) { const pane = { style: {} }; panes.set(name, pane); return pane; },
    hasLayer: layer => active.has(layer), addLayer: layer => active.add(layer), removeLayer: layer => active.delete(layer),
    on() {}, fitBounds() { fits++; },
  };
  f.ctx.window = { matchMedia: () => theme, addEventListener() {} };
  Object.assign(f.ctx.L, {
    map: () => map,
    tileLayer(url, options) {
      const layer = { url, options, setUrl(value) { this.url = value; }, addTo(target) { target.addLayer(this); return this; } };
      tiles.push(layer); return layer;
    },
    markerClusterGroup: () => ({}),
    control: {
      zoom: () => ({ addTo() {} }),
      attribution: () => ({ addTo(target) { target.attributionControl = { removeAttribution() {}, addAttribution() {} }; } }),
    },
  });
  f.api.init();
  return { ...f, tiles, active, panes, fits: () => fits,
    appearance(value) { theme.matches = value; appearanceChanged({ matches: value }); } };
}

test('standard map pairs a quiet gray canvas with visible place labels', () => {
  const f = basemapFixture();
  assert.match(f.tiles[0].url, /World_Light_Gray_Base/);
  assert.match(f.tiles[1].url, /World_Light_Gray_Reference/);
  assert.equal(f.tiles[0].options.maxNativeZoom, 16);
  assert.equal(f.tiles[1].options.maxNativeZoom, 16);
  assert.equal(f.active.has(f.tiles[1]), true);
  assert.equal(f.tiles[0].options.updateWhenZooming, false);
});

test('dark and satellite maps keep the right readable labels through appearance changes', () => {
  const f = basemapFixture(true), [base, labels] = f.tiles;
  assert.match(labels.url, /World_Dark_Gray_Reference/);
  assert.equal(f.active.has(labels), true);
  assert.equal(labels.options.maxNativeZoom, 16);
  f.api.toggleSatellite();
  assert.match(base.url, /World_Imagery/);
  assert.match(labels.url, /World_Hybrid_Overlay/);
  assert.equal(labels.options.maxNativeZoom, 18);
  assert.match(base.options.attribution, /Maxar/);
  f.appearance(false);
  assert.match(base.url, /World_Imagery/, 'appearance changes must not replace the satellite view');
  f.api.toggleSatellite();
  assert.match(base.url, /World_Light_Gray_Base/);
  assert.match(labels.url, /World_Light_Gray_Reference/);
  assert.equal(f.active.has(labels), true);
  assert.match(base.options.attribution, /OSM/);
  f.appearance(true);
  assert.match(base.url, /World_Dark_Gray_Base/);
  assert.match(labels.url, /World_Dark_Gray_Reference/);
  assert.equal(f.active.has(labels), true);
  assert.equal(f.tiles.length, 2, 'reuse one label layer instead of accumulating layers');
  assert.equal(f.fits(), 1, 'style changes must preserve the map viewport');
});

test('place labels stay above precipitation and below camera markers in every style', () => {
  const f = basemapFixture();
  const pane = f.panes.get('mapLabels');
  assert.ok(Number(pane.style.zIndex) > 450 && Number(pane.style.zIndex) < 600);
  assert.equal(pane.style.pointerEvents, 'none');
  assert.equal(f.tiles[1].options.interactive, false);
});
