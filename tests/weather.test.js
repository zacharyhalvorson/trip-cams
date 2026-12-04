const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Weather = require('../js/weather.js');
const png = () => new Response(new Uint8Array([137,80,78,71,13,10,26,10,0]), { headers: {'content-type':'image/png'} });
function storage() {
  const entries = new Map();
  const cache = { match: async key => entries.get(String(key))?.clone(),
    put: async (key, value) => entries.set(String(key), value.clone()),
    delete: async key => entries.delete(String(key)), keys: async () => [...entries.keys()] };
  return { entries, cache, open: async () => cache };
}
function areaMap(width = 1600, height = 800) {
  return { getBounds: () => ({getWest:()=>-126,getEast:()=>-110,getSouth:()=>45,getNorth:()=>56}),getSize:()=>({x:width,y:height}) };
}

test('radar time discovery uses actual six-minute steps and rejects unbounded or invalid intervals', () => {
  const times = Weather.timesFromDimension('2026-12-04T13:00:00Z/2026-12-04T16:00:00Z/PT6M');
  assert.equal(times.length, 31);
  assert.equal(times[1] - times[0], 360000);
  for (const invalid of ['', 'bad', '2026-01-01/2027-01-01/PT1S', '2026-01-01/2026-01-02/PT0M']) assert.throws(() => Weather.timesFromDimension(invalid));
  assert.deepEqual(Weather.timesFromDimension('2026-12-04T16:00Z,2026-12-04T15:00Z,2026-12-04T16:00Z'), [Date.parse('2026-12-04T15:00Z'),Date.parse('2026-12-04T16:00Z')]);
});

test('viewport requests preserve aspect ratio and cap resolution for slow service', () => {
  const map = areaMap();
  assert.equal(Weather.viewport(map).width,1024);
  assert.equal(Weather.viewport(map).height,512);
  assert.equal(Weather.viewport(map,true).width,512);
  const area = Weather.viewport(map);
  const url = new URL(Weather.imageURL({time:Date.parse('2026-12-04T16:00Z')},area));
  assert.equal(url.searchParams.get('crs'),'EPSG:3857');
  // GeoMet rejects ISO strings with milliseconds, even when they are zero.
  assert.equal(url.searchParams.get('TIME'),'2026-12-04T16:00:00Z');
  assert.equal(url.searchParams.get('layers'),'Radar_1km_SfcPrecipType');
  assert.equal(new URL(Weather.imageURL({time:Date.now()},area,true)).searchParams.get('layers'),'Radar-Coverage_SfcPrecipType-Inverted');
  assert.equal(url.searchParams.get('bbox'),area.bbox);
  assert.throws(() => Weather.viewport(areaMap(0,100)));
});

test('exact-time weather images survive a restart without redownloading or crossing frame keys', async () => {
  const cache = storage(); let count=0;
  const a = new Weather.Store(async()=>{count++;return png();},cache);
  const signal = new AbortController().signal;
  await a.request('https://weather.test/?TIME=1',signal); await a.queue;
  const b = new Weather.Store(async()=>{count++;return png();},cache);
  assert.equal((await b.request('https://weather.test/?TIME=1',signal)).saved,true);
  await b.request('https://weather.test/?TIME=2',signal);
  assert.equal(count,2);
});

test('invalid service exceptions and oversized images never poison the weather cache', async () => {
  for (const response of [new Response('<ServiceException/>',{headers:{'content-type':'text/xml'}}),new Response('bad',{headers:{'content-type':'image/png'}}),new Response(new Uint8Array(1500001),{headers:{'content-type':'image/png'}})]) {
    const cache=storage(), store=new Weather.Store(async()=>response,cache);
    await assert.rejects(store.request('https://weather.test/',new AbortController().signal));
    await store.queue; assert.equal(cache.entries.size,0);
  }
});

