// Run with: node --test tests/regression.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

function element(parent = null) {
  const classes = new Set();
  const listeners = {};
  return {
    parent, style: {}, scrollTop: 0, dataset: {},
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: name => classes.has(name),
    },
    contains(node) { return node === this || (node?.parent && this.contains(node.parent)); },
    querySelectorAll: () => [],
    addEventListener(name, fn) { (listeners[name] ||= []).push(fn); },
    dispatch(name, event = {}) { (listeners[name] || []).forEach(fn => fn(event)); },
    setAttribute() {}, removeAttribute() {},
  };
}

function appFixture() {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const document = Object.assign(element(), {
    readyState: 'loading', visibilityState: 'visible', body: element(),
    createElement: () => element(), querySelector: get,
  });
  const moves = [], locations = [];
  const context = vm.createContext({
    document, console,
    window: { matchMedia: () => ({ matches: false }) },
    navigator: { geolocation: { getCurrentPosition: success => success({ coords: { latitude: 48, longitude: -122 } }) } },
    TripMap: {
      invalidateSize() {}, showUserLocation: (...args) => locations.push(args),
      panTo: (...args) => moves.push(args),
    },
    API: {}, Cameras: {},
    // Keep animation/debounce timers pending; these tests exercise event routing.
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame() {},
  });
  // Expose closure functions only inside the isolated test VM; production has
  // no test hooks and still boots through its real DOMContentLoaded listener.
  const hooks = `return {
    setup() { cacheDom(); initListScrollExpand(); },
    resume: refreshLocationOnResume, center: centerMap,
    load: loadCameras,
    configure(api, cameras, onRender) {
      Object.assign(API, api);
      fromStop = { region: 'WA', source: 'geocode' };
      toStop = { region: 'AB', source: 'geocode' };
      currentWaypoints = [{ lat: 48, lon: -122 }, { lat: 52, lon: -114 }];
      allCameras = cameras;
      applyFilters = () => onRender(allCameras.map(c => c.id));
    }
  };`;
  vm.runInContext(source('js/app.js').replace('return { init };', hooks) + '\nthis.app = App;', context);
  context.app.setup();
  return { app: context.app, document, get, moves, locations };
}

const touch = (target, y, count = 1) => ({ target, touches: Array.from({ length: count }, () => ({ clientY: y })) });

