import WeatherPalette from '../../js/weather-palette.js';
/**
 * CORS Proxy for Trip Cams
 *
 * Proxies requests to government camera APIs that don't support CORS.
 * Restricted to known camera API domains for security.
 *
 * Routes:
 *   GET /?url=<encoded-url>        Generic proxy (preferred form)
 *   GET /?<url>                    Generic proxy (legacy form; Cloudflare may
 *                                  decode percent-encoding in this form, so
 *                                  query strings are re-encoded before fetch)
 *   GET /ibi/cameras?host=<host>   IBI 511 cameras via the site's keyless
 *                                  list endpoint, returned in the /api/v2
 *                                  shape so existing normalizers work
 *   GET /ibi/events?host=<host>    IBI 511 incidents, same idea
 *
 * The IBI 511 public API (/api/v2/get/*) now requires a per-site API key.
 * The sites' own list endpoints (/List/GetData/*) are keyless but paged at
 * 100 rows and have no CORS, so the aggregation lives here.
 *
 * Deploy: cd cors-proxy && npx wrangler deploy
 */

const IBI_HOSTS = [
  // Canada
  '511.alberta.ca', 'hotline.gov.sk.ca', 'www.manitoba511.ca', '511on.ca',
  '511.gnb.ca', '511.novascotia.ca', '511.gov.pe.ca', '511nl.ca', '511yukon.ca',
  // US
  '511ny.org', '511nj.org', '511pa.com', 'ctroads.com', '511ga.org', 'fl511.com',
  '511sc.org', '511wi.gov', '511la.org', '511mn.org', '511ia.org', '511.nebraska.gov',
  'az511.com', 'www.cotrip.org', 'nmroads.com', 'www.511mt.net', '511.idaho.gov',
  '511.alaska.gov', 'udottraffic.utah.gov', 'nvroads.com', 'mass511.com', '511in.org',
  'www.gettingaroundillinois.com', 'wv511.org', 'www.newengland511.org', 'www.sd511.org',
  'kandrive.gov', 'oktraffic.org', 'www.511virginia.org', 'drivenc.gov', 'smartway.tn.gov',
  'traveler.modot.org', 'mi511.org', 'algotraffic.com', 'mdottraffic.com',
  'idrivearkansas.com', 'drivetexas.org',
];

const ALLOWED_HOSTS = new Set([
  ...IBI_HOSTS,
  // Canada: Other
  'www.drivebc.ca',
  'images.drivebc.ca',
  'ws.mapserver.transports.gouv.qc.ca',
  // US: Custom
  'data.wsdot.wa.gov',
  'www.wsdot.wa.gov',
  'gis.odot.state.or.us',
  'tripcheck.com',
  'chart.maryland.gov',
  'publicapi.ohgo.com',
  'cwwp2.dot.ca.gov',
  'travelfiles.dot.nd.gov',
  'wyoroad.info',
  'www.wyoroad.info',
  'map.wyoroad.info',
  'kygisserver.ky.gov',
  'firstmaptest.delaware.gov',
  'enterprise.firstmaptest.delaware.gov',
  // Geocoding
  'photon.komoot.io',
  'geo.weather.gc.ca',
]);

// Origins allowed to use this proxy
const ALLOWED_ORIGINS = [
  /^https?:\/\/localhost(:\d+)?$/,
  /^https?:\/\/127\.0\.0\.1(:\d+)?$/,
  /^https?:\/\/\[::1\](:\d+)?$/,
  /^https:\/\/(www\.)?tripcams\.pizza$/,
  /^https:\/\/.*\.vercel\.app$/,
  /^https:\/\/.*\.github\.io$/,
];

const UPSTREAM_HEADERS = {
  'User-Agent': 'RoadTripCameras/1.0',
  'Accept': 'application/json, text/plain, */*',
};

// Cache upstream responses briefly at Cloudflare's edge so a burst of
// clients doesn't hammer the DOT sites.
const UPSTREAM_CF = { cacheTtl: 60, cacheEverything: true };

const IBI_PAGE_SIZE = 100;   // List/GetData/* returns HTTP 500 above 100
const IBI_SMALL_PAGE = 50;   // fallback when a site 500s on 100-row pages
const IBI_MAX_PAGES = 45;    // keep under the 50-subrequest limit (Utah ~2100 cameras)

