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
      toggle(name, force) { if (force ?? !classes.has(name)) classes.add(name); else classes.delete(name); },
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
    createElement: () => element(), querySelector: get, getElementById: id => get('#' + id),
  });
  const moves = [], locations = [], fits = [], timers = [], frames = [], follows = [];
  const context = vm.createContext({
    document, console, AbortController,
    window: { matchMedia: () => ({ matches: false }) },
    navigator: { geolocation: { getCurrentPosition: success => success({ coords: { latitude: 48, longitude: -122 } }) } },
    TripMap: {
      invalidateSize() {}, fitToRoute: (...args) => fits.push(args), showUserLocation: (...args) => locations.push(args),
      panTo: (...args) => moves.push(args),
      cancelPendingMoves() {}, highlightMarkerVisual() {},
      beginScrollTracking: (...args) => follows.push(['begin', ...args]),
      followScrollPosition: (...args) => follows.push(['follow', ...args]),
    },
    API: {}, Cameras: {},
    // Keep animation/debounce timers pending; these tests exercise event routing.
    setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {},
    requestAnimationFrame: fn => { frames.push(fn); return frames.length; },
    cancelAnimationFrame: id => { frames[id - 1] = null; },
  });
  // Expose closure functions only inside the isolated test VM; production has
  // no test hooks and still boots through its real DOMContentLoaded listener.
  const hooks = `return {
    setup() { cacheDom(); initListScrollExpand(); },
    resume: refreshLocationOnResume, center: centerMap, decode: decodeStopFromHash,
    reveal: revealSheet, collapse: collapseSheet, highlight: highlightCard, gesture() { _mapGestureVersion++; },
    load: loadCameras, carousel: initCarousel,
    status: updateOnlineStatus, showUpdate: _showUpdateBanner,
    statusAction: _onStatusAction, dismissStatus: _dismissConnectionNotice,
    setConnection(online, sources = [], savedImageAt = 0) {
      navigator.onLine = online;
      _cameraSources.clear();
      sources.forEach((result, i) => _cameraSources.set(i, result));
      _savedImageAt = savedImageAt;
      updateOnlineStatus();
    },
    configureRefresh(fn) { refreshCameraData = fn; },
    refreshCameras: refreshCameraData,
    configureCameraRefresh(load, image) { loadCameras = load; loadCameraImage = image; },
    tracking(cameras, path = []) { filteredCameras = cameras; currentWaypoints = path; setupScrollTracking(cameras); },
    navigateIncident: _navigateToIncident,
    configure(api, cameras, onRender) {
      Object.assign(API, api);
      fromStop = { region: 'WA', source: 'geocode' };
      toStop = { region: 'AB', source: 'geocode' };
      currentWaypoints = [{ lat: 48, lon: -122 }, { lat: 52, lon: -114 }];
      _routeLoad = { controller: new AbortController(), loading: new Set(), loaded: new Set() };
      allCameras = cameras;
      applyFilters = () => onRender(allCameras.map(c => c.id));
    }
  };`;
  vm.runInContext(source('js/status-bar.js'), context);
  vm.runInContext(source('js/scroll-follow.js'), context);
  vm.runInContext(source('js/app.js').replace('return { init };', hooks) + '\nthis.app = App;', context);
  context.app.setup();
  return { app: context.app, document, window: context.window, get, moves, locations, fits, timers, follows,
    flushFrames() { const pending = frames.splice(0); pending.forEach(fn => fn?.()); } };
}

const touch = (target, y, count = 1) => ({ target, touches: Array.from({ length: count }, () => ({ clientY: y })) });

test('connection notices use the shared top bar and disappear after recovery', () => {
  const f = appFixture(), bar = f.get('#updateBanner'), text = f.get('#statusMessage');
  f.app.setConnection(false);
  assert.equal(bar.classList.contains('visible'), true);
  assert.equal(text.textContent, 'Offline · Using saved data');
  assert.equal(f.get('#updateBtn').hidden, true);
  assert.equal(f.get('#statusDismissBtn').hidden, false);
  f.app.setConnection(true, [{ stale: true, data: [{ id: 'saved' }] }]);
  assert.equal(text.textContent, 'Using saved camera data');
  assert.equal(f.get('#updateBtn').textContent, 'Retry');
  assert.equal(f.get('#updateBtn').hidden, false);
  f.app.setConnection(true, [{ error: 'upstream failed' }]);
  assert.equal(text.textContent, 'Some feeds unavailable');
  f.app.setConnection(true, [{ stale: true, data: [], error: 'upstream failed' }]);
  assert.equal(text.textContent, 'Some feeds unavailable', 'empty fallback must not claim saved cameras exist');
  f.app.setConnection(true, [{ data: [] }]);
  assert.equal(bar.classList.contains('visible'), false);
});

