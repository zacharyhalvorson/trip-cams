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
  assert.equal(Weather.viewport(map).width,768);
  assert.equal(Weather.viewport(map).height,384);
  assert.equal(Weather.viewport(map,true).width,384);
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
  for(let i=0;i<85;i++)await store.request('https://weather.test/'+i,signal);
  await store.queue;assert.equal(cache.entries.size,80);
  assert.equal(cache.entries.has('https://weather.test/0'),false);
  const failing = new Weather.Store(async()=>png(),{open:async()=>{throw new Error('QuotaExceededError');}});
  assert.ok((await failing.request('https://weather.test/',signal)).data.size);await failing.queue;
});

test('cancelled weather requests do not start a network operation', async () => {
  const c=new AbortController();c.abort();
  const store=new Weather.Store(()=>assert.fail('cancelled request'),storage());
  await assert.rejects(store.request('https://weather.test/',c.signal),{name:'AbortError'});
});

// Exercise the real timeline controller with deterministic provider boundaries.
function fixture(overrides={},origin=Date.parse('2026-12-04T17:00Z')) {
  const elements=new Map(),events={},mapEvents={},timers=new Map(),overlays=[],urls=new Set(),emitted=[],animationFrames=new Map();
  let timerID=0,urlID=0,now=origin;
  const element=id=>{
    if(!elements.has(id))elements.set(id,{textContent:'',value:'0',hidden:true,dataset:{},style:{setProperty(k,v){this[k]=v;}},attrs:{},listeners:{},classList:{toggle(){}},
      setAttribute(k,v){this.attrs[k]=v;},addEventListener(k,v){this.listeners[k]=v;},replaceChildren(){},appendChild(){},contains(){return false;},focus(){},
      setPointerCapture(id){this.captured=id;},getBoundingClientRect:()=>({top:400,right:350,left:50,width:300}),offsetHeight:250,offsetWidth:210});
    return elements.get(id);
  };
  const frames=[-50,-40,-30,-20,-10].map((m,i)=>({time:now+m*60000,mode:'radar',key:'r'+i}));
  const loader={radar:async()=>frames,forecast:async range=>[1,2,3].map(i=>({time:now+i*(range===1?10:60)*60000,mode:range===1?'hour':'model',key:'f'+range+i})),
    asset:async()=>({blob:new Blob(['png']),bounds:[[45,-126],[56,-110]]}),...overrides};
  const ctx=vm.createContext({URL:class extends URL{static createObjectURL(){const u='blob:'+urlID++;urls.add(u);return u;}static revokeObjectURL(u){urls.delete(u);}},
    URLSearchParams,Response,Headers,Blob,AbortController,DOMException,Uint8Array,performance:{now:()=>now},CustomEvent:class{constructor(type,opts){this.type=type;this.detail=opts.detail;}},
    requestAnimationFrame(fn){const id=++timerID;animationFrames.set(id,fn);return id;},cancelAnimationFrame:id=>animationFrames.delete(id),
    navigator:{onLine:true},Date:class extends Date{static now(){return now;}},
    setTimeout(fn,ms){const id=++timerID;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id),setInterval(){return ++timerID;},clearInterval(){},
    document:{hidden:false,getElementById:element,createElement:()=>element('tick'+timerID++),addEventListener:(n,f)=>events[n]=f},
    window:{innerHeight:844,innerWidth:390,addEventListener:(n,f)=>events[n]=f,dispatchEvent:e=>emitted.push(e.detail)},
    L:{imageOverlay(url,bounds){const handlers={};return {url,bounds,removed:false,once(n,f){handlers[n]=f;return this;},setOpacity(){return this;},
      addTo(){overlays.push(this);queueMicrotask(()=>handlers.load?.());return this;},remove(){this.removed=true;}};}},
  });
  const map={...areaMap(),createPane:()=>({style:{}}),on(names,fn){for(const n of names.split(' '))mapEvents[n]=fn;}};
  vm.runInContext(fs.readFileSync(require.resolve('../js/weather.js'),'utf8')+'\nthis.weather=TripWeather;',ctx);ctx.weather.init(map,{loader});
  return {ctx,e:element,events,mapEvents,timers,overlays,urls,emitted,frames,map,animationFrames,
    animate(ms){now+=ms;const callbacks=[...animationFrames.values()];animationFrames.clear();callbacks.forEach(fn=>fn(now));},
    click:id=>element(id).listeners.click(),async flush(){for(let i=0;i<30;i++)await new Promise(r=>setImmediate(r));},
    run(ms){const found=[...timers].find(([,v])=>v.ms===ms);assert.ok(found,'timer '+ms);timers.delete(found[0]);found[1].fn();}};
}