// Some IBI sites (Alberta) return HTTP 500 when asked to gzip a ~140KB list
// page. Cloudflare's fetch requests compression by default, so ask for
// identity on list calls; `cf` keeps a short edge cache so bursts of clients
// don't hammer the DOT site.
const IBI_LIST_HEADERS = { ...UPSTREAM_HEADERS, 'Accept-Encoding': 'identity' };

function isOriginAllowed(origin) {
  if (!origin) return true; // non-browser requests (curl, etc.)
  return ALLOWED_ORIGINS.some(pattern => pattern.test(origin));
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function jsonResponse(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin), ...extra },
  });
}

const pendingAggregates = new Map();

export default {
  async fetch(request, _env, ctx) {
    const origin = request.headers.get('Origin');

    if (!isOriginAllowed(origin)) return jsonResponse({ error: 'Origin not allowed' }, 403, origin);

    // Handle CORS preflight. Chrome's Private Network Access check adds a
    // preflight when a page talks to a local address (e.g. `wrangler dev`).
    if (request.method === 'OPTIONS') {
      const headers = corsHeaders(origin);
      if (request.headers.get('Access-Control-Request-Private-Network') === 'true') {
        headers['Access-Control-Allow-Private-Network'] = 'true';
      }
      return new Response(null, { headers });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'Method not allowed' }, 405, origin);
    }

    if (!isOriginAllowed(origin)) {
      return jsonResponse({ error: 'Origin not allowed' }, 403, origin);
    }

    const url = new URL(request.url);

    if (url.pathname === '/ibi/cameras' || url.pathname === '/ibi/events') {
      const host = url.searchParams.get('host') || '';
      if (!IBI_HOSTS.includes(host)) {
        return jsonResponse({ error: `Host not allowed: ${host}` }, 403, origin);
      }
      try {
        const key = `${url.pathname}:${host}`;
        let pending = pendingAggregates.get(key);
        if (!pending) {
          pending = (url.pathname === '/ibi/cameras' ? ibiCameras(host) : ibiEvents(host))
            .finally(() => pendingAggregates.delete(key));
          pendingAggregates.set(key, pending);
        }
        const data = await pending;
        return jsonResponse(data, 200, origin, { 'Cache-Control': 'public, max-age=60' });
      } catch (err) {
        return jsonResponse({ error: `IBI fetch failed: ${err.message}` }, 502, origin);
      }
    }

    return proxy(request, url, origin, ctx);
  },
};

// ── Generic proxy ──────────────────────────────────────────────

function resolveTarget(url) {
  // Preferred: ?url=<encoded>. searchParams decoding is unaffected by any
  // normalization Cloudflare applies to the raw request URL.
  const encoded = url.searchParams.get('url');
  if (encoded) return encoded;
  // Legacy: everything after the first '?'
  return url.search.slice(1);
}

// Rebuild the query string with consistent percent-encoding. Cloudflare may
// decode %7B/%22 etc. in the incoming URL, and some upstreams (ASP.NET on the
// IBI sites) return 500 for raw braces/quotes.
function reencode(target) {
  const t = new URL(target);
  if (!t.search) return t.toString();
  const params = new URLSearchParams(t.search);
  return `${t.origin}${t.pathname}?${params.toString()}`;
}