test('dismissed connection notice stays dismissed until the condition changes', () => {
  const f = appFixture(), bar = f.get('#updateBanner');
  f.app.setConnection(true, [], 123);
  f.app.dismissStatus();
  f.app.setConnection(true, [], 456);
  assert.equal(bar.classList.contains('visible'), false);
  f.app.setConnection(false);
  assert.equal(bar.classList.contains('visible'), true);
  f.app.dismissStatus();
  f.app.setConnection(true);
  f.app.setConnection(false);
  assert.equal(bar.classList.contains('visible'), true);
});

test('app updates override dismissed connection notices and still activate the worker', async () => {
  const f = appFixture(), sent = [];
  f.app.setConnection(false);
  f.app.dismissStatus();
  f.app.showUpdate({ postMessage: message => sent.push(message.type) });
  assert.equal(f.get('#updateBanner').classList.contains('visible'), true);
  assert.equal(f.get('#statusMessage').textContent, 'A new version is available');
  assert.equal(f.get('#updateBtn').textContent, 'Refresh');
  assert.equal(f.get('#updateBtn').hidden, false);
  assert.equal(f.get('#statusDismissBtn').hidden, true);
  f.app.dismissStatus();
  await f.app.statusAction();
  assert.deepEqual(sent, ['SKIP_WAITING']);
  f.app.status();
  assert.equal(f.get('#updateBanner').classList.contains('visible'), false,
    'connection events must not reopen the bar while an update activates');
});

test('retry does not reload the app, cannot overlap, and yields to an arriving update', async () => {
  const f = appFixture(), pending = deferred(), sent = [];
  let retries = 0;
  f.app.configureRefresh(() => { retries++; return pending.promise; });
  f.app.setConnection(true, [{ stale: true, data: [{ id: 'saved' }] }]);
  const retry = f.app.statusAction();
  assert.equal(f.get('#updateBtn').disabled, true);
  assert.equal(f.get('#updateBtn').textContent, 'Retrying…');
  await f.app.statusAction();
  assert.equal(retries, 1);
  f.app.showUpdate({ postMessage: message => sent.push(message.type) });
  assert.equal(f.get('#updateBtn').disabled, false);
  assert.equal(f.get('#updateBtn').textContent, 'Refresh');
  pending.resolve();
  await retry;
  assert.equal(f.get('#updateBtn').textContent, 'Refresh');
  await f.app.statusAction();
  assert.deepEqual(sent, ['SKIP_WAITING']);
});

test('offline and dismissed notices never trigger a hidden retry', async () => {
  const f = appFixture();
  let retries = 0;
  f.app.configureRefresh(async () => { retries++; });
  f.app.setConnection(false);
  await f.app.statusAction();
  f.app.setConnection(true, [], 123);
  f.app.dismissStatus();
  await f.app.statusAction();
  f.app.setConnection(true);
  await f.app.statusAction();
  assert.equal(retries, 0);
});

test('camera retry refreshes metadata and only the visible camera directions', async () => {
  const f = appFixture(), list = f.get('#cameraList'), calls = [];
  f.window.innerHeight = 700;
  list.getBoundingClientRect = () => ({ top: 300, bottom: 900 });
  const cards = [element(), element(), element()];
  const activeImage = {}, hiddenImage = {}, overscanImage = {};
  cards[0].dataset.page = '1';
  cards[0].getBoundingClientRect = () => ({ top: 320, bottom: 600 });
  cards[0].querySelectorAll = () => [
    { querySelector: () => hiddenImage }, { querySelector: () => activeImage },
  ];
  cards[1].getBoundingClientRect = () => ({ top: 710, bottom: 880 });
  cards[1].querySelector = () => overscanImage;
  cards[2].getBoundingClientRect = () => ({ top: 100, bottom: 290 });
  list.querySelectorAll = () => cards;
  f.app.configureCameraRefresh(async force => calls.push(['metadata', force]),
    (image, force) => calls.push([image, force]));
  await f.app.refreshCameras();
  assert.deepEqual(calls, [['metadata', true], [activeImage, true]]);
});

