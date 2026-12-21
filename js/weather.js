/* Observed radar starts independently of forecast rendering. Only the visible
   animation is loaded, with bounded caches and cancellable viewport work. */
const TripWeather = (() => {
  const ENDPOINT = 'https://geo.weather.gc.ca/geomet';
  const CACHE = 'tripcams-weather-v2';
  const OBSERVED = 'Radar_1km_SfcPrecipType';
  const COVERAGE = 'Radar-Coverage_SfcPrecipType-Inverted';
  const MINUTE = 60000;
  const MODES = {
    radar: { layer: OBSERVED, style: 'SfcPrecipType_Dis', coverage: COVERAGE, coverageStyle: 'Radar-Coverage_Inv-HatchFill' },
    hour: { layer: 'Radar_1km_RainPrecipRate-Extrapolation', style: 'Radar-Rain_8colors', coverage: 'RADAR_COVERAGE_RRAI.INV', coverageStyle: 'Radar-Coverage_Inv-HatchFill' },
    model: { layer: 'HRDPS.CONTINENTAL_RT', style: 'PRECIPPRTMMH' },
  };
  const PROXY = 'https://trip-cams-cors.road-trip-cameras-app.workers.dev/';
  async function weatherFetch(url, options) {
    if (/^https:\/\/(?:api|tilecache)\.rainviewer\.com\//.test(url)) return fetch(url, options);
    // The relay shares GeoMet's six-minute responses across clients and avoids
    // cross-origin stalls seen in Safari/Chromium. Never retry rate limits.
    try {
      const response = await fetch(`${PROXY}?url=${encodeURIComponent(url)}`, options);
      if (response.ok || response.status === 429 || response.status === 503 || options.signal.aborted) return response;
    } catch (error) { if (options.signal.aborted) throw error; }
    const direct=new URL(url);
    if(direct.searchParams.get('styles')==='tripcams-precip-v2'){
      // The custom name belongs to our relay. GeoMet needs the actual SLD
      // when a weak connection forces the direct-service fallback.
      direct.searchParams.set('styles','');
      direct.searchParams.set('SLD_BODY',WeatherPalette.sld(direct.searchParams.get('layers')));
    }
    return fetch(direct.href, options);
  }

  function timesFromDimension(value) {
    const times = [];
    for (const part of value.trim().split(',')) {
      if (part.includes('/')) {
        const [start, end, duration] = part.split('/');
        const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(duration || '');
        const step = match ? Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0) : 0;
        const a = Date.parse(start), b = Date.parse(end);
        if (!Number.isFinite(a) || !Number.isFinite(b) || !step || b < a || (b - a) / (step * 1000) > 200) throw new Error('Invalid weather times');
        for (let time = a; time <= b; time += step * 1000) times.push(time);
      } else {
        const time = Date.parse(part);
        if (!Number.isFinite(time)) throw new Error('Invalid weather time');
        times.push(time);
      }
    }
    if (!times.length || times.length > 201) throw new Error('Weather times unavailable');
    return [...new Set(times)].sort((a, b) => a - b);
  }

  function parseCapabilities(xml, name) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('Invalid weather metadata');
    const child = (node, tag) => [...node.children].find(e => e.localName === tag);
    const layer = [...doc.getElementsByTagNameNS('*', 'Layer')].find(e => child(e, 'Name')?.textContent === name);
    if (!layer) throw new Error('Weather layer unavailable');
    const dimensions = [...layer.children].filter(e => e.localName === 'Dimension');
    const time = dimensions.find(e => e.getAttribute('name') === 'time');
    if (!time) throw new Error('Weather times unavailable');
    const extent = child(layer, 'EX_GeographicBoundingBox');
    return { times: timesFromDimension(time.textContent),
      extent: extent ? ['westBoundLongitude', 'southBoundLatitude', 'eastBoundLongitude', 'northBoundLatitude'].map(tag => Number(child(extent, tag)?.textContent)) : null,
      reference: dimensions.find(e => e.getAttribute('name') === 'reference_time')?.getAttribute('default') || null };
  }

  function buildFrames(mode, primary, coverage, now = Date.now()) {
    const config = MODES[mode];
    if (!config || !Array.isArray(primary.times)) throw new Error('Weather mode unavailable');
    let times, coverageTime = null;
    if (mode === 'radar') {
      const covered = new Set(coverage?.times || []);
      times = primary.times.filter(t => covered.has(t) && t <= now && t >= now - 6 * 60 * MINUTE);
    } else {
      const reference = Date.parse(primary.reference);
      if (!Number.isFinite(reference) || reference > now || now - reference > (mode === 'hour' ? 45 * MINUTE : 24 * 60 * MINUTE)) throw new Error('Recent forecast unavailable');
      if (mode === 'hour') {
        // Use the observed coverage at the exact radar reference time. Future
        // radar is extrapolation of that observation, never a new observation.
        if (!coverage?.times.includes(reference)) throw new Error('Forecast coverage unavailable');
        coverageTime = reference;
      }
      times = primary.times.filter(t => t >= now && t <= now + (mode === 'hour' ? 60 : 12 * 60) * MINUTE && t >= reference);
    }
    if (!times.length) throw new Error(mode === 'radar' ? 'Recent radar unavailable' : 'Recent forecast unavailable');
    return times.map(time => ({ time, mode, reference: mode === 'radar' ? null : primary.reference, coverageTime,
      extent: mode === 'model' ? primary.extent : null }));
  }

  function capabilitiesURL(layer) {
    return `${ENDPOINT}?${new URLSearchParams({ service: 'WMS', version: '1.3.0', request: 'GetCapabilities', layer })}`;
  }

  function viewport(map, slow = false) {
    const bounds = map.getBounds(), size = map.getSize();
    let west = bounds.getWest(), east = bounds.getEast();
    // Leaflet permits wrapped longitudes. Keep the image in that same world
    // copy instead of stretching a wrapped image across the dateline.
    const shift = Math.floor((west + 180) / 360) * 360;
    west -= shift; east -= shift;
    east = Math.min(east, 180); west = Math.max(west, -180);
    const south = Math.max(-85, bounds.getSouth()), north = Math.min(85, bounds.getNorth());
    if (![west, east, south, north, size.x, size.y].every(Number.isFinite) || east <= west || north <= south || size.x <= 0 || size.y <= 0) throw new Error('Map area unavailable');
    const project = (lon, lat) => [lon * 20037508.342789244 / 180, Math.log(Math.tan((90 + lat) * Math.PI / 360)) * 6378137];
    const sw = project(west, south), ne = project(east, north);
    const scale = Math.min(1, (slow ? 384 : 768) / Math.max(size.x, size.y));
    return { bbox: [...sw, ...ne].map(n => n.toFixed(1)).join(','),
      width: Math.max(1, Math.round(size.x * scale)), height: Math.max(1, Math.round(size.y * scale)),
      bounds: [[south, west + shift], [north, east + shift]] };
  }

  function imageURL(frame, area, coverage = false) {
    const config = MODES[frame.mode || 'radar'];
    if (coverage && !config.coverage) throw new Error('No coverage layer for this mode');
    const params = new URLSearchParams({ service: 'WMS', version: '1.3.0', request: 'GetMap',
      layers: coverage ? config.coverage : config.layer, styles: coverage ? config.coverageStyle : frame.mode==='radar'||!frame.mode ? config.style : 'tripcams-precip-v2',
      crs: 'EPSG:3857', format: 'image/png', transparent: 'true',
      width: area.width, height: area.height, bbox: area.bbox,
      TIME: new Date(coverage ? (frame.coverageTime ?? frame.time) : frame.time).toISOString().replace('.000Z', 'Z') });
    if (!coverage && frame.reference) params.set('DIM_REFERENCE_TIME', frame.reference);
    return `${ENDPOINT}?${params}`;
  }

  class Store {
    constructor(fetcher = weatherFetch, storage = globalThis.caches) {
      this.tileRequests = []; this.fetcher = fetcher; this.storage = storage; this.queue = Promise.resolve(); this.retryAt = new Map(); this.sizes = new Map();
    }
    async match(url) {
      try { return await (await this.storage.open(CACHE)).match(url); } catch { return null; }
    }
    save(url, response, bytes = 0) {
      const copy = response.clone();
      this.queue = this.queue.then(async () => {
        try {
          const cache = await this.storage.open(CACHE);
          const headers = new Headers(copy.headers);
          headers.set('x-tripcams-weather-saved', String(Date.now()));
          headers.set('x-tripcams-weather-bytes', String(bytes));
          await cache.delete(url);
          const entry = new Response(copy.body, { headers });
          try { await cache.put(url, entry.clone()); }
          catch (error) {
            if (error.name !== 'QuotaExceededError') throw error;
            const images = (await cache.keys()).filter(key => !String(key.url || key).match(/GetCapabilities|weather-maps\.json/));
            for (const key of images.slice(0, Math.max(1, Math.ceil(images.length / 2)))) await cache.delete(key);
            await cache.put(url, entry);
          }
          this.sizes.set(url, bytes || 1500000);
          const keys = await cache.keys();
          // Reserve the small capabilities documents: without them a cached
          // animation cannot be reopened after losing service or restarting.
          const images = keys.filter(key => !String(key.url || key).match(/GetCapabilities|weather-maps\.json/));
          // A full three-hour loop uses 62 images (radar + coverage). Keep it
          // when small, but impose a byte budget so large views cannot fill
          // device storage. Older cache entries without sizes count at max.
          const keyOf = key => String(key.url || key);
          const current = new Set(images.map(keyOf));
          for (const key of this.sizes.keys()) if (!current.has(key)) this.sizes.delete(key);
          const sizes = await Promise.all(images.map(async key => {
            const id = keyOf(key);
            if (!this.sizes.has(id)) this.sizes.set(id, Number((await cache.match(key))?.headers.get('x-tripcams-weather-bytes')) || 1500000);
            return this.sizes.get(id);
          }));
          let total = sizes.reduce((sum, n) => sum + n, 0), count = images.length;
          for (let i = 0; i < images.length && (count > 80 || total > 12 * 1024 * 1024); i++) {
            await cache.delete(images[i]); this.sizes.delete(keyOf(images[i])); total -= sizes[i]; count--;
          }
        } catch { /* Weather still works without persistent storage. */ }
      });
      return this.queue;
    }
    async request(url, signal, metadata = false, layer = '', priority = 'low') {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      const bucket=url.includes('rainviewer.com/')?'rainviewer':new URL(url).hostname;
      const retryAt=this.retryAt.get(bucket)||0;
      const saved = await this.match(url);
      const read = async response => {
        if (metadata) { const text=await response.text(); return layer==='rainviewer' ? parseRadarManifest(JSON.parse(text)) : parseCapabilities(text, layer); }
        const blob = await response.blob();
        if (blob.size > 1500000) throw new Error('Weather image exceeds size limit');
        if (!blob.type.startsWith('image/png')) {
          const detail = (await blob.slice(0, 1500).text()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
          throw new Error(`Invalid weather image: ${detail.slice(0, 350)}`);
        }
        const bytes = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
        if (![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v)) throw new Error('Invalid weather image');
        return blob;
      };
      const offline = globalThis.navigator?.onLine === false;
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (saved && (offline || Date.now() < retryAt || !metadata || Date.now() - Number(saved.headers.get('x-tripcams-weather-saved')) < 6 * MINUTE)) {
        try { return { data: await read(saved.clone()), saved: true }; } catch { /* retry corrupt entries */ }
      }
      if (offline) throw new Error('Weather unavailable offline');
      if (Date.now() < retryAt) throw new Error('Weather service busy; retry shortly');
      if(url.startsWith('https://tilecache.rainviewer.com/')){
        const now=Date.now();this.tileRequests=this.tileRequests.filter(t=>now-t<60000);
        if(this.tileRequests.length>=80)throw new Error('Radar request budget reached; retry shortly');
        this.tileRequests.push(now);
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) controller.abort();
      const timer = setTimeout(abort, url.startsWith(ENDPOINT)&&!metadata?45000:18000);
      try {
        const response = await this.fetcher(url, { signal: controller.signal, credentials: 'omit', priority });
        if (response.status === 429 || response.status === 503) {
          const retry = response.headers.get('Retry-After');
          const delay = /^\d+$/.test(retry || '') ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
          this.retryAt.set(bucket,Date.now() + Math.max(MINUTE, Math.min(30 * MINUTE, delay || MINUTE)));
        }
        if (!response.ok) throw new Error(`Weather service HTTP ${response.status}`);
        // Keep the deadline through body consumption, including stalled PNGs.
        const copy = response.clone(), data = await read(response);
        if (controller.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        this.save(url, copy, data.size || 0);
        return { data, saved: false };
      } catch (error) {
        if (signal.aborted) throw error;
        if (saved) {
          try { return { data: await read(saved.clone()), saved: true }; } catch { /* unavailable */ }
        }
        if (controller.signal.aborted) throw new Error(`${metadata ? 'Weather metadata' : 'Weather image'} timed out`);
        throw error;
      } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
    }
  }


  const RADAR_MANIFEST='https://api.rainviewer.com/public/weather-maps.json';
  const WORLD=40075016.68557849;
  function parseRadarManifest(value) {
    if(value?.host!=='https://tilecache.rainviewer.com'||!Array.isArray(value.radar?.past))throw new Error('Invalid radar manifest');
    const now=Date.now();
    const frames=value.radar.past.filter(f=>Number.isFinite(f.time)&&/^\/v2\/radar\/[a-zA-Z0-9]+$/.test(f.path)&&f.time*1000<=now&&f.time*1000>=now-24*60*MINUTE)
      .map(f=>({time:f.time*1000,mode:'radar',path:f.path,host:value.host,key:f.path})).sort((a,b)=>a.time-b.time);
    if(!frames.length)throw new Error('Recent radar unavailable');
    return frames;
  }
  function radarArea(map) {
    const view=viewport(map,true), b=view.bbox.split(',').map(Number);
    let z=7, a;
    do {
      const n=2**z, unit=WORLD/n;
      a={z,x0:Math.max(0,Math.floor((b[0]+WORLD/2)/unit)),x1:Math.min(n-1,Math.floor((b[2]+WORLD/2-1)/unit)),
        y0:Math.max(0,Math.floor((WORLD/2-b[3])/unit)),y1:Math.min(n-1,Math.floor((WORLD/2-b[1]-1)/unit)),unit};
      if((a.x1-a.x0+1)*(a.y1-a.y0+1)<=4||z===0)break;
      z--;
    }while(z>=0);
    const lat=y=>Math.atan(Math.sinh(Math.PI*(1-2*y/(2**z))))*180/Math.PI;
    a.bounds=[[lat(a.y1+1),a.x0/(2**z)*360-180],[lat(a.y0), (a.x1+1)/(2**z)*360-180]];
    const shift=Math.floor((view.bounds[0][1]+180)/360)*360;
    a.bounds[0][1]+=shift;a.bounds[1][1]+=shift;
    a.key=[z,a.x0,a.y0,a.x1,a.y1,shift].join('/');
    a.tiles=[];for(let y=a.y0;y<=a.y1;y++)for(let x=a.x0;x<=a.x1;x++)a.tiles.push({x,y});
    // Forecast requests share this snapped region between pans, phones and
    // wide layouts. Only the selected viewport is rendered; no tile packs.
    const west=a.x0*a.unit-WORLD/2,east=(a.x1+1)*a.unit-WORLD/2;
    const north=WORLD/2-a.y0*a.unit,south=WORLD/2-(a.y1+1)*a.unit;
    const w=(a.x1-a.x0+1)*256,h=(a.y1-a.y0+1)*256;
    a.forecast={bbox:[west,south,east,north].map(n=>n.toFixed(1)).join(','),width:w,height:h,bounds:a.bounds};
    return a;
  }
  function timeline(radar, forecast, range, now=Date.now()) {
    const past=range===1?60:120;
    return [...radar.filter(f=>f.time>=now-past*MINUTE),...forecast.filter(f=>f.time>now&&f.time<=now+range*60*MINUTE)]
      .sort((a,b)=>a.time-b.time);
  }
  function nearestFrame(frames,time) {
    return frames.reduce((best,f)=>!best||Math.abs(f.time-time)<Math.abs(best.time-time)?f:best,null);
  }
  async function decoded(blob,signal) {
    if(signal.aborted)throw new DOMException('Cancelled','AbortError');
    const url=URL.createObjectURL(blob),img=new Image();
    try {
      await new Promise((resolve,reject)=>{
        const cleanup=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);img.onload=img.onerror=null;};
        const abort=()=>{cleanup();img.src='';reject(new DOMException('Cancelled','AbortError'));};
        const timer=setTimeout(()=>{cleanup();reject(new Error('Image decode timed out'));},5000);
        img.onload=()=>{cleanup();resolve();};img.onerror=()=>{cleanup();reject(new Error('Image decode failed'));};
        signal.addEventListener('abort',abort,{once:true});img.src=url;
      });
      return img;
    } finally {URL.revokeObjectURL(url);}
  }
  async function radarAsset(frame,area,store,signal,coverage=false,priority='low') {
    const canvas=document.createElement('canvas');canvas.width=(area.x1-area.x0+1)*256;canvas.height=(area.y1-area.y0+1)*256;
    const ctx=canvas.getContext('2d');let cursor=0;
    async function worker(){
      while(cursor<area.tiles.length){
        const {x,y}=area.tiles[cursor++];
        const path=coverage?'/v2/coverage/0':frame.path;
        const url=`https://tilecache.rainviewer.com${path}/512/${area.z}/${x}/${y}/${coverage?'0/0_0':'2/0_0'}.png`;
        const {data}=await store.request(url,signal,false,'',priority);
        const image=await decoded(data,signal);
        const tile=document.createElement('canvas');tile.width=tile.height=512;
        const tc=tile.getContext('2d',{willReadFrequently:true});tc.drawImage(image,0,0);
        const pixels=tc.getImageData(0,0,512,512);WeatherPalette.recolor(pixels.data,coverage);tc.putImageData(pixels,0,0);
        ctx.drawImage(tile,(x-area.x0)*256,(y-area.y0)*256,256,256);
      }
    }
    await Promise.all([worker(),worker()]);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    if(!blob)throw new Error('Radar render failed');return {blob,bounds:area.bounds};
  }
  async function forecastAsset(frame,area,store,signal,priority){
    const {data}=await store.request(imageURL(frame,area.forecast),signal,false,'',priority);
    const image=await decoded(data,signal),canvas=document.createElement('canvas');
    canvas.width=area.forecast.width;canvas.height=area.forecast.height;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(image,0,0);
    const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
    const coverage=WeatherPalette.forecastCoverage(pixels.data);
    WeatherPalette.clearDry(pixels.data);ctx.putImageData(pixels,0,0);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));if(!blob)throw new Error('Forecast render failed');
    let maskBlob=null;
    if(coverage.missing){pixels.data.set(coverage.data);ctx.putImageData(pixels,0,0);maskBlob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));if(!maskBlob)throw new Error('Forecast coverage render failed');}
    return {blob,maskBlob,bounds:area.bounds};
  }
  function forecastHatching(map){
    let element=null,url=null,bounds=null;
    function position(){
      if(!element||!bounds)return;
      const nw=map.latLngToContainerPoint([bounds[1][0],bounds[0][1]]);
      const se=map.latLngToContainerPoint([bounds[0][0],bounds[1][1]]);
      // The mask follows geography, while CSS draws thin lines in screen
      // pixels. Zooming never turns a small raster stripe into a giant band.
      element.style.maskSize=element.style.webkitMaskSize=`${se.x-nw.x}px ${se.y-nw.y}px`;
      element.style.maskPosition=element.style.webkitMaskPosition=`${nw.x}px ${nw.y}px`;
    }
    function clear(){element?.remove();element=null;bounds=null;if(url)URL.revokeObjectURL(url);url=null;}
    function show(image,fadeIn=0){
      clear();if(!image?.maskBlob||!map.getContainer)return;
      url=URL.createObjectURL(image.maskBlob);bounds=image.bounds;
      element=document.createElement('div');element.className='weather-forecast-hatching';element.setAttribute('aria-hidden','true');
      element.style.maskImage=element.style.webkitMaskImage=`url("${url}")`;
      map.getContainer().appendChild(element);position();
      if(fadeIn)element.animate?.([{opacity:0},{opacity:1}],fadeIn);
    }
    map.on('move zoom resize',position);
    return {show,clear};
  }
  function init(map,options={}) {
    const el=id=>document.getElementById(id);
    const button=el('weatherToggle'),panel=el('weatherPanel'),slider=el('weatherTime'),stamp=el('weatherStamp'),status=el('weatherStatus');
    const play=el('weatherPlay'),info=el('weatherInfo'),popover=el('weatherPopover'),ticks=el('weatherTicks');
    const rangeButtons=[el('weatherRange1'),el('weatherRange12')];
    const hatching=forecastHatching(map),scrubber=el('weatherScrubber');
    const store=options.store||new Store();
    const pane=map.createPane('weather');pane.style.zIndex='350';pane.style.pointerEvents='none';
    const loader=options.loader||{
      radar:async signal=>(await store.request(RADAR_MANIFEST,signal,true,'rainviewer','auto')).data,
      forecast:async (range,signal)=>{
        const mode=range===1?'hour':'model',layer=MODES[mode].layer;
        const meta=(await store.request(capabilitiesURL(layer),signal,true,layer)).data;
        // Forecast generation time is pinned; coverage is independent of the
        // first pixel and cannot block either the radar or the forecast.
        return buildFrames(mode,meta,mode==='hour'?{times:[Date.parse(meta.reference)]}:null)
          .map(f=>({...f,key:[f.mode,f.reference,f.time].join('|')}));
      },
      asset:async(frame,area,signal,priority)=>frame.mode==='radar'?radarAsset(frame,area,store,signal,false,priority):forecastAsset(frame,area,store,signal,priority),
      coverage:(frame,area,signal)=>radarAsset(frame,area,store,signal,true),
    };
    let requestedTime=null,enabled=false,playing=false,range=1,radar=[],forecast=[],frames=[],shown=null,area=null;
    let session=null,viewController=null,resumePlaying=false,viewVersion=0,selectionVersion=0,pumpVersion=0,moveTimer=null,refresh=null,coverage=null;
    let started=0,first=true,forecastPending=false,forecastFailed=false,radarTask=null,forecastTask=null;
    const ready=new Map(),pending=new Map(),layers=[];
    let available=[],forecastLoading=false,buffering=false;
    const active=()=>enabled&&!document.hidden;
    const clockFormat=new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
    const weekday=new Intl.DateTimeFormat(undefined,{weekday:'long'});
    const shortWeekday=new Intl.DateTimeFormat(undefined,{weekday:'short'});
    const label=time=>clockFormat.format(time);
    const readout=el('weatherReadout'),day=el('weatherDay'),shortDay=el('weatherShortDay'),clock=el('weatherClock');
    let nowTime=0,playhead=null,animation=null,lastTick=0,displaying=null;
    const key=f=>area.key+'|'+f.key;
    function emit(frame=null){
      window.dispatchEvent(new CustomEvent('tripcams:weather-time',{detail:frame?{
        enabled:true,time:frame.time,forecast:frame.mode!=='radar',latestRadarTime:radar.at(-1)?.time||Date.now(),playing
      }:{enabled:false}}));
    }
    function closeInfo(focus=false){popover.hidden=true;info.setAttribute('aria-expanded','false');if(focus)info.focus();}
    function positionInfo(){
      const r=info.getBoundingClientRect(),height=popover.offsetHeight;
      const above=r.top-height-8;
      const top=above>=(el('header')?.offsetHeight||0)+8 ? above : r.bottom+8;
      popover.style.top=Math.max(8,Math.min(window.innerHeight-height-12,top))+'px';
      popover.style.left=Math.max(12,Math.min(window.innerWidth-popover.offsetWidth-12,r.right-popover.offsetWidth))+'px';
    }
    info.addEventListener('click',()=>{popover.hidden=!popover.hidden;info.setAttribute('aria-expanded',String(!popover.hidden));if(!popover.hidden)positionInfo();});
    el('weatherInfoClose').addEventListener('click',()=>closeInfo(true));
    document.addEventListener('click',event=>{if(!popover.hidden&&!popover.contains(event.target)&&!info.contains(event.target))closeInfo();});
    document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!popover.hidden)closeInfo(true);});
    function updatePlay(){
      play.setAttribute('aria-label',playing?'Pause weather animation':'Play weather animation');
      play.setAttribute('aria-pressed',String(playing));
    }

    // The clock owns the selection. A ten-minute radar interval and an
    // hourly model interval should take proportionally different times.
    function setTime(time){
      const start=Number(slider.min),end=Number(slider.max);
      const previous=playhead;
      playhead=Math.max(start,Math.min(end,time));
      slider.value=String(playhead);
      const fraction=end>start?(playhead-start)/(end-start):0;
      scrubber.style.setProperty('--weather-progress',fraction*100+'%');
      if(previous!==null&&Math.floor(previous/MINUTE)===Math.floor(playhead/MINUTE))return;
      day.textContent=weekday.format(playhead);
      shortDay.textContent=shortWeekday.format(playhead);
      clock.textContent=label(playhead);
      slider.setAttribute('aria-valuetext',day.textContent+' '+clock.textContent);
    }

    function stopClock(){
      if(animation!==null)cancelAnimationFrame(animation);
      animation=null;
    }
    function waitingForMoreForecast(){
      // An earlier image can still be downloading after the final one is ready.
      return forecastPending||(forecastLoading&&frames.at(-1)?.time>available.at(-1)?.time);
    }
    function startClock(){
      if(!playing||!active()||!shown||available.length<2||animation!==null)return;
      if(buffering){
        if(waitingForMoreForecast()&&available.at(-1).time<=playhead)return;
        buffering=false;
        updateStatus();
      }
      lastTick=performance.now();
      animation=requestAnimationFrame(tick);
    }
    function setPlaying(value){
      playing=value;
      updatePlay();
      if(value)startClock();
      else{
        stopClock();
        if(buffering){buffering=false;updateStatus();}
      }
    }

    function paintTicks(start,end){
      ticks.replaceChildren();
      // Align labels to local half-hours or whole hours, leaving room for Now.
      const interval=range===1?30:180;
      const date=new Date(start);
      const minutes=date.getHours()*60+date.getMinutes();
      date.setHours(0,Math.ceil(minutes/interval)*interval,0,0);
      // Labels are hidden in compact mode. Size for the expanded panel.
      const width=panel.clientWidth?panel.clientWidth-32:scrubber.getBoundingClientRect().width;
      const separation=38/Math.max(width,1);
      for(let time=date.getTime();time<=end;time+=interval*MINUTE){
        const position=(time-start)/(end-start);
        if(position<0||Math.abs(time-nowTime)/(end-start)<separation)continue;
        const tick=document.createElement('span');
        tick.textContent=label(time);
        tick.style.left=`clamp(16px, ${position*100}%, 100% - 16px)`;
        ticks.appendChild(tick);
      }
    }
    function updateAvailable(){
      available=frames.filter(frame=>ready.has(key(frame)));
      if(available.length<2)stopClock();
      else startClock();
    }
    function updateFrames(){
      // Keep the whole scale anchored when late metadata arrives during a drag.
      if((requestedTime===null&&!buffering)||!nowTime)nowTime=Date.now();
      frames=timeline(radar,forecast,range,nowTime);
      updateAvailable();
      const start=nowTime-(range===1?60:120)*MINUTE,end=nowTime+range*60*MINUTE;
      slider.min=String(start);slider.max=String(end);slider.step='any';
      slider.disabled=play.disabled=!frames.length;
      setTime(requestedTime??playhead??nowTime);
      panel.style.setProperty('--weather-now',(nowTime-start)/(end-start)*100+'%');
      paintTicks(start,end);
    }

    function frameAt(list,time){
      // Never switch to a model frame on the observed side of the Now mark.
      const past=time<=nowTime;
      return nearestFrame(list.filter(f=>(f.mode==='radar')===past),time);
    }

    function tick(timestamp){
      animation=null;
      if(!playing||!active()||!area)return;
      const elapsed=Math.max(0,timestamp-lastTick);
      lastTick=timestamp;
      if(available.length>1){
        const first=available[0],last=available.at(-1);
        const start=first.mode==='radar'?Number(slider.min):nowTime;
        const end=last.mode==='radar'?nowTime:last.time;
        const minutesPerSecond=range===1?10:60;
        const next=playhead+elapsed*minutesPerSecond*MINUTE/1000;
        // A download boundary isn't the end of the loop. Stop scheduling
        // frames until another forecast arrives or the provider finishes.
        buffering=next>end&&waitingForMoreForecast();
        if(buffering)setTime(Math.max(playhead,end));
        else setTime(next>end||next<start?start:next);
        const frame=frameAt(available,playhead);
        if(frame&&frame.key!==(displaying??shown)?.key)display(frame);
        if(buffering){updateStatus();return;}
      }
      animation=requestAnimationFrame(tick);
    }

    async function asset(frame,priority='low'){
      const id=key(frame);if(ready.has(id))return ready.get(id);if(pending.has(id))return pending.get(id);
      const v=viewVersion,localArea=area,signal=viewController.signal;
      const promise=loader.asset(frame,localArea,signal,priority).then(value=>{
        if(v===viewVersion&&!signal.aborted){
          ready.set(id,value);
          while(ready.size>30)ready.delete(ready.keys().next().value);
          updateAvailable();
        }
        return value;
      }).finally(()=>{if(pending.get(id)===promise)pending.delete(id);});pending.set(id,promise);return promise;
    }
    function updateStatus(){
      readout.hidden=!shown;
      status.textContent=buffering?'Loading forecast…':forecastFailed&&requestedTime>nowTime?'Forecast unavailable':'';
      stamp.textContent=shown?.mode!=='radar'?'Forecast':forecastFailed?'Radar only':'Precipitation';
    }

    function releaseLayer(item){
      item.layer.remove();
      URL.revokeObjectURL(item.url);
    }
    function showLayer(layer,url,crossingNow){
      // Keep the outgoing image until the next one has decoded. Only the
      // current and outgoing overlays may be visible during a transition.
      while(layers.length>1)releaseLayer(layers.shift());
      const old=layers[0];
      layers.push({layer,url});
      layer.setOpacity(.76);
      if(!old)return 0;
      const image=layer.getElement?.(),previous=old.layer.getElement?.();
      const finish=()=>{
        if(layers[0]===old)releaseLayer(layers.shift());
      };
      if(!playing||!image?.animate||!previous?.animate||window.matchMedia('(prefers-reduced-motion: reduce)').matches){
        finish();
        return 0;
      }
      const duration=crossingNow?300:range===1?240:130;
      previous.animate([{opacity:.76},{opacity:0}],{duration,fill:'forwards'});
      const fade=image.animate([{opacity:0},{opacity:.76}],duration);
      fade.onfinish=fade.oncancel=finish;
      return duration;
    }
    async function display(frame){
      if(!frame||!active())return;
      displaying=frame;
      const version=++selectionVersion,v=viewVersion,signal=viewController.signal;
      if(!ready.has(key(frame))&&!shown)status.textContent='Loading precipitation…';
      try {
        const image=await asset(frame,'auto');if(!active()||v!==viewVersion||version!==selectionVersion)return;
        const url=URL.createObjectURL(image.blob),layer=L.imageOverlay(url,image.bounds,{pane:'weather',opacity:0,interactive:false});
        try {
          await new Promise((resolve,reject)=>{
            const timeout=setTimeout(()=>{cleanup();reject(new Error('Display timeout'));},5000);
            const abort=()=>{cleanup();reject(new DOMException('Cancelled','AbortError'));};
            const cleanup=()=>{clearTimeout(timeout);signal.removeEventListener('abort',abort);};
            layer.once('load',()=>{cleanup();resolve();});layer.once('error',()=>{cleanup();reject(new Error('Display failed'));});
            signal.addEventListener('abort',abort,{once:true});layer.addTo(map);
          });
          if(!active()||v!==viewVersion||version!==selectionVersion)throw new Error('Superseded');
          const isRadar=frame.mode==='radar';
          const crossingNow=shown&&(shown.mode==='radar')!==isRadar;
          const duration=showLayer(layer,url,crossingNow);
          if(coverage){
            const opacity=isRadar ? .38 : 0;
            coverage.layer.setOpacity(opacity);
            if(duration&&crossingNow)coverage.layer.getElement()?.animate([{opacity:isRadar ? 0 : .38},{opacity}],duration);
          }
          hatching.show(isRadar?null:image,crossingNow?duration:0);
          if(!shown&&requestedTime===null)setTime(frame.time);
          shown=frame;
        } catch(error){layer.remove();URL.revokeObjectURL(url);throw error;}
        panel.title=frame.reference?`ECCC forecast · Model run ${new Date(frame.reference).toLocaleString()}`:'RainViewer observed radar';
        updateStatus();
        startClock();
        panel.dataset.phase=frame.mode==='radar'?'observed':'forecast';
        if(first){first=false;panel.dataset.firstFrameMs=String(Math.round(performance.now()-started));}
        emit(frame);
      }catch(error){if(active()&&v===viewVersion&&version===selectionVersion){console.warn('Weather frame unavailable:',error.message);status.textContent=shown?'Keeping last image · Retry with Now':'Precipitation unavailable · Tap Now to retry';}}
      finally{if(version===selectionVersion)displaying=null;}
    }
    async function pump(){
      const v=viewVersion,p=++pumpVersion;
      // Keep radar independent. Two workers share the chronological forecast
      // queue so the next image can load while the first one is rendering.
      const future=frames.filter(f=>f.mode!=='radar');
      forecastLoading=future.length>0;
      const walk=async list=>{
        for(const frame of list){
          if(!active()||v!==viewVersion||p!==pumpVersion)return;
          try{
            await asset(frame,frame===future[0]?'auto':'low');
            // A failed latest observation must not strand the player.
            if(frame.mode==='radar'&&!shown&&!displaying&&playing&&v===viewVersion&&p===pumpVersion)await display(frame);
          }catch{if(!active()||v!==viewVersion)return;}
        }
      };
      const queue=future.values();
      const observations=walk(frames.filter(f=>f.mode==='radar'));
      await Promise.all([walk(queue),walk(queue)]);
      if(active()&&v===viewVersion&&p===pumpVersion){
        forecastLoading=false;
        if(future.length){
          const failed=!available.some(f=>f.mode!=='radar');
          if(failed!==forecastFailed){
            forecastFailed=failed;
            if(shown)updateStatus();
          }
        }
        startClock();
      }
      await observations;
    }

    async function loadForecast(){
      const selectedRange=range,localSession=session;
      forecastPending=true;forecastFailed=false;
      try {
        const result=await (forecastTask||=loader.forecast(range,session.signal));
        if(!active()||localSession!==session||selectedRange!==range)return;
        forecast=result;updateFrames();
        forecastFailed=!frames.some(f=>f.mode!=='radar');
        pump();if(requestedTime>nowTime)display(frameAt(frames,requestedTime));
      }catch{if(active()&&localSession===session&&selectedRange===range)forecastFailed=true;}
      finally{
        if(localSession===session&&selectedRange===range){
          forecastPending=false;
          startClock();
          if(shown&&!(requestedTime>nowTime&&!forecastFailed))updateStatus();
        }
      }
    }
    async function loadRadar(){
      const localSession=session,v=viewVersion,signal=viewController.signal;
      try {
        const result=await (radarTask||=loader.radar(session.signal));if(!active()||v!==viewVersion||localSession!==session)return;
        radar=result;
        updateFrames();
        const initial=shown||requestedTime!==null?frameAt(frames,playhead):radar.at(-1);
        await display(initial??radar.at(-1));
        pump();
        // Coverage is useful context, but never blocks the first radar frame.
        const localArea=area;
        if(loader.coverage&&!coverage)loader.coverage(radar.at(-1),localArea,signal).then(image=>{
          if(!active()||signal.aborted||v!==viewVersion)return;
          coverage?.layer.remove();if(coverage)URL.revokeObjectURL(coverage.url);
          const url=URL.createObjectURL(image.blob),layer=L.imageOverlay(url,image.bounds,{pane:'weather',opacity:shown?.mode==='radar'?.38:0,interactive:false}).addTo(map);
          coverage={url,layer};
        }).catch(()=>{});
      }catch{if(active()&&v===viewVersion&&localSession===session)status.textContent='Radar unavailable · Tap Now to retry';}
    }
    function startView(){
      if(!active())return;
      const next=radarArea(map);if(area?.key===next.key&&shown)return;
      viewController?.abort();viewController=new AbortController();
      if(coverage){coverage.layer.remove();URL.revokeObjectURL(coverage.url);coverage=null;}
      displaying=null;area=next;viewVersion++;selectionVersion++;pumpVersion++;
      stopClock();buffering=forecastLoading=false;available=[];ready.clear();pending.clear();
      loadRadar();
    }
    function armRefresh(){clearInterval(refresh);refresh=setInterval(()=>{if(active()){radarTask=forecastTask=null;loadRadar();loadForecast();}},5*MINUTE);}
    function disable(){
      stopClock();requestedTime=playhead=displaying=null;session?.abort();viewController?.abort();pumpVersion++;viewVersion++;selectionVersion++;clearTimeout(moveTimer);clearInterval(refresh);
      buffering=forecastLoading=false;available=[];ready.clear();pending.clear();shown=null;radarTask=forecastTask=null;
      while(layers.length)releaseLayer(layers.pop());
      coverage?.layer.remove();if(coverage)URL.revokeObjectURL(coverage.url);coverage=null;area=null;
      hatching.clear();closeInfo();emit();
    }
    button.addEventListener('click',()=>{
      enabled=!enabled;button.classList.toggle('active',enabled);button.setAttribute('aria-pressed',String(enabled));panel.hidden=!enabled;
      if(!enabled){disable();return;}
      session=new AbortController();started=performance.now();first=true;forecast=[];radar=[];
      readout.hidden=true;status.textContent='Loading radar…';stamp.textContent='Precipitation';
      panel.dataset.phase='observed';updateFrames();
      setPlaying(true);startView();loadForecast();
      armRefresh();
    });
    rangeButtons.forEach((button,i)=>button.addEventListener('click',()=>{
      range=i===0?1:12;rangeButtons.forEach((b,j)=>b.setAttribute('aria-pressed',String(i===j)));
      requestedTime=null;buffering=forecastLoading=false;forecast=[];forecastTask=null;
      updateFrames();
      setTime(radar.at(-1)?.time??nowTime);
      setPlaying(true);
      if(radar.length)display(radar.at(-1));
      loadForecast();pump();
    }));
    play.addEventListener('click',()=>{
      requestedTime=playing?playhead:null;
      setPlaying(!playing);
    });
    let dragPointer=null,seekKey=null;
    function seek(time){
      if(playing)setPlaying(false);
      setTime(time);
      requestedTime=playhead;
      if(requestedTime>nowTime&&forecastPending&&!forecast.length){
        selectionVersion++;
        displaying=null;seekKey=null;
        status.textContent='Loading forecast · Keeping last image';
        return;
      }
      // The handle tracks the finger continuously. Only change the map
      // when the nearest available observation or forecast changes.
      const frame=frameAt(frames,requestedTime);
      if(!frame){
        status.textContent=requestedTime>nowTime?'Forecast unavailable':'Radar unavailable';
        return;
      }
      if(dragPointer!==null&&seekKey===frame.key)return;
      seekKey=frame.key;
      display(frame);
    }
    function drag(event){
      if(event.pointerId!==dragPointer)return;
      const {left,width}=scrubber.getBoundingClientRect();
      const fraction=Math.max(0,Math.min(1,(event.clientX-left)/width));
      const start=Number(slider.min);
      seek(start+fraction*(Number(slider.max)-start));
    }
    scrubber.addEventListener('pointerdown',event=>{
      if(slider.disabled||event.button!==0||dragPointer!==null)return;
      event.preventDefault();
      dragPointer=event.pointerId;
      seekKey=null;
      scrubber.setPointerCapture(dragPointer);
      drag(event);
    });
    scrubber.addEventListener('pointermove',drag);
    function endDrag(event){
      if(event.pointerId===dragPointer)dragPointer=null;
    }
    scrubber.addEventListener('pointerup',endDrag);
    scrubber.addEventListener('pointercancel',endDrag);
    scrubber.addEventListener('lostpointercapture',endDrag);
    // Preserve native keyboard and assistive technology adjustments.
    slider.addEventListener('input',()=>seek(Number(slider.value)));
    el('weatherNow').addEventListener('click',()=>{
      setPlaying(false);
      requestedTime=null;
      updateFrames();
      setTime(nowTime);
      if(radar.length)display(radar.at(-1));
      else{radarTask=null;loadRadar();}
      if(forecastFailed){forecastTask=null;loadForecast();}
    });
    map.on('moveend resize',()=>{if(!active())return;clearTimeout(moveTimer);moveTimer=setTimeout(startView,180);closeInfo();});
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden){resumePlaying=playing;session?.abort();viewController?.abort();setPlaying(false);radarTask=forecastTask=null;pending.clear();}
      else if(enabled){session?.abort();session=new AbortController();area=null;startView();loadForecast();setPlaying(resumePlaying);}
    });
    window.addEventListener('pagehide',()=>{if(enabled){resumePlaying=playing;disable();}});
    window.addEventListener('pageshow',event=>{if(event.persisted&&enabled){session?.abort();session=new AbortController();startView();loadForecast();setPlaying(resumePlaying);armRefresh();}});
    window.addEventListener('online',()=>{if(active()){radarTask=forecastTask=null;loadRadar();loadForecast();}});
    updatePlay();
  }
  return {init,weatherFetch,forecastHatching,Store,parseCapabilities,timesFromDimension,buildFrames,viewport,imageURL,capabilitiesURL,parseRadarManifest,radarArea,timeline,nearestFrame};
})();
if(typeof module!=='undefined')module.exports=TripWeather;