// GeoMet accepts one layer per request. Constrain the public weather relay to
// the small metadata/viewport requests the app actually displays.
const WEATHER_LAYERS = new Map([
  ['RADAR_1KM_RRAI', 'Radar-Rain_8colors'],
  ['Radar_1km_SfcPrecipType', 'SfcPrecipType_Dis'],
  ['Radar-Coverage_SfcPrecipType-Inverted', 'Radar-Coverage_Inv-HatchFill'],
  ['Radar_1km_RainPrecipRate-Extrapolation', 'Radar-Rain_8colors'],
  ['RADAR_COVERAGE_RRAI.INV', 'Radar-Coverage_Inv-HatchFill'],
  ['HRDPS.CONTINENTAL_RT', 'PRECIPPRTMMH'],
]);
function validWeatherTarget(target) {
  if (target.protocol !== 'https:' || target.pathname !== '/geomet' || target.username || target.password || target.port) return false;
  const p = target.searchParams;
  const allowed = new Set(['service', 'version', 'request', 'layer', 'layers', 'styles', 'crs', 'format', 'transparent', 'width', 'height', 'bbox', 'TIME', 'DIM_REFERENCE_TIME']);
  if ([...p.keys()].some(k => !allowed.has(k) || p.getAll(k).length !== 1)) return false;
  if (p.get('service') !== 'WMS' || p.get('version') !== '1.3.0') return false;
  if (p.get('request') === 'GetCapabilities') return p.size === 4 && WEATHER_LAYERS.has(p.get('layer'));
  if (p.get('request') !== 'GetMap' || p.has('layer') || !WEATHER_LAYERS.has(p.get('layers'))) return false;
  const custom = p.get('styles') === 'tripcams-precip-v2' && ['RADAR_1KM_RRAI','Radar_1km_RainPrecipRate-Extrapolation','HRDPS.CONTINENTAL_RT'].includes(p.get('layers'));
  if ((!custom && p.get('styles') !== WEATHER_LAYERS.get(p.get('layers'))) || p.get('crs') !== 'EPSG:3857' || p.get('format') !== 'image/png' || p.get('transparent') !== 'true') return false;
  if (![p.get('width'), p.get('height')].every(n => /^\d{1,4}$/.test(n || '') && Number(n) > 0 && Number(n) <= 1024)) return false;
  const bbox = (p.get('bbox') || '').split(',').map(Number);
  if (bbox.length !== 4 || !bbox.every(n => Number.isFinite(n) && Math.abs(n) <= 20037509) || bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) return false;
  const validTime = value => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value || '') && Number.isFinite(Date.parse(value));
  const forecast = ['Radar_1km_RainPrecipRate-Extrapolation', 'HRDPS.CONTINENTAL_RT'].includes(p.get('layers'));
  return validTime(p.get('TIME')) && (forecast ? validTime(p.get('DIM_REFERENCE_TIME')) : !p.has('DIM_REFERENCE_TIME'));
}

async function proxy(request, url, origin, ctx) {
  const targetUrl = resolveTarget(url);
  if (!targetUrl) {
    return jsonResponse({ error: 'Usage: ?url=<encoded-url>' }, 400, origin);
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return jsonResponse({ error: 'Invalid URL' }, 400, origin);
  }

  if (parsedTarget.protocol !== 'https:' && parsedTarget.protocol !== 'http:') {
    return jsonResponse({ error: 'Invalid URL' }, 400, origin);
  }

  if (!ALLOWED_HOSTS.has(parsedTarget.hostname)) {
    return jsonResponse({ error: `Host not allowed: ${parsedTarget.hostname}` }, 403, origin);
  }
  const weather = parsedTarget.hostname === 'geo.weather.gc.ca';
  if (weather && !validWeatherTarget(parsedTarget)) return jsonResponse({ error: 'Invalid weather request' }, 400, origin);

  // Cache only validated public payloads, before attaching caller-specific
  // CORS headers. Immutable time/run/area keys are shared across devices.
  const cacheKey = new Request(new URL('/weather-cache/v2?url=' + encodeURIComponent(reencode(targetUrl)), request.url));
  let edge = null;
  if (weather && request.method === 'GET') {
    try {
      edge = globalThis.caches?.default;
      const hit = await edge?.match(cacheKey);
      if (hit) {
        const headers = new Headers(hit.headers);
        for (const [key,value] of Object.entries(corsHeaders(origin))) headers.set(key,value);
        headers.set('X-Tripcams-Weather-Cache','hit');
        return new Response(hit.body,{status:hit.status,headers});
      }
    } catch { /* Edge cache is optional. */ }
  }

  try {
    const controller = new AbortController();
    // Cold GeoMet viewport rendering can take longer than camera JSON. Keep
    // the camera deadline short without cutting every cold radar render off.
    const timer = setTimeout(() => controller.abort(), weather ? (parsedTarget.searchParams.get('request')==='GetMap'?40000:18000) : 8000);
    let proxyResponse, body;
    try {
      const upstream = new URL(reencode(targetUrl));
      if (weather && upstream.searchParams.get('styles') === 'tripcams-precip-v2') {
        upstream.searchParams.set('styles','');
        upstream.searchParams.set('SLD_BODY',WeatherPalette.sld(upstream.searchParams.get('layers')));
      }
      proxyResponse = await fetch(upstream.href, {
        method: request.method,
        headers: UPSTREAM_HEADERS,
        redirect: 'follow',
        signal: controller.signal,
        // GeoMet reports some image errors as HTTP 200 XML. Share small
        // capabilities at the edge; the client caches only validated PNGs.
        ...(weather ? { cf: { cacheEverything: true, cacheTtlByStatus: {
          '200-299': parsedTarget.searchParams.get('request') === 'GetCapabilities' ? 360 : 0,
          '400-599': 0,
        } } } : {}),
      });
      if(request.method==='HEAD')body=null;
      else if(weather){
        const limit=parsedTarget.searchParams.get('request')==='GetMap'?1500000:150000;
        const reader=proxyResponse.body?.getReader(),chunks=[];let size=0;
        if(reader){while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit){await reader.cancel();throw new Error('Weather response exceeds size limit');}chunks.push(value);}}
        const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}body=bytes.buffer;
      }else body=await proxyResponse.arrayBuffer();
    } finally { clearTimeout(timer); }

    const headers = new Headers(proxyResponse.headers);
    if (weather && edge && proxyResponse.ok && body) {
      const bytes = new Uint8Array(body);
      const image = parsedTarget.searchParams.get('request') === 'GetMap';
      const valid = image ? headers.get('Content-Type')?.startsWith('image/png') && bytes.length <= 1500000 && [137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v)
        : bytes.length <= 150000 && new TextDecoder().decode(bytes).includes('<WMS_Capabilities');
      if (valid) {
        const cachedHeaders = new Headers(headers);
        cachedHeaders.delete('Set-Cookie'); cachedHeaders.delete('Vary');
        cachedHeaders.set('Cache-Control',`public, max-age=${image ? 86400 : 180}`);
        const save = edge.put(cacheKey,new Response(body.slice(0),{headers:cachedHeaders})).catch(()=>{});
        if (ctx) ctx.waitUntil(save); else await save;
      }
    }
    for (const [key, value] of Object.entries(corsHeaders(origin))) {
      headers.set(key, value);
    }
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (weather) {
      headers.set('Access-Control-Expose-Headers', 'Retry-After');
      if (parsedTarget.searchParams.get('request') === 'GetMap' && !headers.get('Content-Type')?.startsWith('image/png')) headers.set('Cache-Control', 'no-store');
    }

    return new Response(body, {
      status: proxyResponse.status,
      headers,
    });
  } catch (err) {
    return jsonResponse({ error: `Fetch failed: ${err.message}` }, 502, origin);
  }
}