test('carousel keeps the displayed slide until decode and ignores superseded or closed selections', async () => {
  const f = appFixture(), host = element(), track = element();
  const prev = element(), next = element(), pages = [];
  const images = [0, 1, 2].map(() => {
    const ready = deferred();
    return { ...element(), complete: true, naturalWidth: 640, decode: () => ready.promise, ready };
  });
  host.querySelector = selector => ({
    '.cluster-track': track, '.cluster-arrow-prev': prev, '.cluster-arrow-next': next,
  })[selector];
  track.children = images.map(img => ({ querySelector: () => img }));
  let active = true;
  const select = f.app.carousel(host, images, 0, page => pages.push(page), () => active);
  const slow = select(1);
  assert.equal(track.style.transform, undefined);
  const latest = select(2);
  images[2].ready.resolve();
  await latest;
  assert.equal(track.style.transform, 'translateX(-200%)');
  images[1].ready.resolve();
  await slow;
  assert.deepEqual(pages, [2]);
  const pending = select(0);
  active = false;
  images[0].ready.resolve();
  await pending;
  assert.deepEqual(pages, [2]);
});

test('camera focus scrolls only its list and keeps the page behind Safari stationary', () => {
  const f = appFixture(), list = f.get('#cameraList'), card = element();
  list.scrollTop = 200;
  list.getBoundingClientRect = () => ({ top: 230, bottom: 874 });
  list.scrollTo = options => { list.scrollTop = options.top; };
  card.scrollIntoView = () => assert.fail('scrollIntoView would also scroll the document');
  card.getBoundingClientRect = () => ({ top: 800, bottom: 1100, height: 300 });
  // The visual area ends at 714; content continues behind the toolbar.
  // Expose this browser metric on the fixture window for the real helper.
  f.window.innerHeight = 714;
  f.app.highlight(card);
  assert.equal(list.scrollTop, 586);
  card.getBoundingClientRect = () => ({ top: 250, bottom: 550, height: 300 });
  f.app.highlight(card);
  assert.equal(list.scrollTop, 586, 'a fully visible camera must not move');
});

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

