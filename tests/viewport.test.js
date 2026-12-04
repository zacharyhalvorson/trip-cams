const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const events = new Map(), values = new Map(), scrolls = [];
  let height = 754, portrait = true;
  const standalone = { matches: false, addEventListener: (name, callback) => events.set('mode', callback) };
  const ProbeObserver = class { constructor(callback) { events.set('probe-resize', callback); } observe() {} };
  const context = vm.createContext({
    navigator: { userAgent: 'iPhone', standalone: false },
    CSS: { supports: () => true },
    document: {
      createElement: () => ({ setAttribute() {}, style: {}, getBoundingClientRect: () => ({ height }) }),
      body: { appendChild() {} },
      documentElement: { style: { setProperty: (key, value) => values.set(key, value) } },
    },
    window: {
      ResizeObserver: ProbeObserver,
      history: { scrollRestoration: 'auto' },
      scrollTo: (...args) => scrolls.push(args),
      screen: { width: 402, height: 874 },
      matchMedia: query => query.includes('standalone') ? standalone : { matches: portrait },
      addEventListener: (name, callback) => events.set(name, callback),
    },
    ResizeObserver: ProbeObserver,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/viewport.js'), 'utf8') + '\nthis.viewport = TripViewport;', context);
  return { api: context.viewport, context, values, events, standalone, scrolls,
    viewportHeight(value) { height = value; },
    landscape() { portrait = false; height = 360; } };
}

test('iPhone Safari fills display space omitted from its large viewport', () => {
  const f = fixture(); f.api.init();
  assert.equal(f.values.get('--display-underlap'), '120px');
  // The probe uses lvh, so the on-screen keyboard and toolbar animation do
  // not inflate the camera surface as visualViewport/innerHeight would.
  f.context.window.innerHeight = 300;
  f.events.get('resize')();
  assert.equal(f.values.get('--display-underlap'), '120px');
});

test('Home Screen mode clears browser underlap and retains native safe areas', () => {
  const f = fixture(); f.api.init();
  f.standalone.matches = true; f.events.get('mode')();
  assert.equal(f.values.get('--display-underlap'), '0px');
  f.standalone.matches = false; f.context.navigator.standalone = true; f.events.get('pageshow')();
  assert.equal(f.values.get('--display-underlap'), '0px');
});

test('Safari returns to an anchored app surface instead of restoring an old document offset', () => {
  const f = fixture(); f.context.window.scrollY = 80; f.api.init();
  assert.equal(f.context.window.history.scrollRestoration, 'manual');
  assert.deepEqual(f.scrolls, [[0, 0]]);
  f.events.get('pageshow')();
  assert.deepEqual(f.scrolls, [[0, 0], [0, 0]]);
  assert.equal(f.values.get('--display-underlap'), '120px', 'root restoration must retain bottom-edge painting');
});

test('an already anchored Safari page does not receive a redundant native scroll command', () => {
  const f = fixture(); f.context.window.scrollY = 0; f.api.init();
  f.events.get('pageshow')();
  assert.deepEqual(f.scrolls, []);
});

test('a late Safari large-viewport change updates edge fill without a window resize', () => {
  const f = fixture(); f.viewportHeight(874); f.api.init();
  assert.equal(f.values.get('--display-underlap'), '0px');
  f.viewportHeight(754); f.events.get('probe-resize')();
  assert.equal(f.values.get('--display-underlap'), '120px');
});

test('rotation handles iOS screen dimensions that remain in portrait order', () => {
  const f = fixture(); f.api.init(); f.landscape(); f.events.get('resize')();
  assert.equal(f.values.get('--display-underlap'), '42px');
});

test('desktop, Tesla and non-iPhone browsers do not receive a display extension', () => {
  const f = fixture(); f.context.navigator.userAgent = 'Tesla Chromium'; f.api.init();
  assert.equal(f.values.size, 0);
  assert.equal(f.events.size, 0);
});

test('missing, full-size and invalid viewport measurements cannot shrink the sheet', () => {
  const { api } = fixture();
  for (const viewportHeight of [0, NaN, 874, 900]) {
    assert.equal(api.bottomExtension({ iphone: true, standalone: false, displayHeight: 874, viewportHeight }), 0);
  }
});
