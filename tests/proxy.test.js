const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function fixture(fetch) {
  const ctx = vm.createContext({ fetch, URL, URLSearchParams, Request, Response, Headers, AbortController, setTimeout, clearTimeout, console });
  const text = fs.readFileSync(path.join(__dirname, '../cors-proxy/src/index.js'), 'utf8').replace('export default {', 'this.worker = {');
  vm.runInContext(text + '\nthis.list = ibiList;', ctx);
  return ctx;
}
const json = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

test('IBI paging fetches every page with bounded concurrency', async () => {
  let active = 0, max = 0;
  const f = fixture(async url => {
    const query = JSON.parse(new URL(url).searchParams.get('query'));
    active++; max = Math.max(max, active);
    await Promise.resolve();
    active--;
    return json({ recordsTotal: 1450, data: Array.from({ length: Math.min(query.length, 1450 - query.start) }, (_, i) => ({ id: query.start + i })) });
  });
  const rows = await f.list('511.alberta.ca', 'Cameras');
  assert.equal(rows.length, 1450);
  assert.equal(new Set(rows.map(r => r.id)).size, 1450);
  assert.ok(max <= 6);
});

test('a failed camera page is an error, never a successful incomplete snapshot', async () => {
  const f = fixture(async url => {
    const query = JSON.parse(new URL(url).searchParams.get('query'));
    if (query.start === 100) return new Response('upstream failure', { status: 500 });
    return json({ recordsTotal: 200, data: Array.from({ length: 100 }, (_, id) => ({ id })) });
  });
  const result = await f.worker.fetch(new Request('https://worker.test/ibi/cameras?host=511.alberta.ca'));
  assert.equal(result.status, 502);
  assert.match((await result.json()).error, /upstream HTTP 500/);
});

test('simultaneous clients share the same regional aggregation', async () => {
  let requests = 0;
  const f = fixture(async () => {
    requests++;
    await Promise.resolve();
    return json({ recordsTotal: 1, data: [{ id: 1, latLng: { geography: { wellKnownText: 'POINT (-114 51)' } }, images: [{ id: 1, imageUrl: '/map/Cctv/1.jpg' }] }] });
  });
  const request = () => new Request('https://worker.test/ibi/cameras?host=511.alberta.ca');
  const [a, b] = await Promise.all([f.worker.fetch(request()), f.worker.fetch(request())]);
  assert.equal(requests, 1);
  assert.equal((await a.json()).length, 1);
  assert.equal((await b.json()).length, 1);
});

test('preflight respects the same origin restrictions as actual requests', async () => {
  const f = fixture(async () => assert.fail('upstream should not be contacted'));
  const response = await f.worker.fetch(new Request('https://worker.test/', { method: 'OPTIONS', headers: { Origin: 'https://untrusted.test' } }));
  assert.equal(response.status, 403);
});
