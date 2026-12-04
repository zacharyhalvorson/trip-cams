/* ECCC GeoMet: request only the visible viewport and the selected time.
   No bulk tile/frame downloads; cameras retain their own cache and bandwidth. */
const TripWeather = (() => {
  const ENDPOINT = 'https://geo.weather.gc.ca/geomet';
  const CACHE = 'tripcams-weather-v1';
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
    // The relay shares GeoMet's six-minute responses across clients and avoids
    // cross-origin stalls seen in Safari/Chromium. Never retry rate limits.
    try {
      const response = await fetch(`${PROXY}?url=${encodeURIComponent(url)}`, options);
      if (response.ok || response.status === 429 || response.status === 503 || options.signal.aborted) return response;
    } catch (error) { if (options.signal.aborted) throw error; }
    return fetch(url, options);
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
    const scale = Math.min(1, (slow ? 512 : 1024) / Math.max(size.x, size.y));
    return { bbox: [...sw, ...ne].map(n => n.toFixed(1)).join(','),
      width: Math.max(1, Math.round(size.x * scale)), height: Math.max(1, Math.round(size.y * scale)),
      bounds: [[south, west + shift], [north, east + shift]] };
  }

  function imageURL(frame, area, coverage = false) {
    const config = MODES[frame.mode || 'radar'];
    if (coverage && !config.coverage) throw new Error('No coverage layer for this mode');
    const params = new URLSearchParams({ service: 'WMS', version: '1.3.0', request: 'GetMap',
      layers: coverage ? config.coverage : config.layer, styles: coverage ? config.coverageStyle : config.style,
      crs: 'EPSG:3857', format: 'image/png', transparent: 'true',
      width: area.width, height: area.height, bbox: area.bbox,
      TIME: new Date(coverage ? (frame.coverageTime ?? frame.time) : frame.time).toISOString().replace('.000Z', 'Z') });
    if (!coverage && frame.reference) params.set('DIM_REFERENCE_TIME', frame.reference);
    return `${ENDPOINT}?${params}`;
  }

  class Store {
    constructor(fetcher = weatherFetch, storage = globalThis.caches) {
      this.fetcher = fetcher; this.storage = storage; this.queue = Promise.resolve(); this.retryAt = 0; this.sizes = new Map();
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
            const images = (await cache.keys()).filter(key => !String(key.url || key).includes('GetCapabilities'));
            for (const key of images.slice(0, Math.max(1, Math.ceil(images.length / 2)))) await cache.delete(key);
            await cache.put(url, entry);
          }
          this.sizes.set(url, bytes || 1500000);
          const keys = await cache.keys();
          // Reserve the small capabilities documents: without them a cached
          // animation cannot be reopened after losing service or restarting.
          const images = keys.filter(key => !String(key.url || key).includes('GetCapabilities'));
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
    async request(url, signal, metadata = false, layer = '') {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      const saved = await this.match(url);
      const read = async response => {
        if (metadata) return parseCapabilities(await response.text(), layer);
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
      if (saved && (offline || Date.now() < this.retryAt || !metadata || Date.now() - Number(saved.headers.get('x-tripcams-weather-saved')) < 6 * MINUTE)) {
        try { return { data: await read(saved.clone()), saved: true }; } catch { /* retry corrupt entries */ }
      }
      if (offline) throw new Error('Weather unavailable offline');
      if (Date.now() < this.retryAt) throw new Error('Weather service busy; retry shortly');
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) controller.abort();
      const timer = setTimeout(abort, metadata ? 18000 : 12000);
      try {
        const response = await this.fetcher(url, { signal: controller.signal, credentials: 'omit', priority: 'low' });
        if (response.status === 429 || response.status === 503) {
          const retry = response.headers.get('Retry-After');
          const delay = /^\d+$/.test(retry || '') ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
          this.retryAt = Date.now() + Math.max(MINUTE, Math.min(30 * MINUTE, delay || MINUTE));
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

  function init(map) {
    const button = document.getElementById('weatherToggle');
    const panel = document.getElementById('weatherPanel');
    const slider = document.getElementById('weatherTime');
    const stamp = document.getElementById('weatherStamp');
    const status = document.getElementById('weatherStatus');
    const play = document.getElementById('weatherPlay');
    const latest = document.getElementById('weatherNow');
    const modeButtons = ['radar', 'hour', 'model'].map(mode => document.getElementById(`weatherMode-${mode}`));
    const legend = document.getElementById('weatherLegend');
    const credit = document.getElementById('weatherCredit');
    const rangeStart = document.getElementById('weatherRangeStart');
    const rangeEnd = document.getElementById('weatherRangeEnd');
    const store = new Store();
    const pane = map.createPane('weather');
    pane.style.zIndex = '350'; pane.style.pointerEvents = 'none';
    let enabled = false, frames = [], index = 0, shown = null, overlays = [], objectURLs = [];
    let request = null, generation = 0, debounce = null, playback = null, refresh = null, metadataAt = 0;
    let playing = false, followLatest = true, mode = 'radar';
    const slow = () => navigator.connection?.saveData || /(^|-)2g$/.test(navigator.connection?.effectiveType || '');
    const active = () => enabled && !document.hidden;
    const timeLabel = time => new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const frameLabel = frame => {
      const date = new Date(frame.time), today = new Date();
      const day = date.toDateString() === today.toDateString() ? '' : `${date.toLocaleDateString([], { weekday: 'short' })} `;
      return `${frame.mode === 'radar' ? 'Radar' : frame.mode === 'hour' ? 'Projected radar' : 'Model forecast'} · ${day}${timeLabel(frame.time)}`;
    };
    const ageLabel = frame => {
      const minutes = Math.max(0, Math.round((Date.now() - frame.time) / MINUTE));
      if (frame.mode === 'radar') return minutes < 1 ? 'Just updated' : `${minutes} min ago`;
      const issued = new Date(frame.reference).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
      return frame.mode === 'hour' ? `Projected from ${issued}` : `Model run ${issued} · Blank areas may lack data`;
    };
    const radarLegend = legend.innerHTML;
    function showLegend(frame) {
      if (frame.mode === 'radar') legend.innerHTML = radarLegend;
      else legend.innerHTML = `<span>Rain-equivalent intensity</span><span class="weather-intensity weather-intensity-${frame.mode}"></span><span>Light → Heavy</span>`;
      credit.textContent = `ECCC / MSC · ${frame.mode === 'radar' ? 'Estimated precipitation type' : frame.mode === 'hour' ? 'Experimental radar extrapolation' : 'HRDPS model forecast'}`;
      credit.href = frame.mode === 'model'
        ? 'https://eccc-msc.github.io/open-data/msc-data/nwp_hrdps/readme_hrdps_en/'
        : 'https://eccc-msc.github.io/open-data/msc-data/obs_radar/readme_radar_geomet_en/';
    }
    function pause() {
      playing = false; clearTimeout(playback); play.textContent = '▶'; play.setAttribute('aria-label', mode === 'radar' ? 'Play radar' : 'Play forecast'); play.setAttribute('aria-pressed', 'false');
      status.setAttribute('aria-live', 'polite');
    }
    function cancel() { generation++; request?.abort(); request = null; clearTimeout(debounce); }
    function setIndex(value) {
      index = Math.max(0, Math.min(frames.length - 1, value));
      slider.value = String(index);
      const frame = frames[index];
      if (frame) slider.setAttribute('aria-valuetext', frameLabel(frame));
    }
    async function metadata(signal, version) {
      // Discover both layers so a newly published radar frame cannot be
      // requested with a coverage mask that is still one cycle behind.
      const config = MODES[mode];
      const [primary, coverage] = await Promise.all([
        store.request(capabilitiesURL(config.layer), signal, true, config.layer),
        config.coverage ? store.request(capabilitiesURL(config.coverage), signal, true, config.coverage) : null,
      ]);
      if (signal.aborted || generation !== version) throw new DOMException('Cancelled', 'AbortError');
      const now = Date.now();
      const selected = frames[index]?.time;
      frames = buildFrames(mode, primary.data, coverage?.data, now);
      slider.max = String(frames.length - 1); slider.disabled = false; play.disabled = frames.length < 2;
      slider.setAttribute('aria-label', mode === 'radar' ? 'Radar time' : 'Forecast time');
      setIndex(followLatest ? (mode === 'radar' ? frames.length - 1 : 0) : Math.max(0, frames.findIndex(f => f.time >= selected)));
      rangeStart.textContent = timeLabel(frames[0].time);
      rangeEnd.textContent = mode === 'radar' ? 'Latest' : timeLabel(frames.at(-1).time);
      metadataAt = now;
    }
    async function draw() {
      if (!active()) return;
      cancel(); const version = generation;
      const controller = request = new AbortController();
      status.textContent = shown ? 'Updating… previous image retained' : `Loading ${mode === 'radar' ? 'radar' : 'forecast'}…`;
      try {
        if (!frames.length || Date.now() - metadataAt >= 6 * MINUTE) await metadata(controller.signal, version);
        if (!active() || generation !== version) return;
        const frame = frames[index], area = viewport(map, slow());
        if (frame.extent?.every(Number.isFinite)) {
          const [west, south, east, north] = frame.extent;
          if (area.bounds[1][0] < south || area.bounds[0][0] > north || area.bounds[1][1] < west || area.bounds[0][1] > east) throw new Error('Outside forecast coverage');
        }
        const results = await Promise.all((MODES[frame.mode].coverage ? [false, true] : [false]).map(coverage => store.request(imageURL(frame, area, coverage), controller.signal)));
        if (!active() || generation !== version) return;
        const nextURLs = results.map(result => URL.createObjectURL(result.data));
        const nextLayers = nextURLs.map(url => L.imageOverlay(url, area.bounds, { pane: 'weather', opacity: 0, interactive: false }));
        try {
          await Promise.all(nextLayers.map(next => new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Weather image could not display')), 5000);
            const abort = () => { cleanup(); reject(new DOMException('Cancelled', 'AbortError')); };
            const cleanup = () => { clearTimeout(timeout); controller.signal.removeEventListener('abort', abort); };
            next.once('load', () => { cleanup(); resolve(); });
            next.once('error', () => { cleanup(); reject(new Error('Weather image could not display')); });
            controller.signal.addEventListener('abort', abort, { once: true });
            next.addTo(map);
          })));
          if (!active() || generation !== version) throw new DOMException('Cancelled', 'AbortError');
          overlays.forEach(layer => layer.remove()); objectURLs.forEach(url => URL.revokeObjectURL(url));
          overlays = nextLayers; objectURLs = nextURLs;
          nextLayers[0].setOpacity(0.7); nextLayers[1]?.setOpacity(0.4); shown = frame;
        } catch (error) { controller.abort(); nextLayers.forEach(layer => layer.remove()); nextURLs.forEach(url => URL.revokeObjectURL(url)); throw error; }
        stamp.textContent = frameLabel(frame);
        showLegend(frame);
        status.textContent = `${ageLabel(frame)}${results.some(result => result.saved) ? ' · Saved image' : ''}${MODES[frame.mode].coverage ? ' · Hatched: no radar coverage' : ''}`;
      } catch (error) {
        if (!active() || generation !== version) return;
        controller.abort(); // stop the other half of a failed paired request
        console.warn('Weather unavailable:', error.message);
        pause();
        status.textContent = shown ? `Couldn’t update · Showing ${frameLabel(shown)} · Tap Now to retry` : `${error.message === 'Outside forecast coverage' ? 'Outside forecast coverage' : mode === 'radar' ? 'Radar unavailable' : 'Forecast unavailable'} · Tap mode to retry`;
      } finally {
        if (generation === version) {
          request = null;
          if (playing && active()) playback = setTimeout(() => {
            followLatest = false; setIndex((index + 1) % frames.length); draw();
          }, slow() ? 3000 : 1800);
        }
      }
    }
    function schedule() {
      if (!active()) return;
      cancel(); pause(); debounce = setTimeout(draw, 450);
    }
    function stop() {
      cancel(); pause(); clearInterval(refresh);
      overlays.forEach(layer => layer.remove()); overlays = []; shown = null;
      objectURLs.forEach(url => URL.revokeObjectURL(url)); objectURLs = [];
    }
    function setMode(value) {
      if (!MODES[value]) return;
      cancel(); pause(); mode = value; followLatest = true; frames = []; metadataAt = 0;
      modeButtons.forEach((button, i) => button.setAttribute('aria-pressed', String(['radar', 'hour', 'model'][i] === mode)));
      slider.disabled = true; play.disabled = true; pause(); draw();
    }
    modeButtons.forEach((button, i) => button.addEventListener('click', () => setMode(['radar', 'hour', 'model'][i])));
    button.addEventListener('click', () => {
      enabled = !enabled; button.classList.toggle('active', enabled);
      button.setAttribute('aria-pressed', String(enabled)); panel.hidden = !enabled;
      if (!enabled) { stop(); return; }
      draw(); refresh = setInterval(() => { if (active() && !request && !playing && followLatest) draw(); }, 6 * MINUTE);
    });
    slider.addEventListener('input', () => { pause(); followLatest = false; setIndex(Number(slider.value)); schedule(); });
    play.addEventListener('click', () => {
      if (playing) { pause(); return; }
      if (!frames.length) return;
      playing = true; followLatest = false; play.textContent = 'Ⅱ'; play.setAttribute('aria-label', mode === 'radar' ? 'Pause radar' : 'Pause forecast'); play.setAttribute('aria-pressed', 'true');
      status.setAttribute('aria-live', 'off');
      setIndex(index === frames.length - 1 ? 0 : index); draw();
    });
    latest.addEventListener('click', () => setMode('radar'));
    map.on('movestart zoomstart', () => { if (enabled) { cancel(); pause(); } });
    map.on('moveend resize', schedule);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { cancel(); pause(); }
      else if (enabled) draw();
    });
    window.addEventListener('pagehide', () => { cancel(); pause(); });
    window.addEventListener('online', () => { if (active()) draw(); });
  }
  return { init, timesFromDimension, parseCapabilities, buildFrames, viewport, imageURL, capabilitiesURL, Store };
})();
if (typeof module !== 'undefined') module.exports = TripWeather;