// ── IBI 511 keyless aggregation ────────────────────────────────

async function fetchJSON(url, headers = UPSTREAM_HEADERS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(url, { headers, cf: UPSTREAM_CF, signal: controller.signal });
    if (!resp.ok) throw new Error(`upstream HTTP ${resp.status} for ${new URL(url).pathname}`);
    return await resp.json();
  } finally { clearTimeout(timer); }
}

// Fetch every page of /List/GetData/<kind> (DataTables-style paging).
async function ibiList(host, kind) {
  const page = (start, length) => {
    const query = encodeURIComponent(JSON.stringify({ columns: [], start, length }));
    return fetchJSON(`https://${host}/List/GetData/${kind}?query=${query}&lang=en-US`, IBI_LIST_HEADERS);
  };

  // Probe with the big page size; if the site chokes on it, use smaller pages.
  let size = IBI_PAGE_SIZE;
  let first;
  try {
    first = await page(0, size);
  } catch (err) {
    console.warn(`[ibi] ${host} ${kind}: ${size}-row page failed (${err.message}); retrying with ${IBI_SMALL_PAGE}`);
    size = IBI_SMALL_PAGE;
    first = await page(0, size);
  }
  if (!Array.isArray(first.data) || !Number.isFinite(Number(first.recordsTotal))) throw new Error('Invalid camera list');
  const total = Number(first.recordsTotal);
  const rows = first.data;
  if (total > size * IBI_MAX_PAGES) throw new Error('Camera list exceeds pagination limit');

  const starts = [];
  for (let s = size; s < total && starts.length < IBI_MAX_PAGES - 1; s += size) {
    starts.push(s);
  }
  const rest = new Array(starts.length);
  let next = 0;
  async function worker() {
    while (next < starts.length) {
      const index = next++;
      const result = await page(starts[index], size);
      if (!Array.isArray(result.data) || result.data.length < Math.min(size, total - starts[index])) {
        throw new Error(`Incomplete camera page at ${starts[index]}`);
      }
      rest[index] = result.data;
    }
  }
  // Bound fan-out and fail an incomplete snapshot instead of caching it as a
  // full catalog (which would make cameras disappear until the next refresh).
  await Promise.all(Array.from({ length: Math.min(6, starts.length) }, worker));
  const complete = rows.concat(...rest);
  if (complete.length !== total) throw new Error('Incomplete camera list');
  return complete;
}