test('radar starts immediately, waits at Now for metadata, then plays the forecast',async()=>{
  let resolve;
  const f=fixture({forecast:()=>new Promise(r=>resolve=r),coverage:()=>new Promise(()=>{})});
  assert.equal(f.overlays.length,0);f.click('weatherToggle');await f.flush();
  assert.equal(f.e('weatherPlay').attrs['aria-pressed'],'true');assert.equal(f.e('weatherPanel').dataset.phase,'observed');
  const now=Date.parse('2026-12-04T17:00Z'),slider=f.e('weatherTime');
  assert.equal(f.emitted.at(-1).time,f.frames.at(-1).time);
  f.animate(1100);await f.flush();f.animate(25000);
  assert.equal(Number(slider.value),now);
  assert.match(f.e('weatherStatus').textContent,/Loading forecast/);
  assert.equal(f.animationFrames.size,0);
  resolve([{time:now+600000,mode:'hour',key:'future'}]);await f.flush();
  f.animate(100);await f.flush();
  assert.equal(Number(slider.value),now+60000);
  assert.equal(f.emitted.at(-1).forecast,true);
  assert.equal(f.e('weatherStatus').textContent,'');
  f.click('weatherToggle');assert.equal(f.urls.size,0);assert.ok(f.overlays.every(o=>o.removed));assert.equal(f.emitted.at(-1).enabled,false);
});
for(const range of [1,12])test(range+'h waits at each download boundary and loops only after the forecast',async()=>{
  const waiting=new Map();
  const f=fixture({asset:async(frame,area)=>{
    if(frame.mode!=='radar')await new Promise(resolve=>waiting.set(frame.key,resolve));
    return {blob:new Blob(['png']),bounds:area.bounds};
  }});
  f.click('weatherToggle');await f.flush();
  if(range===12){f.click('weatherRange12');await f.flush();}
  const slider=f.e('weatherTime'),now=Date.parse('2026-12-04T17:00Z');
  f.animate(1200);await f.flush();
  assert.equal(Number(slider.value),now);
  const step=range===1?600000:3600000;
  for(let i=1;i<=3;i++){
    assert.equal(f.animationFrames.size,0);
    f.animate(8000);
    waiting.get('f'+range+i)();await f.flush();
    f.animate(800);await f.flush();
    assert.equal(f.emitted.at(-1).time,now+i*step);
    assert.equal(f.emitted.at(-1).forecast,true);
    assert.equal(f.e('weatherStatus').textContent,'');
    f.animate(250);await f.flush();
    if(i<3)assert.equal(Number(slider.value),now+i*step);
  }
  assert.equal(Number(slider.value),Number(slider.min));
  assert.equal(f.emitted.at(-1).forecast,false);
  f.click('weatherToggle');
});
test('a slow intermediate image cannot hold the loop after the last forecast is ready',async()=>{
  let resolve;
  const gate=new Promise(r=>resolve=r);
  const f=fixture({asset:async(frame,area)=>{
    if(frame.key==='f12')await gate;
    return {blob:new Blob(['png']),bounds:area.bounds};
  }});
  f.click('weatherToggle');await f.flush();
  f.animate(3800);await f.flush();
  assert.equal(f.emitted.at(-1).time,Date.parse('2026-12-04T17:30Z'));
  f.animate(300);await f.flush();
  assert.equal(f.emitted.at(-1).forecast,false);
  assert.equal(f.e('weatherStatus').textContent,'');
  resolve();await f.flush();
  assert.equal(f.emitted.at(-1).forecast,false);
  f.click('weatherToggle');
});
test('pausing at the loading boundary keeps the timeline at Now after forecast images arrive',async()=>{
  let resolve;
  const gate=new Promise(r=>resolve=r);
  const f=fixture({asset:async(frame,area)=>{
    if(frame.mode!=='radar')await gate;
    return {blob:new Blob(['png']),bounds:area.bounds};
  }});
  f.click('weatherToggle');await f.flush();f.animate(1100);
  f.click('weatherPlay');resolve();await f.flush();f.animate(500);
  assert.equal(f.animationFrames.size,0);
  assert.equal(f.e('weatherStatus').textContent,'');
  assert.equal(Number(f.e('weatherTime').value),Date.parse('2026-12-04T17:00Z'));
  f.click('weatherPlay');f.animate(500);await f.flush();
  assert.equal(f.emitted.at(-1).forecast,true);
  f.click('weatherToggle');
});
test('when all forecast downloads fail, the player returns to radar and can retry',async()=>{
  let resolve,offline=true;
  const gate=new Promise(r=>resolve=r);
  const f=fixture({asset:async(frame,area)=>{
    if(frame.mode!=='radar'&&offline){await gate;throw new Error('busy');}
    return {blob:new Blob(['png']),bounds:area.bounds};
  }});
  f.click('weatherToggle');await f.flush();f.animate(1100);
  resolve();await f.flush();f.animate(100);await f.flush();
  assert.equal(f.e('weatherStamp').textContent,'Radar only');
  assert.equal(f.emitted.at(-1).time,f.frames[0].time);
  offline=false;f.click('weatherNow');await f.flush();f.click('weatherPlay');f.animate(200);await f.flush();
  assert.equal(f.emitted.at(-1).forecast,true);
  f.click('weatherToggle');
});
test('a failed latest radar image and missing forecasts still allow observed playback',async()=>{
  const f=fixture({forecast:async()=>{throw new Error('offline');},asset:async(frame,area)=>{
    if(frame.key==='r4')throw new Error('missing latest frame');
    return {blob:new Blob(['png']),bounds:area.bounds};
  }});
  f.click('weatherToggle');await f.flush();
  assert.equal(f.e('weatherStamp').textContent,'Radar only');
  assert.equal(f.e('weatherReadout').hidden,false);
  const start=Number(f.e('weatherTime').value);
  f.animate(500);await f.flush();
  assert.equal(Number(f.e('weatherTime').value),start+300000);
  f.click('weatherToggle');assert.equal(f.animationFrames.size,0);
});

