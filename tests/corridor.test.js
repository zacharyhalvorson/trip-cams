const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function cameras() {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/cameras.js'), 'utf8') + '\nthis.cameras = Cameras;', ctx);
  return ctx.cameras;
}
const cam = (id, lat, lon) => ({ id, lat, lon, region: 'BC', name: 'Highway camera', highway: 'Hwy 1' });

test('a long route never loses a camera between sparse verification samples', () => {
  const c = cameras();
  const route = Array.from({ length: 5000 }, (_, i) => ({ lat: 50, lon: -125 + i * 0.005 }));
  assert.equal(c.filterByCorridor([cam('between-samples', 50, -124.95)], route, 1).length, 1);
});

test('simplification preserves a mountain detour even when endpoints are close', () => {
  const c = cameras();
  const route = Array.from({ length: 600 }, (_, i) => ({
    lat: 50 + Math.sin(Math.PI * i / 599), lon: -120 + i / 599 * 0.01,
  }));
  const reduced = c.downsamplePolyline(route, 0.5);
  assert.ok(reduced.length < route.length / 2);
  const summit = route[300];
  assert.equal(c.filterByCorridor([cam('summit', summit.lat, summit.lon)], reduced, 1).length, 1);
});

test('indexed filtering agrees with a full segment scan for dense roads and high latitudes', () => {
  const c = cameras();
  for (const latitude of [35, 50, 70]) {
    const route = Array.from({ length: 500 }, (_, i) => ({ lat: latitude + Math.sin(i / 40) * 0.02, lon: -125 + i * 0.002 }));
    const input = Array.from({ length: 500 }, (_, i) => cam(String(i), latitude + Math.sin(i * 17.3) * 0.1, -125 + i * 0.002));
    const expected = input.filter(p => c.pointToPolylineDistance(p.lat, p.lon, route) <= 1).map(p => p.id);
    assert.deepEqual([...c.filterByCorridor(input, route, 1)].map(p => p.id), expected);
  }
});

test('camera coordinate changes and similar routes cannot reuse stale corridor distances', () => {
  const c = cameras();
  const a = [{ lat: 50, lon: -120 }, { lat: 51, lon: -120 }];
  assert.equal(c.filterByCorridor([cam('same-id', 50.5, -120)], a, 1).length, 1);
  assert.equal(c.filterByCorridor([cam('same-id', 50.5, -121)], a, 1).length, 0);
  const b = [{ lat: 50, lon: -121 }, { lat: 51, lon: -121 }];
  assert.equal(c.filterByCorridor([cam('same-id', 50.5, -121)], b, 1).length, 1);
});

test('wide sparse segments and route endpoints remain included', () => {
  const c = cameras();
  const route = [{ lat: 30, lon: -125 }, { lat: 60, lon: -70 }];
  assert.equal(c.filterByCorridor([cam('start', 30, -125), cam('end', 60, -70), cam('middle', 45, -97.5)], route, 25).length, 3);
});

test('camera identities remain stable without provider IDs and preserve a numeric zero ID', () => {
  const c = cameras();
  const input = { features: [{ geometry: { x: -120, y: 50 }, attributes: { title: 'Camera', ImageURL: 'https://cams.test/a.jpg' } }] };
  assert.equal(c.normalizeArcGIS(input, 'OR')[0].id, c.normalizeArcGIS(input, 'OR')[0].id);
  input.features[0].attributes.OBJECTID = 0;
  assert.equal(c.normalizeArcGIS(input, 'OR')[0].id, 'or-0');
});

test('an explicitly offline Ohio camera is not marked active when isActive is absent', () => {
  const c = cameras();
  assert.equal(c.normalizeOH([{ id: 1, latitude: 40, longitude: -82, status: 'offline' }])[0].status, 'inactive');
});