test('weather cache remains bounded and quota failures do not discard successful responses', async () => {
  const cache=storage(),store=new Weather.Store(async()=>png(),cache);
  const signal=new AbortController().signal;
  for(let i=0;i<25;i++)await store.request('https://weather.test/'+i,signal);
  await store.queue;assert.equal(cache.entries.size,20);
  assert.equal(cache.entries.has('https://weather.test/0'),false);
  const failing = new Weather.Store(async()=>png(),{open:async()=>{throw new Error('QuotaExceededError');}});
  assert.ok((await failing.request('https://weather.test/',signal)).data.size);await failing.queue;
});

test('cancelled weather requests do not start a network operation', async () => {
  const c=new AbortController();c.abort();
  const store=new Weather.Store(()=>assert.fail('cancelled request'),storage());
  await assert.rejects(store.request('https://weather.test/',c.signal),{name:'AbortError'});
});

// Mock browser boundaries, retaining the real lifecycle, request/caching, and
// image swap code. XML parsing itself is checked against GeoMet in the browser.
function fixture(fetcher) {
  const elements=new Map(), events={}, mapEvents={}, timers=new Map(), overlays=[], urls=new Set(), cache=storage();
  let timerID=0, urlID=0, now=Date.parse('2026-12-04T17:00Z');
  const element = id => {
    if(!elements.has(id))elements.set(id,{textContent:'',value:'0',disabled:true,attrs:{},listeners:{},classList:{toggle(){}},
      setAttribute(name,value){this.attrs[name]=value;},addEventListener(name,fn){this.listeners[name]=fn;}});
    return elements.get(id);
  };
  const node=(localName,textContent='',attrs={},children=[])=>({localName,textContent,children,getAttribute:k=>attrs[k]||null});
  const ctx=vm.createContext({ console:{warn(){}}, URL:class extends URL { static createObjectURL(){const id='blob:'+urlID++;urls.add(id);return id;} static revokeObjectURL(id){urls.delete(id);} },
    URLSearchParams,Response,Headers,AbortController,DOMException,Uint8Array,fetch:fetcher,caches:cache,
    navigator:{onLine:true},Date:class extends Date {static now(){return now;}},
    setTimeout(fn,ms){const id=++timerID;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id),setInterval(){return ++timerID;},clearInterval(){},
    document:{hidden:false,getElementById:element,addEventListener:(name,fn)=>events[name]=fn},window:{addEventListener:(name,fn)=>events[name]=fn},
    DOMParser:class {parseFromString(xml){ const value=JSON.parse(xml);const layer=node('Layer','',{},[node('Name',value.layer),node('Dimension',value.times,{name:'time'})]);return {getElementsByTagName:()=>[],getElementsByTagNameNS:()=>[layer]};}},
    L:{imageOverlay(url,bounds){const handlers={};const layer={url,bounds,removed:false,opacity:0,
      once(name,fn){handlers[name]=fn;return this;},setOpacity(v){this.opacity=v;return this;},addTo(){overlays.push(this);queueMicrotask(()=>handlers.load());return this;},remove(){this.removed=true;}};return layer;}},
  });
  const map={...areaMap(),createPane:()=>({style:{}}),on(names,fn){for(const n of names.split(' '))mapEvents[n]=fn;}};
  vm.runInContext(fs.readFileSync(require.resolve('../js/weather.js'),'utf8')+'\nthis.weather=TripWeather;',ctx);
  ctx.weather.init(map);
  return {ctx,e:element,events,mapEvents,timers,overlays,urls,cache,advance:ms=>now+=ms,
    click:id=>element(id).listeners.click(),
    async flush(){for(let i=0;i<120;i++)await new Promise(resolve=>setImmediate(resolve));},
    run(ms){const found=[...timers].find(([,v])=>v.ms===ms);assert.ok(found,'timer '+ms);timers.delete(found[0]);found[1].fn();},
  };
}
const metadata = url => new Response(JSON.stringify({layer:new URL(new URL(url).searchParams.get('url') || url).searchParams.get('layer'), times:'2026-12-04T14:00:00Z/2026-12-04T16:54:00Z/PT6M'}));