test('late forecast data cannot restart the clock or change a paused observation',async()=>{
  let resolve;
  const f=fixture({forecast:()=>new Promise(r=>resolve=r)});
  f.click('weatherToggle');await f.flush();
  f.animate(400);f.click('weatherPlay');
  const paused=f.e('weatherTime').value,actual=f.emitted.at(-1).time;
  resolve([{time:actual+1200000,mode:'hour',key:'future'}]);await f.flush();
  f.animate(1000);await f.flush();
  assert.equal(f.e('weatherTime').value,paused);
  assert.equal(f.emitted.at(-1).time,actual);
  assert.equal(f.animationFrames.size,0);
  f.click('weatherToggle');
});
test('crossing Now fades the two loaded overlays and releases the old image',async()=>{
  const f=fixture(),fades=[];
  f.ctx.window.matchMedia=()=>({matches:false});
  const overlay=f.ctx.L.imageOverlay;
  f.ctx.L.imageOverlay=(...args)=>{
    const layer=overlay(...args);
    layer.getElement=()=>({animate(keyframes){
      const fade={layer,keyframes};fades.push(fade);return fade;
    }});
    return layer;
  };
  f.click('weatherToggle');await f.flush();
  f.animate(1100);await f.flush();
  assert.equal(f.emitted.at(-1).forecast,true);
  assert.equal(fades.length,2);assert.equal(f.urls.size,2);
  assert.equal(fades[0].keyframes.at(-1).opacity,0);
  assert.equal(fades[1].keyframes[0].opacity,0);
  fades[1].onfinish();
  assert.equal(fades[0].layer.removed,true);assert.equal(f.urls.size,1);
  assert.equal(fades[1].layer.removed,false);
  f.click('weatherToggle');assert.equal(f.urls.size,0);
});
test('one timeline includes observed and forecast frames; seeking pauses and Now returns to observed',async()=>{
  const f=fixture();f.click('weatherToggle');await f.flush();
  f.e('weatherTime').value=String(Date.parse('2026-12-04T17:20Z'));f.e('weatherTime').listeners.input();await f.flush();
  assert.equal(f.emitted.at(-1).forecast,true);assert.equal(f.e('weatherStamp').textContent,'Forecast');assert.equal(f.e('weatherPlay').attrs['aria-pressed'],'false');
  f.click('weatherNow');await f.flush();assert.equal(f.emitted.at(-1).forecast,false);
  f.click('weatherRange12');await f.flush();assert.equal(f.e('weatherRange12').attrs['aria-pressed'],'true');
  assert.equal(Number(f.e('weatherTime').max)-Date.parse('2026-12-04T17:00Z'),12*3600000);f.click('weatherToggle');
});
test('background cancels image work and preserves a manually paused timeline',async()=>{
  const signals=[];const f=fixture({asset:async(f,a,s)=>{signals.push(s);return {blob:new Blob(['png']),bounds:a.bounds};}});
  f.click('weatherToggle');await f.flush();f.click('weatherPlay');
  f.ctx.document.hidden=true;f.events.visibilitychange();assert.ok(signals.every(s=>s.aborted));const count=signals.length;
  f.mapEvents.moveend();await f.flush();assert.equal(signals.length,count);
  f.ctx.document.hidden=false;f.events.visibilitychange();await f.flush();assert.equal(f.e('weatherPlay').attrs['aria-pressed'],'false');f.click('weatherToggle');
});
test('a late image response cannot repaint after weather is disabled',async()=>{
  const pending=[];const f=fixture({asset:(f,a,s)=>new Promise(r=>pending.push(()=>r({blob:new Blob(['png']),bounds:a.bounds})))});
  f.click('weatherToggle');await f.flush();f.click('weatherToggle');pending.forEach(r=>r());await f.flush();assert.equal(f.overlays.length,0);assert.equal(f.urls.size,0);
});
test('info popover closes on Escape and returns keyboard focus',async()=>{
  const f=fixture();f.click('weatherInfo');assert.equal(f.e('weatherPopover').hidden,false);f.events.keydown({key:'Escape'});assert.equal(f.e('weatherPopover').hidden,true);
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
  for(let i=0;i<84;i++)await store.request('https://weather.test/?TIME='+i,signal);
  await store.queue;assert.ok(cache.entries.has(url));assert.equal(cache.entries.size,81);
});

