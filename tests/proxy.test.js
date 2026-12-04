const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function fixture(fetch, caches) {
  const durations = [];
  const ctx = vm.createContext({ fetch, caches, URL, URLSearchParams, Request, Response, Headers, AbortController,
    WeatherPalette:require('../js/weather-palette.js'),Uint8Array,TextDecoder,
    setTimeout(fn, ms) { durations.push(ms); return setTimeout(fn, ms); }, clearTimeout, console, durations });
  const text = fs.readFileSync(path.join(__dirname, '../cors-proxy/src/index.js'), 'utf8').replace(/^import .*;\n/, '').replace('export default {', 'this.worker = {');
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

test('weather relay permits bounded known WMS requests and shares only capabilities at the edge', async () => {
  const Weather = require('../js/weather.js');let calls=0;
  const f=fixture(async (upstream, options)=>{calls++;if(!options.cf)return new Response('camera');assert.equal(options.cf.cacheTtlByStatus['200-299'],new URL(upstream).searchParams.get('request')==='GetCapabilities'?360:0);return new Response('png',{headers:{'content-type':'image/png','Retry-After':'60'}});});
  const map={getBounds:()=>({getWest:()=>-126,getEast:()=>-110,getSouth:()=>45,getNorth:()=>56}),getSize:()=>({x:800,y:600})};
  const url=Weather.imageURL({mode:'hour',reference:'2026-12-04T16:48:00Z',time:Date.parse('2026-12-04T16:54Z')},Weather.viewport(map));
  const request = target=>new Request('https://worker.test/?url='+encodeURIComponent(target),{headers:{Origin:'https://tripcams.pizza'}});
  const good=await f.worker.fetch(request(url));assert.equal(good.status,200);assert.equal(good.headers.get('Access-Control-Expose-Headers'),'Retry-After');
  const oversized=new URL(url);oversized.searchParams.set('width','9000');
  const bads=[oversized.href,url.replace('GetMap','GetFeatureInfo'),url.replace('Radar_1km_RainPrecipRate-Extrapolation','OtherLayer'),url+'&width=800',url.replace('https:','http:'),url.replace('16%3A54%3A00Z','16%3A54%3A00.000Z'),url+'&layer=OtherLayer'];
  for(const bad of bads)assert.equal((await f.worker.fetch(request(bad))).status,400,bad);
  const caps='https://geo.weather.gc.ca/geomet?service=WMS&version=1.3.0&request=GetCapabilities&layer=Radar_1km_SfcPrecipType';
  assert.equal((await f.worker.fetch(request(caps))).status,200);
  assert.equal(calls,2);
  assert.ok(f.durations.every(ms=>ms===18000||ms===40000));
  await f.worker.fetch(request('https://www.drivebc.ca/api/webcams'));
  assert.equal(f.durations.at(-1),8000);
});

test('forecast relay requires a pinned reference and never browser-caches XML image errors',async()=>{
  const Weather=require('../js/weather.js');
  const f=fixture(async()=>new Response('<ServiceException/>',{headers:{'Content-Type':'text/xml','Cache-Control':'max-age=360'}}));
  const map={getBounds:()=>({getWest:()=>-126,getEast:()=>-110,getSouth:()=>45,getNorth:()=>56}),getSize:()=>({x:800,y:600})};
  const target=Weather.imageURL({mode:'model',time:Date.parse('2026-12-05T04:00Z'),reference:'2026-12-04T12:00:00Z'},Weather.viewport(map));
  const request=url=>new Request('https://worker.test/?url='+encodeURIComponent(url));
  const response=await f.worker.fetch(request(target));assert.equal(response.headers.get('Cache-Control'),'no-store');
  const missing=new URL(target);missing.searchParams.delete('DIM_REFERENCE_TIME');
  assert.equal((await f.worker.fetch(request(missing.href))).status,400);
});

test('validated forecast edge cache reuses PNGs without leaking caller CORS origins',async()=>{
  const entries=new Map();let calls=0;
  const edge={match:async key=>entries.get(key.url)?.clone(),put:async(key,value)=>entries.set(key.url,value.clone())};
  const f=fixture(async upstream=>{calls++;const url=new URL(upstream);assert.equal(url.searchParams.get('styles'),'');assert.match(url.searchParams.get('SLD_BODY'),/StyledLayerDescriptor/);
    return new Response(new Uint8Array([137,80,78,71,13,10,26,10,0]),{headers:{'Content-Type':'image/png'}});},{default:edge});
  const Weather=require('../js/weather.js');const map={getBounds:()=>({getWest:()=>-126,getEast:()=>-110,getSouth:()=>45,getNorth:()=>56}),getSize:()=>({x:800,y:600})};
  const target=Weather.imageURL({mode:'model',time:Date.parse('2026-12-05T04:00Z'),reference:'2026-12-04T12:00:00Z'},Weather.viewport(map));
  const request=origin=>new Request('https://worker.test/?url='+encodeURIComponent(target),{headers:{Origin:origin}});
  const first=await f.worker.fetch(request('https://tripcams.pizza'));assert.equal(first.status,200);assert.equal(entries.size,1);
  const hit=await f.worker.fetch(request('http://localhost:8081'));assert.equal(calls,1);assert.equal(hit.headers.get('Access-Control-Allow-Origin'),'http://localhost:8081');assert.equal(hit.headers.get('X-Tripcams-Weather-Cache'),'hit');
  assert.equal([...entries.values()][0].headers.has('Access-Control-Allow-Origin'),false);
});
test('weather edge cache rejects XML exceptions and bounded streaming rejects oversized bodies',async()=>{
  let puts=0;
  const Weather=require('../js/weather.js');const area={bbox:'-14000000,5000000,-12000000,7000000',width:256,height:256};
  const target=Weather.imageURL({mode:'hour',time:Date.parse('2026-12-04T18:42Z'),reference:'2026-12-04T18:36:00Z'},area);
  const request=()=>new Request('https://worker.test/?url='+encodeURIComponent(target));
  const caches={default:{match:async()=>null,put:async()=>puts++}};
  const xml=fixture(async()=>new Response('<ServiceException/>',{headers:{'Content-Type':'text/xml'}}),caches);
  assert.equal((await xml.worker.fetch(request())).headers.get('Cache-Control'),'no-store');assert.equal(puts,0);
  const large=fixture(async()=>new Response(new Uint8Array(1500001),{headers:{'Content-Type':'image/png'}}),caches);
  assert.equal((await large.worker.fetch(request())).status,502);assert.equal(puts,0);
});