test('radar off makes no requests; toggle on renders only one selected frame; off releases images',async()=>{
  const requests=[];const f=fixture(async url=>{requests.push(url);return url.includes('GetCapabilities')?metadata(url):png();});
  await f.flush();assert.equal(requests.length,0);
  f.click('weatherToggle');await f.flush();
  assert.equal(requests.filter(u=>u.includes('GetMap')).length,2);
  assert.match(f.e('weatherStamp').textContent,/Radar/);
  assert.equal(f.overlays.filter(x=>!x.removed).length,2);
  f.click('weatherToggle');await f.flush();assert.equal(f.urls.size,0);
  assert.ok(f.overlays.every(x=>x.removed));
});

test('failed replacement preserves the displayed frame and its timestamp; aborted responses cannot repaint',async()=>{
  let fail=false;const resolveImages=[];const requests=[];
  const f=fixture(async url=>{requests.push(url);if(url.includes('GetCapabilities'))return metadata(url);if(fail)return new Response('outage',{status:503});return png();});
  f.click('weatherToggle');await f.flush();const stamp=f.e('weatherStamp').textContent;
  fail=true;f.e('weatherTime').value='1';f.e('weatherTime').listeners.input();f.run(450);await f.flush();
  assert.equal(f.e('weatherStamp').textContent,stamp);assert.match(f.e('weatherStatus').textContent,/Couldn’t update/);
  assert.equal(f.overlays.filter(x=>!x.removed).length,2);
  f.click('weatherToggle');
  const g=fixture(async url=>url.includes('GetCapabilities')?metadata(url):new Promise(r=>resolveImages.push(r)));
  g.click('weatherToggle');await g.flush();g.click('weatherToggle');resolveImages.forEach(r=>r(png()));await g.flush();
  assert.equal(g.overlays.length,0);assert.equal(g.urls.size,0);
});

test('map movement pauses playback, background aborts requests, and hidden pages fetch no radar',async()=>{
  const requests=[];const f=fixture(async url=>{requests.push(url);return url.includes('GetCapabilities')?metadata(url):png();});
  f.click('weatherToggle');await f.flush();f.click('weatherPlay');await f.flush();
  f.mapEvents.movestart();assert.equal(f.e('weatherPlay').attrs['aria-pressed'],'false');
  f.ctx.document.hidden=true;f.events.visibilitychange();const before=requests.length;
  f.mapEvents.moveend();await f.flush();assert.equal(requests.length,before);
  f.ctx.document.hidden=false;f.events.visibilitychange();await f.flush();
  assert.equal(f.e('weatherPlay').attrs['aria-pressed'],'false');
  f.click('weatherToggle');
});

test('offline reopening uses saved metadata and images without a network request',async()=>{
  let requests=0;const f=fixture(async url=>{requests++;return url.includes('GetCapabilities')?metadata(url):png();});
  f.click('weatherToggle');await f.flush();const original=f.e('weatherStamp').textContent;
  f.click('weatherToggle');f.advance(30*60000);f.ctx.navigator.onLine=false;
  const before=requests;f.click('weatherToggle');await f.flush();
  assert.equal(requests,before);assert.equal(f.e('weatherStamp').textContent,original);
  assert.match(f.e('weatherStatus').textContent,/Saved image/);f.click('weatherToggle');
});

test('busy-service responses enforce backoff instead of repeated network retries',async()=>{
  let requests=0;const store=new Weather.Store(async()=>{requests++;return new Response('busy',{status:429,headers:{'Retry-After':'120'}});},storage());
  const signal=new AbortController().signal;
  await assert.rejects(store.request('https://weather.test/first',signal));
  await assert.rejects(store.request('https://weather.test/second',signal),/busy/);
  assert.equal(requests,1);
});

test('animation eviction preserves capabilities needed to reopen cached frames',async()=>{
  const cache=storage(),store=new Weather.Store(async()=>png(),cache),signal=new AbortController().signal;
  const url='https://weather.test/?request=GetCapabilities&layer=radar';
  await store.save(url,new Response('metadata'));
  for(let i=0;i<24;i++)await store.request('https://weather.test/?TIME='+i,signal);
  await store.queue;assert.ok(cache.entries.has(url));assert.equal(cache.entries.size,21);
});