test('forecast frames are limited to the selected horizon and use their exact model run',()=>{
  const now=Date.parse('2026-12-04T17:03Z');
  const ref='2026-12-04T17:00:00Z';
  const primary={reference:ref,times:Weather.timesFromDimension(ref+'/2026-12-04T18:12:00Z/PT6M')};
  const frames=Weather.buildFrames('hour',primary,{times:[Date.parse(ref)]},now);
  assert.equal(frames.length,10);assert.equal(frames[0].time,Date.parse('2026-12-04T17:06Z'));
  assert.ok(frames.every(f=>f.reference===ref && f.coverageTime===Date.parse(ref)));
  const area=Weather.viewport(areaMap());
  const image=new URL(Weather.imageURL(frames[0],area)),coverage=new URL(Weather.imageURL(frames[0],area,true));
  assert.equal(image.searchParams.get('DIM_REFERENCE_TIME'),ref);
  assert.equal(coverage.searchParams.get('TIME'),ref);assert.equal(coverage.searchParams.has('DIM_REFERENCE_TIME'),false);
  assert.notEqual(Weather.imageURL(frames[0],area),Weather.imageURL({...frames[0],reference:'2026-12-04T16:54:00Z'},area));
  assert.throws(()=>Weather.buildFrames('hour',primary,{times:[]},now),/coverage/);
  assert.throws(()=>Weather.buildFrames('hour',{...primary,reference:'2026-12-04T15:00Z'},{times:primary.times},now),/Recent/);
  const model=Weather.buildFrames('model',{reference:'2026-12-04T12:00:00Z',times:Weather.timesFromDimension('2026-12-04T13:00:00Z/2026-12-06T12:00:00Z/PT1H')},null,now);
  assert.equal(model.length,12);assert.ok(model.every(f=>f.time>=now && f.time<=now+12*3600000));
  assert.throws(()=>Weather.imageURL(model[0],area,true),/No coverage/);
});