// /map/mapIcons/<layer> → Map of itemId → [lat, lon]
async function ibiIconLocations(host, layer) {
  const locations = new Map();
  try {
    const data = await fetchJSON(`https://${host}/map/mapIcons/${layer}`);
    for (const item of data?.item2 || []) {
      if (Array.isArray(item.location) && item.location.length >= 2) {
        locations.set(String(item.itemId), item.location);
      }
    }
  } catch { /* layer may not exist on this site */ }
  return locations;
}

// "POINT (-114.223475 51.106617)" → { lat, lon }
function parseWKTPoint(wkt) {
  const m = /POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i.exec(wkt || '');
  if (!m) return null;
  return { lon: parseFloat(m[1]), lat: parseFloat(m[2]) };
}

function looksLikeDirection(s) {
  return /^(looking\s+|facing\s+)?(north|south|east|west|[nsew]|[ns][ew]|(north|south)(east|west))(\s*bound)?$/i
    .test(String(s || '').trim());
}

function absoluteUrl(host, path) {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return `https://${host}${path.startsWith('/') ? '' : '/'}${path}`;
}

// Camera sites → /api/v2/get/cameras shape:
// { Id, Source, Roadway, Direction, Location, Latitude, Longitude, Views: [{ Id, Url, Status, Description }] }
async function ibiCameras(host) {
  const rows = await ibiList(host, 'Cameras');
  const out = [];
  for (const row of rows) {
    if (row.visible === false) continue;
    const point = parseWKTPoint(row.latLng?.geography?.wellKnownText);
    if (!point) continue;
    const images = Array.isArray(row.images) ? row.images : [];
    const views = images
      .filter(img => !img.disabled && !img.blocked && img.imageUrl)
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0))
      .map(img => ({
        Id: img.id,
        Url: absoluteUrl(host, img.imageUrl),
        Status: 'Enabled',
        // The client shows a view's Description as its direction; sites use this
        // field for camera codes ("C134") as often as directions, so only keep
        // values that read like a direction.
        Description: looksLikeDirection(img.description) ? img.description : '',
      }));
    out.push({
      Id: row.id,
      Source: row.source || '',
      Roadway: row.roadway || '',
      Direction: row.direction && row.direction !== 'Unknown' ? row.direction : '',
      Location: row.location || row.nickname || '',
      Latitude: point.lat,
      Longitude: point.lon,
      Views: views,
    });
  }
  return out;
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// "trafficAdvisory" → "Traffic Advisory"
function humanize(camel) {
  return String(camel || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, c => c.toUpperCase());
}

// Incidents → /api/v2/get/event shape (fields the client's 'ibi' mapping reads):
// { Id, Latitude, Longitude, Headline, EventType, Description, Severity, RoadwayName, StartDate, LastUpdated }
async function ibiEvents(host) {
  const [rows, incidentLocs, closureLocs] = await Promise.all([
    ibiList(host, 'Incidents'),
    ibiIconLocations(host, 'Incidents'),
    ibiIconLocations(host, 'Closures'),
  ]);
  const out = [];
  for (const row of rows) {
    if (row.showOnMap === false) continue;
    const id = String(row.id);
    const loc = incidentLocs.get(id) || closureLocs.get(id);
    if (!loc) continue;
    const description = stripHtml(row.description);
    const type = row.isFullClosure ? 'Road Closed' : humanize(row.eventSubType) || 'Incident';
    out.push({
      Id: row.id,
      Latitude: loc[0],
      Longitude: loc[1],
      Headline: row.roadwayName ? `${type} on ${row.roadwayName}` : type,
      EventType: type,
      Description: description,
      Severity: row.severity && row.severity !== 'None' ? row.severity : '',
      RoadwayName: row.roadwayName || '',
      Direction: row.direction || '',
      StartDate: row.startDate || null,
      LastUpdated: row.lastUpdated || null,
      IsFullClosure: !!row.isFullClosure,
    });
  }
  return out;
}
