const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ctx = vm.createContext({ console });
for (const name of ['cameras', 'scroll-follow']) vm.runInContext(fs.readFileSync(path.join(__dirname, `../js/${name}.js`), 'utf8'), ctx);
vm.runInContext('this.Cameras = Cameras;', ctx);
const follow = path => ctx.TripScrollFollow.create(path, ctx.Cameras.routePosition, ctx.Cameras.haversine);
const close = (value, expected) => assert.ok(Math.abs(value - expected) < 0.0001, `${value} != ${expected}`);

test('scroll positions move continuously between cards and clamp safely at list edges', () => {
  const tracking = follow([]);
  const items = [
    { center: 100, camera: { id: 'a', lat: 48, lon: -122 } },
    { center: 300, camera: { id: 'b', lat: 50, lon: -120 } },
  ];
  for (let offset = 100; offset <= 300; offset++) {
    const position = tracking.sample(items, offset);
    close(position.lat, 48 + (offset - 100) / 100);
  }
  close(tracking.sample(items, -100).lat, 48);
  close(tracking.sample(items, 1000).lat, 50);
  close(tracking.sample([items[0]], 900).lat, 48);
  assert.equal(tracking.sample([], 0), null);
});

test('intermediate focus stays on a curved route instead of cutting across it', () => {
  const path = [{ lat: 48, lon: -122 }, { lat: 49, lon: -122 }, { lat: 49, lon: -120 }];
  const tracking = follow(path);
  const items = [{ center: 0, camera: { id: 'a', ...path[0] } }, { center: 100, camera: { id: 'b', ...path[2] } }];
  for (const offset of [10, 25, 50, 75, 90]) {
    const point = tracking.sample(items, offset);
    assert.ok(Math.abs(point.lon + 122) < 0.0001 || Math.abs(point.lat - 49) < 0.0001);
  }
  close(tracking.sample(items, 0).lat, 48);
  close(tracking.sample(items, 100).lon, -120);
});

test('following handles reverse camera order and repeated route coordinates', () => {
  const path = [{ lat: 48, lon: -122 }, { lat: 48, lon: -122 }, { lat: 49, lon: -122 }];
  const items = [{ center: 0, camera: { id: 'b', ...path[2] } }, { center: 100, camera: { id: 'a', ...path[0] } }];
  const tracking = follow(path);
  close(tracking.sample(items, 50).lat, 48.5);
  close(tracking.sample(items, 100).lat, 48);
});