test('weather byte budget evicts large frames even below the image count limit',async()=>{
  const cache=storage();
  const store=new Weather.Store(async()=>{const data=new Uint8Array(1000000);data.set([137,80,78,71,13,10,26,10]);return new Response(data,{headers:{'content-type':'image/png'}});},cache);
  for(let i=0;i<14;i++)await store.request('https://weather.test/?TIME='+i,new AbortController().signal);
  await store.queue;assert.equal(cache.entries.size,12);
  assert.equal(cache.entries.has('https://weather.test/?TIME=0'),false);
});


test('snapped radar regions use at most four tiles and reuse nearby map positions',()=>{
  const map=areaMap();const area=Weather.radarArea(map);assert.ok(area.tiles.length<=4);assert.ok(area.z<=7);assert.ok(area.forecast.width<=1024);assert.ok(area.forecast.height<=1024);
  assert.equal(Weather.radarArea(map).key,area.key);
});
test('one-hour and twelve-hour timelines exclude stale observations and out-of-horizon forecasts',()=>{
  const now=Date.now(),frame=(minutes,mode)=>({time:now+minutes*60000,mode});
  const radar=[frame(-130,'radar'),frame(-90,'radar'),frame(-30,'radar')],forecast=[frame(30,'hour'),frame(600,'model'),frame(780,'model')];
  assert.deepEqual(Weather.timeline(radar,forecast,1,now).map(f=>f.time),[now-30*60000,now+30*60000]);
  assert.equal(Weather.timeline(radar,forecast,12,now).length,4);
});

test('a forecast service outage cannot put observed radar into backoff',async()=>{
  let calls=0;const store=new Weather.Store(async url=>{calls++;return url.includes('weather.gc.ca')?new Response('busy',{status:503}):png();},storage());
  const signal=new AbortController().signal;
  await assert.rejects(store.request('https://geo.weather.gc.ca/geomet?TIME=1',signal));
  assert.ok((await store.request('https://tilecache.rainviewer.com/one.png',signal)).data.size);assert.equal(calls,2);
});
test('wrapped map worlds position the same radar tiles in the visible world',()=>{
  const map=areaMap();const b=map.getBounds();map.getBounds=()=>({...b,getWest:()=>b.getWest()+360,getEast:()=>b.getEast()+360});
  const normal=Weather.radarArea(areaMap()),wrapped=Weather.radarArea(map);
  assert.deepEqual(normal.tiles,wrapped.tiles);assert.equal(wrapped.bounds[0][1]-normal.bounds[0][1],360);
});

test('a future scrub made while forecast metadata loads is honored when it arrives',async()=>{
  let resolve;const f=fixture({forecast:()=>new Promise(r=>resolve=r)});f.click('weatherToggle');await f.flush();
  const time=Date.parse('2026-12-04T17:30Z');f.e('weatherTime').value=String(time);f.e('weatherTime').listeners.input();
  assert.match(f.e('weatherStatus').textContent,/Loading forecast/);
  resolve([{time,mode:'hour',key:'future'}]);await f.flush();assert.equal(f.emitted.at(-1).time,time);assert.equal(f.emitted.at(-1).forecast,true);f.click('weatherToggle');
});

test('small map pans reuse the current radar region; leaving it aborts old image work',async()=>{
  const signals=[];const f=fixture({asset:async(frame,area,signal)=>{signals.push(signal);return{blob:new Blob(['png']),bounds:area.bounds};}});
  f.click('weatherToggle');await f.flush();const count=signals.length;
  f.mapEvents.moveend();f.run(180);await f.flush();assert.equal(signals.length,count);
  f.map.getBounds=()=>({getWest:()=>-100,getEast:()=>-84,getSouth:()=>45,getNorth:()=>56});
  f.mapEvents.moveend();f.run(180);await f.flush();assert.ok(signals.slice(0,count).every(s=>s.aborted));assert.ok(signals.length>count);f.click('weatherToggle');
});
test('radar tile budget caps new network requests while cached frames remain reusable',async()=>{
  let calls=0;const store=new Weather.Store(async()=>{calls++;return png();},storage()),signal=new AbortController().signal;
  for(let i=0;i<80;i++)await store.request('https://tilecache.rainviewer.com/'+i+'.png',signal);
  await store.queue;await assert.rejects(store.request('https://tilecache.rainviewer.com/81.png',signal),/budget/);
  assert.ok((await store.request('https://tilecache.rainviewer.com/79.png',signal)).saved);assert.equal(calls,80);
});