test('map pans and pinches do not reopen the collapsed sheet', () => {
  const f = appFixture();
  const map = f.get('#mapContainer');
  for (const count of [1, 2]) {
    f.document.dispatch('touchstart', touch(map, 300, count));
    f.document.dispatch('touchmove', touch(map, 200, count));
    f.document.dispatch('touchend');
    assert.equal(f.get('#sheet').classList.contains('revealed'), false);
    assert.equal(f.get('#pullToRefresh').classList.contains('pulling'), false);
  }
  let prevented = false;
  f.document.dispatch('wheel', { target: map, deltaY: -100, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'map wheel zoom must reach Leaflet');
});

test('list swipe still opens the sheet; adding a finger cancels sheet gestures', () => {
  const f = appFixture();
  const list = f.get('#cameraList');
  f.document.dispatch('touchstart', touch(list, 300));
  f.document.dispatch('touchstart', touch(list, 290, 2));
  f.document.dispatch('touchmove', touch(list, 200, 2));
  f.document.dispatch('touchmove', touch(list, 180));
  assert.equal(f.get('#sheet').classList.contains('revealed'), false);
  f.document.dispatch('touchend');
  f.document.dispatch('touchstart', touch(list, 300));
  f.document.dispatch('touchmove', touch(list, 200));
  assert.equal(f.get('#sheet').classList.contains('revealed'), true);
});

test('cancelled touch and trackpad pinch over the list do not reveal the sheet', () => {
  const f = appFixture();
  const list = f.get('#cameraList');
  f.document.dispatch('touchstart', touch(list, 300));
  f.document.dispatch('touchcancel');
  f.document.dispatch('touchmove', touch(list, 200));
  f.document.dispatch('wheel', { target: list, deltaY: -100, ctrlKey: true });
  assert.equal(f.get('#sheet').classList.contains('revealed'), false);
});

test('returning to the app updates the dot, preserves viewport, and throttles GPS', () => {
  const f = appFixture();
  f.document.visibilityState = 'hidden';
  f.app.resume();
  assert.equal(f.locations.length, 0);
  f.document.visibilityState = 'visible';
  f.app.resume();
  assert.equal(f.locations.length, 1);
  assert.equal(f.moves.length, 0);
  f.app.resume();
  assert.equal(f.locations.length, 1, 'repeat resume should not request GPS again');
  f.app.center();
  assert.equal(f.moves.length, 1, 'explicit location button still recenters');
});

test('custom-route cache stays visible while partial region results arrive', async () => {
  const f = appFixture();
  const rendered = [];
  const done = deferred();
  const cached = [{ id: 'wa-old', region: 'WA' }, { id: 'ab-old', region: 'AB' }];
  let onRegion;
  f.app.configure({
    getCachedImmediate: () => cached,
    getRegionsForRoute: async () => new Set(['WA', 'AB']),
    fetchProgressive: callback => { onRegion = callback; return done.promise; },
  }, [], ids => rendered.push([...ids]));
  const loading = f.app.load();
  assert.deepEqual(rendered[0], ['wa-old', 'ab-old']);
  for (let i = 0; i < 20 && !onRegion; i++) await Promise.resolve();
  onRegion('WA', { data: [{ id: 'wa-new', region: 'WA' }] });
  onRegion('AB', { data: [], error: 'timeout' });
  done.resolve();
  await loading;
  assert.deepEqual(rendered.at(-1).sort(), ['ab-old', 'wa-new']);
});

function apiFixture(fetch, slow = false) {
  const context = vm.createContext({
    console, fetch, AbortController, setTimeout, clearTimeout,
    navigator: { onLine: true, connection: { saveData: slow } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Cameras: {},
  });
  vm.runInContext(source('js/cameras.js') + '\nthis.Cameras = Cameras;', context);
  vm.runInContext(source('js/api.js') + '\nthis.api = API;', context);
  return context.api;
}

const response = data => ({ ok: true, text: async () => JSON.stringify(data) });
const abCamera = [{ Id: 1, Latitude: 51, Longitude: -114, Views: [{ Id: 1, Url: 'https://example.com/camera.jpg' }] }];
const bcCamera = [{ id: 1, location: { coordinates: [-123, 49] }, is_on: true, links: { imageDisplay: '/images/1.jpg' } }];

test('camera requests go to the working proxy without waiting for direct CORS timeouts', async () => {
  const requests = [];
  const api = apiFixture(async url => {
    requests.push(url);
    assert.match(url, /^https:\/\/trip-cams-cors\./);
    return response(bcCamera);
  });
  let count = 0;
  await api.fetchProgressive((region, result) => { count += result.data.length; }, new Set(['BC']));
  assert.equal(count, 1);
  assert.equal(requests.length, 1);
});

test('a failed proxied source falls back direct without disabling other regions', async () => {
  const requests = [];
  const api = apiFixture(async url => {
    requests.push(url);
    if (url.includes('workers.dev') && url.includes('drivebc')) throw new TypeError('network error');
    return response(url.includes('drivebc') ? bcCamera : [{ CameraID: 1, CameraLocation: { Latitude: 48, Longitude: -122 }, IsActive: true, ImageURL: 'https://example.com/wa.jpg' }]);
  });
  await api.fetchProgressive(() => {}, new Set(['BC']));
  assert.equal(requests[1], 'https://www.drivebc.ca/api/webcams/');
  await api.fetchProgressive(() => {}, new Set(['WA']));
  assert.match(requests[2], /^https:\/\/trip-cams-cors\./);
});

test('slow regions do not hold back the next region when a network slot opens', async () => {
  const slowAB = deferred();
  const requests = [];
  const api = apiFixture(async url => {
    requests.push(url);
    if (url.includes('host=511.alberta.ca')) return slowAB.promise;
    if (url.includes('drivebc')) return response(bcCamera);
    return response(abCamera);
  }, true);
  const pending = api.fetchProgressive(() => {}, new Set(['AB', 'BC', 'SK', 'MB']));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.ok(requests.some(url => url.includes('host=www.manitoba511.ca')), 'fourth region starts before first region resolves');
  slowAB.resolve(response(abCamera));
  await pending;
});

test('map drawing and corridor filtering share a single in-flight OSRM request', async () => {
  const gate = deferred();
  let requests = 0;
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem() {} }, AbortController, setTimeout, clearTimeout,
    fetch: async () => { requests++; return gate.promise; },
  });
  vm.runInContext(source('js/map.js') + '\nthis.tripMap = TripMap;', context);
  const points = [{ lat: 48, lon: -122 }, { lat: 52, lon: -114 }];
  const a = context.tripMap.fetchRoadGeometry(points);
  const b = context.tripMap.fetchRoadGeometry(points);
  assert.equal(requests, 1);
  gate.resolve({ ok: true, json: async () => ({ code: 'Ok', routes: [{ geometry: { coordinates: [[-122, 48], [-114, 52]] } }] }) });
  const results = await Promise.all([a, b]);
  assert.deepEqual(results[0], results[1]);
});
