/* =============================================================
   map.js — Leaflet map, markers, route polyline, geolocation
   ============================================================= */

const TripMap = (() => {
  let map = null;
  let markerCluster = null;
  let routeLine = null;
  let markers = new Map(); // camera id -> marker
  let userLocationMarker = null;
  let activeMarkerId = null;
  let _viewportCallback = null;
  let _lastProgrammaticMove = 0;
  let tileLayer = null;
  let labelLayer = null;
  let isSatellite = false;
  let routeGeneration = 0;
  let viewKey = null;

  // Neutral canvas keeps the route prominent. Its companion reference layer
  // supplies city/town names and stays readable above weather overlays.
  const TILE_LIGHT = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}';
  const LABEL_LIGHT = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}';
  const TILE_DARK = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';
  const LABEL_DARK = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}';
  const TILE_SATELLITE = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  const LABEL_SATELLITE = 'https://who.maptiles.arcgis.com/arcgis/rest/services/World_Hybrid_Overlay/MapServer/tile/{z}/{y}/{x}';
  const TILE_ATTR = '&copy; <a href="https://www.esri.com/">Esri</a>, HERE, Garmin, &copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> contributors';
  const TILE_SAT_ATTR = '&copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics';

  function isDarkMode() {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function syncBasemap() {
    const dark = isDarkMode();
    const attribution = isSatellite ? TILE_SAT_ATTR : TILE_ATTR;
    if (tileLayer.options.attribution !== attribution) {
      map.attributionControl?.removeAttribution(tileLayer.options.attribution);
      tileLayer.options.attribution = attribution;
      map.attributionControl?.addAttribution(attribution);
    }
    tileLayer.options.maxNativeZoom = isSatellite ? 18 : 16;
    tileLayer.setUrl(isSatellite ? TILE_SATELLITE : dark ? TILE_DARK : TILE_LIGHT);
    const labels = isSatellite ? LABEL_SATELLITE : dark ? LABEL_DARK : LABEL_LIGHT;
    labelLayer.options.maxNativeZoom = isSatellite ? 18 : 16;
    labelLayer.setUrl(labels);
    if (!map.hasLayer(labelLayer)) labelLayer.addTo(map);
  }

  function init() {
    map = L.map('map', {
      zoomControl: false,
      attributionControl: false,
    });

    tileLayer = L.tileLayer(isDarkMode() ? TILE_DARK : TILE_LIGHT, {
      attribution: TILE_ATTR,
      maxZoom: 18,
      maxNativeZoom: 16,
      updateWhenIdle: true,
      updateWhenZooming: false,
      keepBuffer: 1,
    }).addTo(map);

    // Keep names readable above precipitation/coverage, below camera markers.
    const labels = map.createPane('mapLabels');
    labels.style.zIndex = '550';
    labels.style.pointerEvents = 'none';
    labelLayer = L.tileLayer(isDarkMode() ? LABEL_DARK : LABEL_LIGHT, {
      pane: 'mapLabels', attribution: TILE_ATTR, maxZoom: 18, maxNativeZoom: 16,
      updateWhenIdle: true, updateWhenZooming: false, keepBuffer: 1,
      interactive: false,
    });
    syncBasemap();

    // Switch tiles when color scheme changes
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (!isSatellite) syncBasemap();
    });

    // Zoom control on the right
    L.control.zoom({ position: 'topright' }).addTo(map);

    // Always visible, including when the camera sheet covers the map bottom.
    L.control.attribution({ position: 'topleft', prefix: false }).addTo(map);

    // Marker cluster group
    markerCluster = L.markerClusterGroup({
      maxClusterRadius: 40,
      spiderfyOnMaxZoom: false,
      showCoverageOnHover: false,
      zoomToBoundsOnClick: true,
      iconCreateFunction: () => {
        return L.divIcon({
          html: '',
          className: 'marker-cluster',
          iconSize: L.point(10, 10),
        });
      },
    });
    map.addLayer(markerCluster);
    map.on('moveend', saveView);
    window.addEventListener('pagehide', saveView);

    // Default view: Calgary to Seattle extent
    _markProgrammatic();
    map.fitBounds([
      [47.5, -123.5],
      [51.2, -113.5],
    ], { padding: [20, 20] });
  }

  const ROUTE_STYLE_FALLBACK = {
    color: '#2DB84B',
    weight: 3,
    opacity: 0.5,
    dashArray: '8, 8',
    lineCap: 'round',
  };

  const ROUTE_STYLE_PRECISE = {
    color: '#2DB84B',
    weight: 4,
    opacity: 0.7,
    lineCap: 'round',
    lineJoin: 'round',
  };

  function drawRouteLine(latlngs, style) {
    if (routeLine) {
      map.removeLayer(routeLine);
    }
    routeLine = L.polyline(latlngs, style || ROUTE_STYLE_FALLBACK).addTo(map);
  }

  const ROUTE_CACHE_KEY = 'tripcams_route_geo';
  const ROUTE_CACHE_DURATION = 24 * 60 * 60 * 1000; // 24 hours
  const pendingRoutes = new Map();
  const memoryRoutes = new Map();

  function getRouteCache(cacheKey) {
    try {
      const stored = memoryRoutes.get(cacheKey) || JSON.parse(localStorage.getItem(`${ROUTE_CACHE_KEY}_${cacheKey}`) || 'null');
      if (!Array.isArray(stored?.data) || stored.data.length < 2 || !stored.data.every(p =>
        Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) return null;
      return stored;
    } catch { return null; }
  }

  function setRouteCache(cacheKey, data) {
    const entry = { data, ts: Date.now() };
    memoryRoutes.set(cacheKey, entry);
    if (memoryRoutes.size > 8) memoryRoutes.delete(memoryRoutes.keys().next().value);
    try {
      localStorage.setItem(`${ROUTE_CACHE_KEY}_${cacheKey}`, JSON.stringify(entry));
      const keys = Object.keys(localStorage).filter(k => k.startsWith(ROUTE_CACHE_KEY + '_'));
      const ordered = keys.sort((a, b) => {
        try { return JSON.parse(localStorage.getItem(a)).ts - JSON.parse(localStorage.getItem(b)).ts; } catch { return 0; }
      });
      ordered.slice(0, Math.max(0, ordered.length - 8)).forEach(k => localStorage.removeItem(k));
    } catch { /* memory cache still works when persistent storage is full */ }
  }

  async function fetchRoadGeometry(waypoints) {
    // Build a cache key from waypoint coordinates
    const cacheKey = waypoints.map(w => `${w.lat.toFixed(3)},${w.lon.toFixed(3)}`).join('|');
    const cached = getRouteCache(cacheKey);
    if (cached && (Date.now() - cached.ts < ROUTE_CACHE_DURATION || navigator.onLine === false)) return cached.data;
    if (pendingRoutes.has(cacheKey)) return pendingRoutes.get(cacheKey);

    const pending = requestRoadGeometry(waypoints, cacheKey);
    pendingRoutes.set(cacheKey, pending);
    try {
      return await pending;
    } catch (e) {
      if (cached) return cached.data;
      throw e;
    } finally {
      pendingRoutes.delete(cacheKey);
    }
  }

  async function requestRoadGeometry(waypoints, cacheKey) {
    // OSRM expects coordinates as lon,lat pairs separated by semicolons
    const coords = waypoints.map(w => `${w.lon},${w.lat}`).join(';');
    const url = `https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    let data;
    try {
      const resp = await fetch(url, { signal: ac.signal });
      if (!resp.ok) throw new Error(`OSRM request failed: ${resp.status}`);
      data = await resp.json();
    } finally { clearTimeout(timer); }
    if (data.code !== 'Ok' || !data.routes?.[0]) throw new Error('No route found');
    // GeoJSON coordinates are [lon, lat], Leaflet needs [lat, lon]
    const latlngs = data.routes[0].geometry.coordinates.map(c => [c[1], c[0]]);
    setRouteCache(cacheKey, latlngs);
    return latlngs;
  }

  async function drawRoute(waypoints) {
    if (routeLine) {
      map.removeLayer(routeLine);
      routeLine = null;
    }
    const generation = ++routeGeneration;
    if (!waypoints || waypoints.length < 2) return;

    // Draw straight-line immediately as dashed placeholder
    const straight = waypoints.map(w => [w.lat, w.lon]);
    drawRouteLine(straight, ROUTE_STYLE_FALLBACK);

    // Then fetch and replace with actual road geometry (solid line)
    try {
      const roadPath = await fetchRoadGeometry(waypoints);
      if (generation !== routeGeneration) return;
      drawRouteLine(roadPath, ROUTE_STYLE_PRECISE);
    } catch (e) {
      // Keep the straight-line fallback already drawn
      console.warn('Could not fetch road geometry, using straight line:', e.message);
    }
  }

  function fitToRoute(waypoints, opts) {
    if (!waypoints || waypoints.length < 2) return;
    const latlngs = waypoints.map(w => [w.lat, w.lon]);
    _markProgrammatic();
    const paddingBottom = (opts && opts.paddingBottom) || 40;
    map.fitBounds(latlngs, {
      paddingTopLeft: [40, 40],
      paddingBottomRight: [40, paddingBottom],
      maxZoom: 10,
    });
  }

  // Shared icon instance — all camera markers look identical.
  // Leaflet clones the icon internally, so reuse is safe.
  let _cameraIcon = null;
  function getCameraIcon() {
    if (!_cameraIcon) {
      _cameraIcon = L.divIcon({ className: 'camera-marker', iconSize: [10, 10] });
    }
    return _cameraIcon;
  }

  function setMarkers(cameras, onMarkerClick) {
    markerCluster.clearLayers();
    activeVisibleIds.clear();
    markers.clear();
    activeMarkerId = null;
    hoveredMarkerId = null;

    const layers = [];
    for (const cam of cameras) {
      if (cam.status === 'inactive') continue;

      const marker = L.marker([cam.lat, cam.lon], {
        icon: getCameraIcon(),
      });

      marker.on('click', () => {
        if (onMarkerClick) onMarkerClick(cam);
      });

      markers.set(cam.id, marker);
      layers.push(marker);
    }
    markerCluster.addLayers(layers);
  }

  function highlightMarker(camId) {
    // Remove previous highlight
    if (activeMarkerId) {
      const prevEl = _getVisibleEl(activeMarkerId);
      if (prevEl) prevEl.classList.remove('active');
    }
    activeMarkerId = camId;
    if (!markers.has(camId)) return;

    const marker = markers.get(camId);
    // Ensure the marker is visible (uncluster if needed)
    _markProgrammatic();
    markerCluster.zoomToShowLayer(marker, () => {
      const el = _getVisibleEl(camId);
      if (el) el.classList.add('active');
    });
  }

  let activeVisibleIds = new Set();
  let hoveredMarkerId = null;

  // Get the visible DOM element for a marker — if the marker is inside a
  // cluster, return the cluster's icon element instead.
  function _getVisibleEl(camId) {
    if (!markers.has(camId)) return null;
    const marker = markers.get(camId);
    const parent = markerCluster.getVisibleParent(marker);
    if (!parent) return null;
    return parent.getElement?.() ?? null;
  }

  function hoverMarker(camId) {
    if (camId === hoveredMarkerId) return;
    unhoverMarker();
    hoveredMarkerId = camId;
    const el = _getVisibleEl(camId);
    if (el) el.classList.add('map-hovered');
  }

  function unhoverMarker() {
    if (hoveredMarkerId) {
      const el = _getVisibleEl(hoveredMarkerId);
      if (el) el.classList.remove('map-hovered');
    }
    hoveredMarkerId = null;
  }

  function highlightVisible(visibleIds) {
    // Remove old highlights from markers and their parent clusters
    for (const id of activeVisibleIds) {
      if (!visibleIds.has(id)) {
        const el = _getVisibleEl(id);
        if (el) el.classList.remove('active');
      }
    }
    // Add new highlights — applies to cluster icon if marker is clustered
    for (const id of visibleIds) {
      const el = _getVisibleEl(id);
      if (el) el.classList.add('active');
    }
    activeVisibleIds = new Set(visibleIds);
  }

  // Fit map to show the visible cameras with enough context
  let fitDebounceTimer = null;

  function fitToVisible(visibleIds) {
    if (!visibleIds || visibleIds.size === 0) return;

    clearTimeout(fitDebounceTimer);
    fitDebounceTimer = setTimeout(() => {
      const latlngs = [];
      for (const id of visibleIds) {
        if (markers.has(id)) {
          const m = markers.get(id);
          latlngs.push(m.getLatLng());
        }
      }
      if (latlngs.length === 0) return;

      _markProgrammatic();
      if (latlngs.length === 1) {
        map.flyTo(latlngs[0], 10, { duration: 0.6 });
      } else {
        const bounds = L.latLngBounds(latlngs);
        map.flyToBounds(bounds, {
          padding: [40, 40],
          maxZoom: 11,
          duration: 0.6,
        });
      }
    }, 250);
  }

  function panTo(lat, lon, zoom) {
    _markProgrammatic();
    map.flyTo([lat, lon], zoom || 12, {
      duration: 0.8,
      easeLinearity: 0.25,
    });
  }

  // Pan without changing zoom — for scroll-tracking so we avoid the
  // flyTo zoom-out-then-zoom-in arc animation on every camera change.
  function smoothPanTo(lat, lon) {
    _markProgrammatic();
    map.panTo([lat, lon], { animate: true, duration: 0.3 });
  }

  // Highlight a marker visually (CSS class only) without calling
  // zoomToShowLayer, which would change zoom during scroll tracking.
  function highlightMarkerVisual(camId) {
    if (activeMarkerId) {
      const prevEl = _getVisibleEl(activeMarkerId);
      if (prevEl) prevEl.classList.remove('active');
    }
    activeMarkerId = camId;
    const el = _getVisibleEl(camId);
    if (el) el.classList.add('active');
  }

  // Zoom to fit visible cameras instantly (no animation) so Safari
  // doesn't show a CSS-transform scale effect while the user scrolls.
  function zoomToVisible(visibleIds) {
    if (!visibleIds || visibleIds.size === 0) return;
    const latlngs = [];
    for (const id of visibleIds) {
      if (markers.has(id)) {
        latlngs.push(markers.get(id).getLatLng());
      }
    }
    if (latlngs.length === 0) return;
    _markProgrammatic();
    if (latlngs.length === 1) {
      map.setView(latlngs[0], 10, { animate: false });
    } else {
      const bounds = L.latLngBounds(latlngs);
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 11, animate: false });
    }
  }

  function showUserLocation(lat, lon) {
    if (userLocationMarker) {
      userLocationMarker.setLatLng([lat, lon]);
    } else {
      userLocationMarker = L.marker([lat, lon], {
        icon: L.divIcon({
          className: 'user-location-marker',
          iconSize: [12, 12],
        }),
        zIndexOffset: 10000,
      }).addTo(map);
    }
  }

  function _markProgrammatic() {
    _lastProgrammaticMove = Date.now();
  }

  function onViewportChange(callback) {
    _viewportCallback = callback;
    map.on('moveend', () => {
      if (!_viewportCallback) return;
      // Skip if this move was triggered programmatically (within last 1s)
      if (Date.now() - _lastProgrammaticMove < 1000) return;

      const bounds = map.getBounds();
      const visibleIds = [];
      for (const [id, marker] of markers) {
        if (bounds.contains(marker.getLatLng())) {
          visibleIds.push(id);
        }
      }
      _viewportCallback(visibleIds);
    });
  }

  function invalidateSize() {
    if (map) {
      setTimeout(() => map.invalidateSize(), 100);
    }
  }

  function toggleSatellite() {
    isSatellite = !isSatellite;
    syncBasemap();
    saveView();
    return isSatellite;
  }

  function saveView() {
    if (!viewKey || !map) return;
    try {
      const center = map.getCenter();
      sessionStorage.setItem('tripcams_map_view', JSON.stringify({ key: viewKey,
        lat: center.lat, lon: center.lng, zoom: map.getZoom(), satellite: isSatellite }));
    } catch { /* private-mode storage is optional */ }
  }
  function setViewKey(key, restore = false) {
    viewKey = key;
    if (!restore) return false;
    try {
      const value = JSON.parse(sessionStorage.getItem('tripcams_map_view') || 'null');
      if (value?.key !== key || ![value.lat, value.lon, value.zoom].every(Number.isFinite) ||
          Math.abs(value.lat) > 90 || Math.abs(value.lon) > 180 || value.zoom < 1 || value.zoom > 18) return false;
      if (value.satellite && !isSatellite) toggleSatellite();
      _markProgrammatic();
      map.setView([value.lat, value.lon], value.zoom, { animate: false });
      return true;
    } catch { return false; }
  }

  function cancelPendingMoves() { clearTimeout(fitDebounceTimer); }

  function getMap() {
    return map;
  }

  return {
    init,
    drawRoute,
    fetchRoadGeometry,
    fitToRoute,
    setMarkers,
    highlightMarker,
    highlightMarkerVisual,
    highlightVisible,
    hoverMarker,
    unhoverMarker,
    fitToVisible,
    zoomToVisible,
    panTo,
    smoothPanTo,
    showUserLocation,
    invalidateSize,
    onViewportChange,
    toggleSatellite,
    getMap,
    cancelPendingMoves,
    setViewKey,
    saveView,
  };
})();