test('forecast no-data hatching follows map coordinates and releases its mask on clear',()=>{
  const urls=new Set(),children=[],events={};let scale=10;
  const ctx=vm.createContext({URL:{createObjectURL(){urls.add('blob:mask');return'blob:mask';},revokeObjectURL:u=>urls.delete(u)},
    document:{createElement:()=>({style:{},setAttribute(){},remove(){this.removed=true;}})}});
  vm.runInContext(fs.readFileSync(require.resolve('../js/weather.js'),'utf8')+'\nthis.weather=TripWeather;',ctx);
  const map={on(names,fn){for(const name of names.split(' '))events[name]=fn;},getContainer:()=>({appendChild:e=>children.push(e)}),
    latLngToContainerPoint:([lat,lon])=>({x:lon*scale,y:-lat*scale})};
  const hatching=ctx.weather.forecastHatching(map);
  hatching.show({maskBlob:new Blob(['mask']),bounds:[[45,-120],[55,-100]]});
  assert.equal(children[0].style.maskSize,'200px 100px');assert.equal(children[0].style.maskPosition,'-1200px -550px');
  scale=20;events.zoom();assert.equal(children[0].style.maskSize,'400px 200px');
  hatching.clear();assert.equal(children[0].removed,true);assert.equal(urls.size,0);events.move();
});
test('dragging past Now keeps progress under the finger and clamps at both ends',async()=>{
  const f=fixture();f.click('weatherToggle');await f.flush();
  const rail=f.e('weatherScrubber'),slider=f.e('weatherTime');
  const now=f.e('weatherPanel').style['--weather-now'];
  rail.listeners.pointerdown({button:0,pointerId:1,clientX:80,preventDefault(){}});
  assert.equal(rail.captured,1);
  rail.listeners.pointermove({pointerId:1,clientX:275});await f.flush();
  assert.equal(rail.style['--weather-progress'],'75%');
  assert.equal(f.e('weatherPanel').style['--weather-now'],now);
  assert.equal(f.emitted.at(-1).forecast,true);
  assert.equal(Number(slider.value),Number(slider.min)+.75*(slider.max-slider.min));
  rail.listeners.pointermove({pointerId:1,clientX:400});
  assert.equal(rail.style['--weather-progress'],'100%');
  rail.listeners.pointermove({pointerId:1,clientX:0});
  assert.equal(rail.style['--weather-progress'],'0%');
  rail.listeners.lostpointercapture({pointerId:1});
  rail.listeners.pointermove({pointerId:1,clientX:350});
  assert.equal(rail.style['--weather-progress'],'0%');
  f.click('weatherToggle');
});

for(const [range,duration] of [[1,600],[12,100]])test(range+'h clock moves at the same rate through Now and local midnight',async()=>{
  const midnight=new Date(2026,11,5).getTime(),sixMinutes=360000;
  const f=fixture({},midnight);f.click('weatherToggle');await f.flush();
  if(range===12){f.click('weatherRange12');await f.flush();}
  const slider=f.e('weatherTime'),clock=f.e('weatherClock'),day=f.e('weatherDay');
  slider.value=String(midnight-sixMinutes);slider.listeners.input();await f.flush();
  const previousDay=day.textContent;
  assert.equal(clock.textContent,'23:54');
  f.click('weatherPlay');f.animate(duration);await f.flush();
  assert.equal(Number(slider.value),midnight);
  assert.equal(clock.textContent,'00:00');assert.notEqual(day.textContent,previousDay);
  assert.equal(f.emitted.at(-1).forecast,false);
  assert.equal(f.e('weatherScrubber').style['--weather-progress'],f.e('weatherPanel').style['--weather-now']);
  f.animate(duration);await f.flush();
  assert.equal(Number(slider.value),midnight+sixMinutes);
  assert.equal(clock.textContent,'00:06');
  assert.equal(slider.attrs['aria-valuetext'],day.textContent+' 00:06');
  assert.equal(f.emitted.at(-1).forecast,true);
  assert.equal(f.emitted.at(-1).time,midnight+(range===1?10:60)*60000);
  f.click('weatherPlay');f.animate(1000);assert.equal(Number(slider.value),midnight+sixMinutes);
  f.click('weatherToggle');
});

