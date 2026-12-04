/* Canvas vector basemap: local app fonts, no WebGL or remote font downloads. */
globalThis.TripBasemap = (() => {
  const SOURCE_KEY = 'tripcams_vector_source_v1';
  const SOURCE_CHECKED_KEY = 'tripcams_vector_source_checked_v1';
  const SOURCE_METADATA = 'https://tiles.openfreemap.org/planet';
  // First-use/offline fallback, refreshed from official metadata on each visit.
  const FALLBACK_URL = 'https://tiles.openfreemap.org/planet/20261122_124456_pt/{z}/{x}/{y}.pbf';
  const ATTR = '<a href="https://openfreemap.org/">OpenFreeMap</a> &copy; <a href="https://openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
  const IMAGERY_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

  function validSource(url) {
    return typeof url === 'string' && /^https:\/\/tiles\.openfreemap\.org\/planet\/[\w-]+\/\{z\}\/\{x\}\/\{y\}\.pbf$/.test(url);
  }

  async function sourceURL() {
    let saved, checked = 0;
    try { saved = localStorage.getItem(SOURCE_KEY); checked = Number(localStorage.getItem(SOURCE_CHECKED_KEY)); } catch { /* optional storage */ }
    const fallback = validSource(saved) ? saved : FALLBACK_URL;
    if (navigator.onLine === false) return fallback;
    const age = Date.now() - checked;
    if (validSource(saved) && age >= 0 && age < 24 * 60 * 60 * 1000) return saved;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    const refresh = (async () => {
      try {
        const response = await fetch(SOURCE_METADATA, { signal: controller.signal });
        if (!response.ok) throw new Error('Map metadata unavailable');
        const metadata = await response.json();
        const url = metadata.tiles?.[0];
        if (!validSource(url) || metadata.maxzoom !== 14) return fallback;
        try { localStorage.setItem(SOURCE_KEY, url); localStorage.setItem(SOURCE_CHECKED_KEY, String(Date.now())); } catch { /* optional storage */ }
        return url;
      } catch { return fallback; }
      finally { clearTimeout(timer); }
    })();
    // Refresh at most daily, with a bounded fallback. Save only the dataset
    // this session actually uses, so an offline revisit selects the same URL.
    return refresh;
  }

  function rules({ dark, satellite = false, font }) {
    const p = protomapsL;
    const colors = dark ? {
      land: '#18212b', water: '#101923', park: '#1e302b', building: '#242f3a',
      road: '#3b4651', casing: '#26323d', boundary: '#4a5560', text: '#e2e8f0', muted: '#94a3b8',
    } : {
      land: '#f4f5f5', water: '#d6dce1', park: '#e6ece7', building: '#e6e8e9',
      road: '#ffffff', casing: '#dfe3e6', boundary: '#c6ccd1', text: '#334155', muted: '#64748b',
    };
    const text = satellite ? '#fff' : colors.text;
    const halo = satellite ? '#26323d' : colors.land;
    const major = ['motorway', 'trunk', 'primary'];
    const roadFilter = (z, f) => f.geomType === 2 &&
      (major.includes(f.props.class) || (z >= 10 && ['secondary', 'tertiary'].includes(f.props.class)) ||
       (z >= 13 && ['minor', 'service', 'path', 'track'].includes(f.props.class)));
    const roadWidth = (z, f) => major.includes(f.props.class)
      ? Math.max(0.6, Math.min(7, (z - 4) * 0.6)) : Math.max(0.5, Math.min(4, (z - 10) * 0.55));
    const paintRules = [
      { dataLayer: 'landuse', minzoom: 8, filter: (z, f) => ['park', 'forest', 'cemetery', 'nature_reserve'].includes(f.props.class), symbolizer: new p.PolygonSymbolizer({ fill: colors.park }) },
      { dataLayer: 'park', minzoom: 7, symbolizer: new p.PolygonSymbolizer({ fill: colors.park }) },
      { dataLayer: 'water', symbolizer: new p.PolygonSymbolizer({ fill: colors.water }) },
      { dataLayer: 'waterway', minzoom: 10, symbolizer: new p.LineSymbolizer({ color: colors.water, width: 1 }) },
      { dataLayer: 'building', minzoom: 15, symbolizer: new p.PolygonSymbolizer({ fill: colors.building }) },
      { dataLayer: 'boundary', filter: (z, f) => f.props.admin_level <= 4, symbolizer: new p.LineSymbolizer({ color: colors.boundary, width: 0.8, dash: [4, 3] }) },
      { dataLayer: 'transportation', filter: roadFilter, symbolizer: new p.LineSymbolizer({ color: colors.casing, width: (z, f) => roadWidth(z, f) + 1.2 }) },
      { dataLayer: 'transportation', filter: roadFilter, symbolizer: new p.LineSymbolizer({ color: colors.road, width: roadWidth }) },
    ];
    const label = (size, weight = 500, muted = false) => ({
      fontFamily: font, fontSize: size, fontWeight: weight,
      labelProps: ['name:en', 'name'], fill: muted && !satellite ? colors.muted : text,
      stroke: halo, width: satellite ? 2.5 : 2, maxLineChars: 30,
    });
    const placeRule = (classes, minzoom, size, weight = 500, maxzoom) => ({
      dataLayer: 'place', minzoom, maxzoom,
      filter: (z, f) => classes.includes(f.props.class),
      sort: (a, b) => (Number(a.rank) || 0) - (Number(b.rank) || 0),
      symbolizer: new p.CenteredTextSymbolizer(label(size, weight)),
    });
    const labelRules = [
      placeRule(['country'], 2, 14, 600, 5),
      placeRule(['state', 'province'], 4, 12, 500, 8),
      placeRule(['city'], 5, z => z >= 10 ? 15 : 13, 600),
      placeRule(['town'], 8, 13, 600),
      placeRule(['village'], 11, 12),
      placeRule(['suburb', 'quarter', 'neighbourhood', 'hamlet'], 13, 12),
      { dataLayer: 'transportation_name', minzoom: 8, filter: (z, f) => major.includes(f.props.class) && !!f.props.ref,
        symbolizer: new p.LineLabelSymbolizer({ ...label(11, 600), labelProps: ['ref'], repeatDistance: 400 }) },
      { dataLayer: 'transportation_name', minzoom: 13,
        filter: (z, f) => z >= 15 || major.includes(f.props.class) || ['secondary', 'tertiary'].includes(f.props.class),
        symbolizer: new p.LineLabelSymbolizer({ ...label(11, 500, true), repeatDistance: 300 }) },
      { dataLayer: 'water_name', minzoom: 9, filter: (z, f) => f.geomType === 1,
        symbolizer: new p.CenteredTextSymbolizer(label(11, 400, true)) },
    ];
    return { paintRules, labelRules, backgroundColor: colors.land };
  }

  function create(map, { pane = 'mapLabels' } = {}) {
    const p = protomapsL;
    const font = getComputedStyle(document.documentElement).getPropertyValue('--font').trim() || 'system-ui, sans-serif';
    const options = { url: FALLBACK_URL, maxDataZoom: 14, maxZoom: 18,
      updateWhenIdle: true, updateWhenZooming: false, keepBuffer: 1, attribution: ATTR,
      devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2) };
    const base = p.leafletLayer({ ...options, paintRules: [], labelRules: [] });
    const labels = p.leafletLayer({ ...options, pane, paintRules: [], labelRules: [], interactive: false });
    const imagery = L.tileLayer(IMAGERY_URL, { maxZoom: 18, maxNativeZoom: 18,
      attribution: '&copy; Esri, Maxar, Earthstar Geographics',
      updateWhenIdle: true, updateWhenZooming: false, keepBuffer: 1 });
    const ready = sourceURL().then(url => new p.ZxySource(url, true));
    // One decoded-tile cache and one in-flight request per tile for both panes.
    // Bound network/body time and release finished abort controllers (upstream
    // retains them until the next zoom). Everything else uses the pinned API.
    const source = { async get(coords, tileSize) {
      const upstream = await ready;
      const pending = upstream.get(coords, tileSize);
      const request = upstream.zoomaborts.at(-1);
      const timer = setTimeout(() => request.controller.abort(), 6000);
      try { return await pending; }
      finally {
        clearTimeout(timer);
        upstream.zoomaborts = upstream.zoomaborts.filter(item => item !== request);
      }
    } };
    const views = new Map([['', new p.View(new p.TileCache(source, 512), 14, 1)]]);
    base.views = labels.views = views;
    let appearance = '';
    function setAppearance(dark, satellite) {
      const key = `${dark}:${satellite}`;
      if (key === appearance) return;
      appearance = key;
      const style = rules({ dark, satellite, font });
      base.paintRules = style.paintRules;
      base.backgroundColor = style.backgroundColor;
      labels.labelRules = style.labelRules;
      labels.clearLayout();
      const show = satellite ? imagery : base, hide = satellite ? base : imagery;
      if (map.hasLayer(hide)) map.removeLayer(hide);
      if (!map.hasLayer(show)) show.addTo(map);
      if (!map.hasLayer(labels)) labels.addTo(map);
      base.rerenderTiles();
      labels.rerenderTiles();
    }
    return { setAppearance };
  }

  return { create, rules };
})();