test('sheet reveal owns the entire gesture so iOS cannot scroll the document behind the header', () => {
  const f = appFixture(), list = f.get('#cameraList');
  f.document.dispatch('touchstart', touch(list, 500));
  for (const y of [495, 450, 350]) {
    let prevented = false;
    f.document.dispatch('touchmove', { ...touch(list, y), preventDefault() { prevented = true; } });
    assert.equal(prevented, true, 'consume both before and after the reveal threshold');
  }
  f.document.dispatch('touchend');
  list.scrollTop = 100;
  f.document.dispatch('touchstart', touch(list, 500));
  let prevented = false;
  f.document.dispatch('touchmove', { ...touch(list, 400), preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'expanded camera list must retain native momentum scrolling');
});

test('scroll follows intermediate positions each frame without a delayed fit or zoom', () => {
  const f = appFixture(), list = f.get('#cameraList');
  f.window.innerHeight = 700;
  list.getBoundingClientRect = () => ({ top: 200, bottom: 900, width: 390 });
  const cameras = [{ id: 'a', lat: 48, lon: -122 }, { id: 'b', lat: 50, lon: -120 }];
  const cards = cameras.map((camera, i) => {
    const card = element(); card.dataset.id = camera.id;
    card.getBoundingClientRect = () => ({ top: 200 + i * 220 - list.scrollTop, height: 200 });
    return card;
  });
  list.querySelectorAll = () => cards;
  list.querySelector = () => null;
  f.app.tracking(cameras);
  f.app.reveal();
  assert.deepEqual(f.follows[0], ['begin', 48, -122]);
  for (const offset of [55, 110, 165]) {
    list.scrollTop = offset; list.dispatch('scroll'); f.flushFrames();
  }
  assert.deepEqual(f.follows.slice(1), [
    ['follow', 48.5, -121.5], ['follow', 49, -121], ['follow', 49.5, -120.5],
  ]);
  assert.equal(f.fits.length, 0);
  assert.equal(f.moves.length, 0);
  assert.equal(f.timers.length, 0, 'no queued focus or reveal animations may fire after scrolling');
  f.app.gesture();
  list.scrollTop = 200; list.dispatch('scroll'); f.flushFrames();
  assert.equal(f.follows.length, 4, 'a direct map gesture takes control from list momentum');
  f.document.dispatch('touchstart', touch(list, 500));
  list.dispatch('scroll'); f.flushFrames();
  assert.equal(f.follows.length, 5, 'a new list gesture can resume following');
});

test('collapsing and reopening the sheet keeps the current camera-list position', () => {
  const f = appFixture(), list = f.get('#cameraList');
  f.app.reveal(); list.scrollTop = 430;
  f.app.collapse();
  assert.equal(list.scrollTop, 430);
  f.app.reveal();
  assert.equal(list.scrollTop, 430);
});

test('opening an incident keeps the sheet state and map height consistent for the next camera swipe', () => {
  const f = appFixture();
  f.app.reveal();
  f.app.navigateIncident(49, -120, 14);
  assert.equal(f.get('#sheet').classList.contains('peeking'), true);
  assert.equal(f.get('#mapContainer').style.height, '');
  assert.deepEqual(f.moves[0], [49, -120, 14]);
  f.app.reveal();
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

test('a saved catalog during refresh only triggers Retry if the refresh fails', async () => {
  for (const failed of [false, true]) {
    const f = appFixture(), bar = f.get('#updateBanner');
    const cached = [{ id: 'wa-old', region: 'WA' }];
    const done = deferred(), painted = deferred();
    f.app.configure({
      getCachedImmediate: () => cached,
      hasRegion: r => r === 'WA',
      getRegionsForRoute: async () => ['WA'],
      async fetchProgressive(publish) {
        publish('WA', { data: cached, stale: true });
        painted.resolve();
        await done.promise;
        publish('WA', failed ? { data: cached, stale: true, error: 'timeout' } : { data: cached });
      },
    }, [], () => {});
    const loading = f.app.load(true);
    await painted.promise;
    f.app.status();
    assert.equal(bar.classList.contains('visible'), false);
    done.resolve();
    await loading;
    assert.equal(bar.classList.contains('visible'), failed);
  }
});

test('custom-route cache stays visible while partial region results arrive', async () => {
  const f = appFixture();
  const rendered = [];
  const done = deferred();
  const cached = [{ id: 'wa-old', region: 'WA' }, { id: 'ab-old', region: 'AB' }];
  let onRegion;
  f.app.configure({
    getCachedImmediate: () => cached,
    hasRegion: r => !!r,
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

function apiFixture(fetch, slow = false, saved = new Map(), online = true) {
  const context = vm.createContext({
    console, URL, URLSearchParams, DOMException, fetch: (url, options) => url.startsWith('./data/') ? Promise.resolve({ ok: false, status: 404 }) : fetch(url, options), AbortController, setTimeout, clearTimeout,
    navigator: { onLine: online, connection: { saveData: slow } },
    localStorage: { getItem: key => saved.get(key) || null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) },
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
  await api.fetchProgressive((region, result) => { count = result.data.length; }, new Set(['BC']));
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

test('stale catalogs paint immediately and fresh cameras reach the same subscriber', async () => {
  const saved = new Map([['tripcams_cache_BC', JSON.stringify({ ts: 0, data: bcCamera })]]);
  const network = deferred();
  const api = apiFixture(async () => network.promise, false, saved);
  const updates = [];
  const pending = api.fetchProgressive((_r, result) => updates.push(result), new Set(['BC']));
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].stale, true);
  network.resolve(response([{ ...bcCamera[0], id: 2 }]));
  await pending;
  assert.equal(updates.length, 2);
  assert.equal(updates[1].data[0].id, 'bc-2');
  assert.equal(updates[1].fromCache, false);
});

test('an HTTP 200 error document does not block a usable secondary camera endpoint', async () => {
  const requests = [];
  const api = apiFixture(async url => {
    requests.push(url);
    if (url.includes('Cameras.json')) return response({ error: 'invalid key' });
    return response([{ CameraID: 4, CameraLocation: { Latitude: 48, Longitude: -122 }, IsActive: true, ImageURL: 'https://example.com/a.jpg' }]);
  });
  let data;
  await api.fetchProgressive((_r, result) => { data = result.data; }, new Set(['WA']));
  assert.equal(requests.length, 2);
  assert.equal(data[0].id, 'wa-4');
});

test('shared regional endpoints fetch once but publish cameras under each requested region', async () => {
  let requests = 0;
  const api = apiFixture(async () => { requests++; return response(abCamera); });
  const regions = new Set();
  await api.fetchProgressive((region, result) => {
    if (result.data.length) { regions.add(region); assert.equal(result.data[0].region, region); }
  }, new Set(['VT', 'NH', 'ME']));
  assert.equal(requests, 1);
  assert.deepEqual([...regions].sort(), ['ME', 'NH', 'VT']);
});

test('aborting a route cancels active fetches and does not start queued regions', async () => {
  let requests = 0;
  const api = apiFixture((_url, options) => {
    requests++;
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError'))));
  }, true);
  const controller = new AbortController();
  const pending = api.fetchProgressive(() => assert.fail('cancelled route published data'), new Set(['SK', 'MB', 'ON', 'NS']), { signal: controller.signal });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  controller.abort();
  await pending;
  assert.equal(requests, 3);
});

test('corrupt saved catalogs cannot crash the synchronous startup path', () => {
  const saved = new Map([['tripcams_cache_BC', '{bad json'], ['tripcams_cache_AB', 'null']]);
  const api = apiFixture(async () => assert.fail('unexpected network'), false, saved);
  assert.equal(api.getCachedImmediate(new Set(['AB', 'BC'])), null);
});

test('a stalled primary source cannot delay trying the secondary proxy endpoint', async () => {
  const urls = [];
  const api = apiFixture(async url => {
    urls.push(url);
    if (url.includes('Cameras.json')) throw new TypeError('primary unavailable');
    return response([{ CameraID: 5, CameraLocation: { Latitude: 48, Longitude: -122 }, IsActive: true }]);
  });
  await api.fetchProgressive(() => {}, new Set(['WA']));
  assert.equal(urls.length, 2);
  assert.match(urls[1], /^https:\/\/trip-cams-cors\./);
  assert.match(urls[1], /arcgis/);
});

test('offline startup can recover a catalog from the service worker when localStorage has no copy', async () => {
  let cameras = [];
  const api = apiFixture(async () => response(abCamera), false, new Map(), false);
  await api.fetchProgressive((_region, result) => { cameras = result.data; }, new Set(['SK']));
  assert.equal(cameras.length, 1);
});

test('California fetches a newly visited district even when another district has a fresh cache', async () => {
  const urls = [];
  const api = apiFixture(async url => {
    urls.push(url);
    const id = url.includes('D07') ? 7 : 4;
    return response({ data: [{ cctv: { index: id, location: { latitude: id === 7 ? 34.05 : 37.77, longitude: id === 7 ? -118.2 : -122.4 }, inService: true } }] });
  });
  api.setRouteGeometry([{ lat: 34.7, lon: -118.2 }]);
  await api.fetchProgressive(() => {}, new Set(['CA']));
  api.setRouteGeometry([{ lat: 37.77, lon: -122.4 }]);
  let final;
  await api.fetchProgressive((_r, result) => { final = result.data; }, new Set(['CA']));
  assert.equal(urls.length, 2);
  assert.equal(final[0].id, 'ca-d4-4');
});

test('a new map gesture cancels the delayed route fit after collapsing the sheet', () => {
  const f = appFixture();
  f.app.reveal(); f.app.collapse(); f.app.gesture();
  f.timers.forEach(fn => fn());
  assert.equal(f.fits.length, 0);
});

test('share links tolerate percent signs and commas and reject impossible coordinates', () => {
  const f = appFixture();
  assert.equal(f.app.decode('52.2,-113.8,100% Town,AB').name, '100% Town');
  assert.equal(f.app.decode('52.2,-113.8,Town, District,AB').name, 'Town, District');
  assert.equal(f.app.decode('Infinity,-113.8,Town,AB'), null);
  assert.equal(f.app.decode('99,-113.8,Town,AB'), null);
});

test('one null camera row cannot discard the remaining valid cameras', async () => {
  const api = apiFixture(async () => response([null, ...bcCamera]));
  let count = 0;
  await api.fetchProgressive((_region, result) => { count = result.data.length; }, new Set(['BC']));
  assert.equal(count, 1);
});

test('California cameras with the same provider index remain distinct across districts', async () => {
  const api = apiFixture(async () => response({ data: [{ cctv: { index: 1, location: { latitude: 35, longitude: -120 }, inService: true } }] }));
  api.setRouteGeometry([{ lat: 34.7, lon: -118.2 }, { lat: 37.77, lon: -122.4 }]);
  let final;
  await api.fetchProgressive((_r, result) => { final = result.data; }, new Set(['CA']));
  assert.deepEqual([...new Set(final.map(c => c.id))].sort(), ['ca-d4-1', 'ca-d7-1']);
});