test('direct forecast fallback sends the actual style instead of the relay-only style name',async()=>{
  const urls=[];
  const ctx=vm.createContext({URL,URLSearchParams,WeatherPalette:require('../js/weather-palette.js'),
    fetch:async url=>{urls.push(url);return urls.length===1?new Response('relay unavailable',{status:502}):png();}});
  vm.runInContext(fs.readFileSync(require.resolve('../js/weather.js'),'utf8')+'\nthis.weather=TripWeather;',ctx);
  const target=Weather.imageURL({mode:'hour',time:Date.now(),reference:'2026-12-04T18:48:00Z'},{bbox:'0,0,100,100',width:256,height:256});
  const response=await ctx.weather.weatherFetch(target,{signal:new AbortController().signal});assert.equal(response.status,200);
  assert.equal(urls.length,2);const direct=new URL(urls[1]);assert.equal(direct.hostname,'geo.weather.gc.ca');assert.equal(direct.searchParams.get('styles'),'');assert.match(direct.searchParams.get('SLD_BODY'),/StyledLayerDescriptor/);
});

test('late radar metadata cannot replace a forecast the user has already selected',async()=>{
  let resolve;const f=fixture({radar:()=>new Promise(r=>resolve=r)});f.click('weatherToggle');await f.flush();
  f.e('weatherTime').value=String(Date.parse('2026-12-04T17:20Z'));f.e('weatherTime').listeners.input();await f.flush();assert.equal(f.emitted.at(-1).forecast,true);
  resolve(f.frames);await f.flush();assert.equal(f.emitted.at(-1).forecast,true);f.click('weatherToggle');
});

test('scrubbing preserves an exact knob position between available weather frames',async()=>{
  const f=fixture();f.click('weatherToggle');await f.flush();
  const selected=Date.parse('2026-12-04T16:37:23.456Z');f.e('weatherTime').value=String(selected);f.e('weatherTime').listeners.input();await f.flush();
  assert.equal(f.e('weatherTime').step,'any');assert.equal(Number(f.e('weatherTime').value),selected);
  assert.equal(f.emitted.at(-1).time,Date.parse('2026-12-04T16:40Z'));
  assert.equal(f.e('weatherPlay').attrs['aria-pressed'],'false');f.click('weatherToggle');
});
test('automatic playback moves the knob continuously and touching it cancels that animation',async()=>{
  const f=fixture();f.click('weatherToggle');await f.flush();
  const start=Number(f.e('weatherTime').value);
  f.animate(350);await f.flush();
  const middle=Number(f.e('weatherTime').value);
  assert.equal(middle,start+210000);assert.equal(f.emitted.at(-1).time,start);
  const slider=f.e('weatherTime'),clientX=50+300*(middle-slider.min)/(slider.max-slider.min);
  f.e('weatherScrubber').listeners.pointerdown({pointerId:1,clientX,button:0,preventDefault(){}});assert.equal(f.animationFrames.size,0);f.animate(550);
  assert.equal(Number(f.e('weatherTime').value),middle);assert.equal(f.e('weatherPlay').attrs['aria-pressed'],'false');f.click('weatherToggle');
});
test('late frame loading cannot snap a manually positioned knob back to a source timestamp',async()=>{
  const waiting=[];const f=fixture({asset:(frame,area)=>new Promise(r=>waiting.push(()=>r({blob:new Blob(['png']),bounds:area.bounds})))});
  f.click('weatherToggle');await f.flush();const selected=Date.parse('2026-12-04T16:43:17.123Z');
  f.e('weatherTime').value=String(selected);f.e('weatherTime').listeners.input();waiting.forEach(r=>r());await f.flush();
  assert.equal(Number(f.e('weatherTime').value),selected);f.click('weatherToggle');assert.equal(f.animationFrames.size,0);
});

test('metadata arriving during a manual selection cannot shift the slider bounds',async()=>{
  let resolve;const f=fixture({forecast:()=>new Promise(r=>resolve=r)});f.click('weatherToggle');await f.flush();
  const bounds=[f.e('weatherTime').min,f.e('weatherTime').max];f.e('weatherTime').value=String(Date.parse('2026-12-04T16:37:23Z'));f.e('weatherTime').listeners.input();await f.flush();
  f.animate(60000);resolve([{time:Date.parse('2026-12-04T17:30Z'),mode:'hour',key:'future'}]);await f.flush();
  assert.deepEqual([f.e('weatherTime').min,f.e('weatherTime').max],bounds);f.click('weatherToggle');
});
