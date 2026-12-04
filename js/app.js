/* =============================================================
   app.js — Main application init, UI rendering, interactions
   ============================================================= */

const App = (() => {
  let routeData = null;
  let allStops = [];
  let allCameras = [];
  let filteredCameras = [];
  let filteredClusters = []; // Array of { cameras: [...], lat, lon } cluster objects
  let _clusterByCamId = new Map(); // camera id -> cluster index for quick lookup
  let currentWaypoints = [];
  let currentRouteGeometry = null; // Dense OSRM road geometry for precise filtering
  let _routeLoad = null;
  let _loadingCameras = false;
  const _cameraSources = new Map();
  let _savedImageAt = 0;
  let _routeGeneration = 0; // Incremented on each route change to cancel stale loads

  // Trailing-edge debounce that checks generation is still current before firing
  function _debouncedApplyFilters(generation, delay) {
    let timer = null;
    return {
      schedule() {
        if (!timer) {
          timer = setTimeout(() => {
            timer = null;
            if (generation === _routeGeneration) applyFilters();
          }, delay);
        }
      },
      flush() {
        if (timer) {
          clearTimeout(timer); timer = null;
          if (generation === _routeGeneration) applyFilters();
        }
      }
    };
  }
  let fromStop = null;
  let toStop = null;
  let dropdownTarget = null; // 'from' or 'to'
  let currentModalCamera = null;
  let sheetRevealed = false; // true once the sheet has been revealed (one-way)
  let sheetRevealedAt = 0;   // timestamp when sheet was last revealed (for grace period)
  let _mapInitiatedScroll = false; // true when map viewport change is scrolling the list
  let _mapGestureVersion = 0;
  let _geocodeGeneration = 0;
  let _userHasInteractedWithMap = false; // true after first user pan/zoom on the map
  let _focusedCameraId = null; // the camera card currently centered in the list
  let _topCameraId = null; // the camera card at the top of the visible list
  let _hoveredCameraId = null; // camera card the user is hovering over
  let userLocation = null; // { lat, lon, nearestStop, city? } when geolocation available
  let _prefsOrHashSetOrigin = false; // true if prefs or hash already set the origin
  let _geocodeDebounceTimer = null;
  let _lastGeoUpdateTime = 0; // throttle visibilitychange geo updates

  const GEO_OPTS = { enableHighAccuracy: true, timeout: 10000 };
  const GEO_THROTTLE_MS = 30000; // min interval between visibilitychange geo updates

  const PREFS_KEY = 'tripcams_prefs';
  const ROUTE_DATA_KEY = 'tripcams_route_data';
  const HISTORY_KEY = 'tripcams_destination_history';
  const MAX_HISTORY = 8;
  const INITIAL_RENDER_BATCH = 12; // Cards to render immediately; rest deferred

  function savePrefs() {
    try {
      // Store full location objects for custom locations, just ID for predefined
      const serialize = (stop) => {
        if (!stop) return null;
        if (stop.source && stop.source !== 'predefined') {
          return { id: stop.id, name: stop.name, region: stop.region, country: stop.country,
                   lat: stop.lat, lon: stop.lon, source: stop.source, displayName: stop.displayName };
        }
        return stop.id;
      };
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        from: serialize(fromStop),
        to: serialize(toStop),
      }));
    } catch (e) { /* ignore */ }
  }

  function loadPrefs() {
    try {
      const stored = localStorage.getItem(PREFS_KEY);
      return stored ? JSON.parse(stored) : null;
    } catch (e) { return null; }
  }

  // Resolve a stored pref value to a stop object
  function resolveStop(val) {
    if (!val) return null;
    // String ID → predefined stop
    if (typeof val === 'string') return allStops.find(s => s.id === val) || null;
    // Full object → custom location
    if (typeof val === 'object' && Number.isFinite(val.lat) && Number.isFinite(val.lon) && Math.abs(val.lat) <= 90 && Math.abs(val.lon) <= 180) {
      val.source = val.source || 'geocode';
      val.displayName = val.displayName || `${val.name}, ${val.region}`;
      return val;
    }
    return null;
  }

  function saveRouteData(data) {
    try {
      localStorage.setItem(ROUTE_DATA_KEY, JSON.stringify({ data, ts: Date.now() }));
    } catch (e) { /* ignore */ }
  }

  function validRouteData(data) {
    return data && data.routes && typeof data.routes === 'object' && Object.values(data.routes).length > 0 &&
      Object.values(data.routes).every(route => Array.isArray(route.stops) && route.stops.length > 1 && route.stops.every(stop =>
        typeof stop.id === 'string' && Number.isFinite(stop.lat) && Number.isFinite(stop.lon)));
  }

  function loadRouteData() {
    try {
      const stored = localStorage.getItem(ROUTE_DATA_KEY);
      if (stored) {
        const data = JSON.parse(stored).data;
        return validRouteData(data) ? data : null;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function loadHistory() {
    try {
      const stored = localStorage.getItem(HISTORY_KEY);
      if (!stored) return [];
      const parsed = JSON.parse(stored);
      if (!Array.isArray(parsed)) return [];
      // Migrate old format (array of strings) to new format
      return parsed.map(item => {
        if (typeof item === 'string') {
          return { id: item, source: 'predefined' };
        }
        return item;
      });
    } catch (e) { return []; }
  }

  function saveHistory(stop) {
    try {
      let history = loadHistory();
      // Remove if already present (by id), then prepend
      const stopId = typeof stop === 'string' ? stop : stop.id;
      history = history.filter(h => h.id !== stopId);
      // Store minimal object
      if (typeof stop === 'string' || !stop.source || stop.source === 'predefined') {
        history.unshift({ id: stopId, source: 'predefined' });
      } else {
        history.unshift({ id: stop.id, name: stop.name, region: stop.region, country: stop.country,
                          lat: stop.lat, lon: stop.lon, source: stop.source, displayName: stop.displayName });
      }
      if (history.length > MAX_HISTORY) history = history.slice(0, MAX_HISTORY);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
    } catch (e) { /* ignore */ }
  }

  // Resolve a history entry to a full stop object
  function resolveHistoryEntry(entry) {
    if (entry.source === 'predefined') {
      return allStops.find(s => s.id === entry.id) || null;
    }
    // Custom location — return as-is (already has all fields)
    return entry;
  }

  function isSlowConnection() {
    return API.isSlowConnection();
  }

  // DOM refs
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  const dom = {};

  function cacheDom() {
    dom.fromInput = $('#fromInput');
    dom.fromValue = $('#fromValue');
    dom.toInput = $('#toInput');
    dom.toValue = $('#toValue');
    dom.swapBtn = $('#swapBtn');
    dom.dropdown = $('#dropdown');
    dom.dropdownOverlay = $('#dropdownOverlay');
    dom.dropdownSearch = $('#dropdownSearch');
    dom.dropdownList = $('#dropdownList');
    dom.mapContainer = $('#mapContainer');
    dom.mapToggle = $('#mapToggle');
    dom.centerMapBtn = $('#centerMapBtn');
    dom.sheet = $('#sheet');
    dom.sheetHandle = $('#sheetHandle');
    dom.cameraList = $('#cameraList');
    dom.skeletonList = $('#skeletonList');
    dom.modalOverlay = $('#modalOverlay');
    dom.modal = $('#modal');
    dom.modalName = $('#modalName');
    dom.modalClose = $('#modalClose');
    dom.pullToRefresh = $('#pullToRefresh');
    dom.updateBanner = $('#updateBanner');
    dom.updateBtn = $('#updateBtn');
    dom.statusMessage = $('#statusMessage');
    dom.statusDismissBtn = $('#statusDismissBtn');
  }

  async function init() {
    cacheDom();
    TripViewport.init();
    bindEvents();
    registerServiceWorker();
    TripMap.init();
    if (typeof CameraTimeline !== 'undefined') CameraTimeline.init();
    TripWeather.init(TripMap.getMap());

    // Sync CSS --header-height with actual header size
    const header = document.querySelector('.header');

    // On wide layouts, the expanded view is always active
    function syncLayout() {
      document.documentElement.style.setProperty('--header-height', header.offsetHeight + 'px');
      if (isWideLayout()) {
        dom.mapContainer.style.height = '';
        document.body.classList.add('sheet-expanded');
        dom.sheet.classList.remove('peeking');
        dom.sheet.classList.add('revealed');
        dom.cameraList.style.overflowY = '';
      } else {
        document.body.classList.toggle('sheet-expanded', sheetRevealed);
        dom.sheet.classList.toggle('revealed', sheetRevealed);
        dom.sheet.classList.toggle('peeking', !sheetRevealed);
        dom.mapContainer.style.height = sheetRevealed ? 'var(--expanded-map-height)' : '';
        dom.cameraList.style.overflowY = sheetRevealed ? '' : 'hidden';
      }
    }
    syncLayout();
    window.addEventListener('resize', syncLayout);

    // Mark when user first interacts with the map (pan/zoom)
    for (const evt of ['mousedown', 'touchstart', 'wheel']) {
      dom.mapContainer.addEventListener(evt, () => {
        _userHasInteractedWithMap = true;
        _mapGestureVersion++;
        TripMap.cancelPendingMoves();
      }, { passive: true });
    }

    // Sync camera list when user pans/zooms the map
    // Skip until user has actually interacted with the map to avoid
    // auto-scrolling the list away from the top on initial load.
    TripMap.onViewportChange((visibleIds) => {
      if (!_userHasInteractedWithMap) return;
      if (visibleIds.length === 0) return;

      // Find the first camera card (in list/route order) that's in the viewport
      const cards = dom.cameraList.querySelectorAll('.camera-card');
      const visibleSet = new Set(visibleIds);
      for (const card of cards) {
        if (visibleSet.has(card.dataset.id)) {
          _mapInitiatedScroll = true;
          highlightCard(card);
          _topCameraId = card.dataset.id;
          // Clear flag after scroll settles
          setTimeout(() => { _mapInitiatedScroll = false; }, 800);
          break;
        }
      }
    });

    // Load route data — try localStorage first for instant startup
    const cachedRouteData = loadRouteData();
    if (cachedRouteData) {
      routeData = cachedRouteData;
    }

    // If we have cached route data, set up the route immediately (no waiting)
    if (routeData) {
      _initRouteAndCameras();
    }

    // Fetch fresh route.json in background — update if different
    API.loadRouteData()
      .then(freshData => {
        if (!validRouteData(freshData)) throw new Error('Invalid route data');
        const hadRouteData = !!routeData;
        routeData = freshData;
        saveRouteData(routeData);
        // If we didn't have cached data, initialize now
        if (!hadRouteData) {
          _initRouteAndCameras();
        }
      })
      .catch(e => {
        if (!routeData) {
          console.error('Failed to load route data:', e);
          // Show error to user instead of silent skeleton forever
          dom.skeletonList.classList.add('hidden');
          const errorDiv = document.createElement('div');
          errorDiv.className = 'empty-state';
          errorDiv.innerHTML = `
            <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="1.5">
              <circle cx="12" cy="12" r="10"/>
              <path d="M12 8v4M12 16h.01"/>
            </svg>
            <h3>Failed to load route data</h3>
            <p>Check your connection and try refreshing the page.</p>
          `;
          dom.cameraList.appendChild(errorDiv);
        }
      });

    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          const { latitude, longitude } = updateUserLocation(pos);

          try {
            const city = await API.reverseGeocode(latitude, longitude);
            if (city) {
              userLocation.city = city;
              if (fromStop && fromStop.source !== 'geocode' && fromStop.source !== 'geolocation' && !_prefsOrHashSetOrigin) {
                // Only auto-set route if user is reasonably close to predefined stops.
                // If >500km from all stops, skip auto-routing — a cross-continent
                // route to western Canada is useless. Let the user pick via search.
                const nearestAny = Cameras.nearestStop(latitude, longitude, allStops);
                const distToNearest = nearestAny ? Cameras.haversine(latitude, longitude, nearestAny.lat, nearestAny.lon) : Infinity;
                if (distToNearest <= 500) {
                  fromStop = city;
                  const majorCityIds = ['calgary', 'vancouver', 'seattle', 'kamloops', 'kelowna', 'vernon', 'penticton', 'lethbridge', 'bellingham', 'nelson', 'cranbrook'];
                  const majorStops = allStops.filter(s => majorCityIds.includes(s.id) && Cameras.haversine(latitude, longitude, s.lat, s.lon) > 50);
                  if (majorStops.length > 0) {
                    toStop = Cameras.nearestStop(latitude, longitude, majorStops);
                  }
                  updateRouteDisplay();
                  updateRoute();
                  loadCameras();
                  updateHash();
                  savePrefs();
                }
              } else if (fromStop && fromStop.source === 'geolocation') {
                fromStop.displayName = city.displayName;
                updateRouteDisplay();
                savePrefs();
              }
            }
          } catch (e) { /* ignore geocode failure */ }

          if (!_userHasInteractedWithMap) snapToCurrentLocation();
        },
        () => {},
        GEO_OPTS
      );

      // Refresh the location dot without disturbing the area being inspected.
      document.addEventListener('visibilitychange', refreshLocationOnResume);
    }

    // Refresh age labels without refetching catalogs or moving the map.
    setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      for (const label of document.querySelectorAll('[data-updated]')) {
        const value = label.dataset.updated;
        label.textContent = formatTimeSince(/^\d+$/.test(value) ? Number(value) : value);
      }
    }, 60000);

    // Online/offline detection
    updateOnlineStatus();

    // Single visibilitychange listener for incident polling (not inside _startIncidentPolling)
    document.addEventListener('visibilitychange', _onVisibilityChangeForIncidents);
  }

  // Extract route setup + camera loading so it can run immediately from cache
  function _initRouteAndCameras() {
    allStops = Cameras.getAllStops(routeData);

    // Parse URL hash for initial stops
    parseHash();

    // If no hash, restore saved preferences
    if (!fromStop && !toStop) {
      const prefs = loadPrefs();
      if (prefs) {
        fromStop = resolveStop(prefs.from);
        toStop = resolveStop(prefs.to);
      }
    }

    // Track whether prefs/hash set the origin (for auto-origin from geolocation)
    if (fromStop) _prefsOrHashSetOrigin = true;

    // Set defaults if not from hash or prefs
    if (!fromStop) fromStop = allStops.find(s => s.id === 'vancouver') || allStops[0];
    if (!toStop) toStop = allStops.find(s => s.id === 'calgary') || allStops[allStops.length - 1];

    updateRouteDisplay();
    updateRoute();

    // Start camera loading immediately — no RAF delay
    loadCameras();

    // If cameras take >3s to load (poor connectivity), peek the sheet with skeleton
    if (!isWideLayout()) {
      setTimeout(() => {
        if (!sheetRevealed && !dom.sheet.classList.contains('peeking')) {
          dom.skeletonList.classList.remove('hidden');
          peekSheet();
        }
      }, 3000);
    }

    // Pre-load region bounds for route detection
    API.loadRegionBounds();

    // Handle incident hash (from notification click opening new window)
    _handleIncidentHash();

    // Enable incident notifications after route is ready
    _enableIncidentNotifications();
  }

  function bindEvents() {
    // Route inputs
    dom.fromInput.addEventListener('click', () => openDropdown('from'));
    dom.toInput.addEventListener('click', () => openDropdown('to'));
    // Swap: short tap swaps, long press opens notifications panel
    let _swapLongPressTimer = null;
    let _swapDidLongPress = false;

    dom.swapBtn.addEventListener('pointerdown', (e) => {
      _swapDidLongPress = false;
      _swapLongPressTimer = setTimeout(() => {
        _swapDidLongPress = true;
        _swapLongPressTimer = null;
        _openNotificationsPanel();
      }, 500);
    });
    dom.swapBtn.addEventListener('pointerup', () => {
      if (_swapLongPressTimer) {
        clearTimeout(_swapLongPressTimer);
        _swapLongPressTimer = null;
        if (!_swapDidLongPress) swapStops();
      }
    });
    const _cancelLongPress = () => {
      if (_swapLongPressTimer) {
        clearTimeout(_swapLongPressTimer);
        _swapLongPressTimer = null;
      }
    };
    dom.swapBtn.addEventListener('pointerleave', _cancelLongPress);
    dom.swapBtn.addEventListener('pointercancel', _cancelLongPress);
    dom.swapBtn.addEventListener('click', (e) => {
      if (_swapDidLongPress) e.preventDefault();
    });
    dom.swapBtn.addEventListener('contextmenu', (e) => e.preventDefault());

    // Dropdown
    dom.dropdownOverlay.addEventListener('click', closeDropdown);
    dom.dropdownSearch.addEventListener('input', onDropdownInput);
    dom.dropdownSearch.addEventListener('keydown', onDropdownKeydown);

    // Map toggle
    dom.mapToggle.addEventListener('click', toggleMap);
    dom.centerMapBtn.addEventListener('click', centerMap);


    // Modal
    dom.modalClose.addEventListener('click', closeModal);
    dom.modalOverlay.addEventListener('click', (e) => {
      if (e.target === dom.modalOverlay) closeModal();
    });
    // Keyboard
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const notifPanel = document.getElementById('notifPanel');
        if (notifPanel?.classList.contains('active')) _closeNotificationsPanel();
        else if (dom.modalOverlay.classList.contains('active')) closeModal();
        else if (dom.dropdown.classList.contains('active')) closeDropdown();
      }
    });

    // One status bar for app updates and connection notices.
    dom.updateBtn.addEventListener('click', _onStatusAction);
    dom.statusDismissBtn.addEventListener('click', _dismissConnectionNotice);

    // Online/offline
    window.addEventListener('online', () => {
      _savedImageAt = 0;
      updateOnlineStatus();
      if (_routeLoad) loadCamerasForGeometry(_routeGeneration, true);
    });
    window.addEventListener('offline', updateOnlineStatus);

    // Browser back/forward for camera hash + incident hash
    window.addEventListener('popstate', () => {
      _handleIncidentHash();
      const camId = _getCameraIdFromHash();
      if (camId && !dom.modalOverlay.classList.contains('active')) {
        _openCameraFromHash();
      } else if (!camId && dom.modalOverlay.classList.contains('active')) {
        // Back button pressed while modal is open — close visually (hash already gone)
        _closeModalVisual();
      }
    });

    // List scroll interactions (reveal + pull-to-refresh)
    initListScrollExpand();
    initHandleDrag();
  }

  // ── Route Selection ──────────────────────────────────────────

  function openDropdown(target) {
    _geocodeGeneration++;
    dropdownTarget = target;
    dom.dropdown.classList.add('active');
    dom.dropdownOverlay.classList.add('active');
    dom.dropdownSearch.value = '';
    renderDropdownList('');
    dom.dropdownSearch.focus();
  }

  function closeDropdown() {
    _geocodeGeneration++;
    clearTimeout(_geocodeDebounceTimer);
    API.cancelGeocode();
    dom.dropdown.classList.remove('active');
    dom.dropdownOverlay.classList.remove('active');
    dropdownTarget = null;
  }

  function onDropdownInput() {
    const generation = ++_geocodeGeneration;
    API.cancelGeocode();
    const q = dom.dropdownSearch.value.trim();
    renderDropdownList(q);

    // Debounced geocoding for 2+ chars
    clearTimeout(_geocodeDebounceTimer);
    if (q.length >= 2) {
      _geocodeDebounceTimer = setTimeout(() => triggerGeocode(q, generation), 300);
    }
  }

  function onDropdownKeydown(e) {
    const items = dom.dropdownList.querySelectorAll('li:not(.dropdown-section-header):not(.dropdown-loading)');
    if (items.length === 0) return;

    const currentFocus = dom.dropdownList.querySelector('li.kb-focus');
    let idx = -1;
    if (currentFocus) {
      idx = [...items].indexOf(currentFocus);
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (currentFocus) currentFocus.classList.remove('kb-focus');
      idx = Math.min(idx + 1, items.length - 1);
      items[idx].classList.add('kb-focus');
      items[idx].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (currentFocus) currentFocus.classList.remove('kb-focus');
      idx = Math.max(idx - 1, 0);
      items[idx].classList.add('kb-focus');
      items[idx].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (currentFocus) currentFocus.click();
      else if (items.length > 0) items[0].click();
    }
  }

  function createStopLi(stop, extraClass) {
    const li = document.createElement('li');
    li.dataset.id = stop.id;
    li.tabIndex = 0;
    if (extraClass) li.className = extraClass;
    const regionClass = stop.region || '';
    const displayRegion = stop.displayName ? stop.region : stop.region;
    li.innerHTML = `<span class="city-name">${_esc(stop.name)}</span><span class="city-region ${_esc(regionClass)}">${_esc(displayRegion)}</span>`;
    li.addEventListener('click', () => selectStop(stop));
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter') selectStop(stop); });
    return li;
  }

  function renderDropdownList(query) {
    dom.dropdownList.innerHTML = '';
    const q = (query || '').toLowerCase().trim();
    const history = loadHistory();

    // Show "Current Location" option when geolocation is available
    const locCity = userLocation?.city;
    const locName = locCity?.name || userLocation?.nearestStop?.name || '';
    const locRegion = locCity?.region || userLocation?.nearestStop?.region || '';
    if (userLocation && (!q || 'current location'.includes(q) || locName.toLowerCase().includes(q))) {
      const li = document.createElement('li');
      li.tabIndex = 0;
      li.className = 'location-option';
      li.innerHTML = `<svg class="location-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg><span class="city-name">Current Location</span><span class="city-region ${_esc(locRegion)}">${_esc(locName)}</span>`;
      li.addEventListener('click', () => selectCurrentLocation());
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter') selectCurrentLocation(); });
      dom.dropdownList.appendChild(li);
    }

    // Show recent section when not searching and there's history
    if (!q && history.length > 0) {
      const recentStops = history.map(resolveHistoryEntry).filter(Boolean);

      if (recentStops.length > 0) {
        const header = document.createElement('li');
        header.className = 'dropdown-section-header';
        header.textContent = 'Recent';
        dom.dropdownList.appendChild(header);

        for (const stop of recentStops) {
          dom.dropdownList.appendChild(createStopLi(stop));
        }

        const allHeader = document.createElement('li');
        allHeader.className = 'dropdown-section-header';
        allHeader.textContent = 'All destinations';
        dom.dropdownList.appendChild(allHeader);
      }
    }

    // Predefined stops (instant local filter)
    for (const stop of allStops) {
      const searchText = (stop.name + ' ' + stop.region).toLowerCase();
      if (!q || searchText.includes(q)) {
        dom.dropdownList.appendChild(createStopLi(stop));
      }
    }

    // If actively searching, show a loading indicator for geocode results
    if (q.length >= 2) {
      const loading = document.createElement('li');
      loading.className = 'dropdown-loading';
      loading.id = 'geocodeLoading';
      loading.innerHTML = '<span class="loading-dot"></span><span class="loading-dot"></span><span class="loading-dot"></span>';
      dom.dropdownList.appendChild(loading);
    }
  }

  async function triggerGeocode(query, generation) {
    const biasLat = userLocation?.lat;
    const biasLon = userLocation?.lon;

    let results = await API.fetchGeocode(query, biasLat, biasLon);

    if (generation !== _geocodeGeneration || !dom.dropdown.classList.contains('active') || dom.dropdownSearch.value.trim().toLowerCase() !== query.toLowerCase()) return;

    // Address fallback: if no city/town results, try broader search
    if (results.length === 0) {
      results = await API.fetchGeocodeFallback(query, biasLat, biasLon);
    }

    // Check if dropdown is still open and query still matches
    if (generation !== _geocodeGeneration || !dom.dropdown.classList.contains('active')) return;
    const currentQuery = dom.dropdownSearch.value.trim().toLowerCase();
    if (currentQuery !== query.toLowerCase()) return;

    // Remove loading indicator
    const loading = document.getElementById('geocodeLoading');
    if (loading) loading.remove();

    if (results.length === 0) return;

    // Filter out results that match existing predefined stops
    const predefinedIds = new Set(allStops.map(s => s.name.toLowerCase() + '|' + s.region));
    const filtered = results.filter(r => !predefinedIds.has(r.name.toLowerCase() + '|' + r.region));
    if (filtered.length === 0) return;

    // Add geocode section header
    const header = document.createElement('li');
    header.className = 'dropdown-section-header';
    header.textContent = results[0].isNearestCity ? 'Nearest city' : 'More results';
    dom.dropdownList.appendChild(header);

    for (const loc of filtered) {
      dom.dropdownList.appendChild(createStopLi(loc, 'geocode-result'));
    }
  }

  function selectCurrentLocation() {
    if (!userLocation) return;
    _prefsOrHashSetOrigin = true;
    const city = userLocation.city;
    const stop = city || {
      id: `current-${Date.now()}`,
      name: userLocation.nearestStop?.name || 'Current Location',
      region: userLocation.nearestStop?.region || '',
      country: userLocation.nearestStop?.region ? ((['AB','BC','SK','MB','ON','QC','NB','NS','PE','NL','YT'].includes(userLocation.nearestStop.region)) ? 'CA' : 'US') : '',
      lat: userLocation.lat,
      lon: userLocation.lon,
      source: 'geolocation',
      displayName: 'Current Location',
    };
    stop.source = 'geolocation';
    stop.displayName = city?.displayName || `${_esc(stop.name)}, ${stop.region}`.replace(/, $/, '') || 'Current Location';

    if (dropdownTarget === 'from') {
      fromStop = stop;
    } else {
      toStop = stop;
    }

    saveHistory(stop);
    closeDropdown();
    updateRouteDisplay();
    updateRoute();
    loadCameras();
    updateHash();
    savePrefs();
  }

  function selectStop(stop) {
    _prefsOrHashSetOrigin = true;
    // Accept either a stop object or a stop ID
    if (typeof stop === 'string') {
      stop = allStops.find(s => s.id === stop);
      if (!stop) return;
    }

    if (dropdownTarget === 'from') {
      fromStop = stop;
    } else {
      toStop = stop;
    }

    saveHistory(stop);

    closeDropdown();
    resetToOverview();
    updateRouteDisplay();
    updateRoute();
    loadCameras();
    updateHash();
    savePrefs();
  }

  function swapStops() {
    _prefsOrHashSetOrigin = true;
    const temp = fromStop;
    fromStop = toStop;
    toStop = temp;
    resetToOverview();
    updateRouteDisplay();
    updateRoute();
    loadCameras();
    applyFilters();
    updateHash();
    savePrefs();
    if (fromStop) saveHistory(fromStop);
    if (toStop) saveHistory(toStop);

    // Animate the swap button with wind-up and bounce
    dom.swapBtn.classList.remove('animating');
    // Force reflow so re-adding the class restarts the animation
    void dom.swapBtn.offsetWidth;
    dom.swapBtn.classList.add('animating');
    dom.swapBtn.addEventListener('animationend', function handler() {
      dom.swapBtn.classList.remove('animating');
      dom.swapBtn.style.transform = '';
      dom.swapBtn.removeEventListener('animationend', handler);
    });
  }

  function updateRouteDisplay() {
    if (fromStop) {
      dom.fromValue.textContent = fromStop.displayName || `${fromStop.name}, ${fromStop.region}`;
    }
    if (toStop) {
      dom.toValue.textContent = toStop.displayName || `${toStop.name}, ${toStop.region}`;
    }
  }

  function _isCustomRoute() {
    return (fromStop?.source && fromStop.source !== 'predefined') ||
           (toStop?.source && toStop.source !== 'predefined');
  }

  function updateRoute() {
    if (!fromStop || !toStop) return;

    const customRoute = _isCustomRoute();
    _routeLoad?.controller.abort();
    _routeLoad = { controller: new AbortController(), loading: new Set(), loaded: new Set() };
    _cameraSources.clear();
    _savedImageAt = 0;
    const generation = ++_routeGeneration; // Cancel any in-flight loads from previous route

    // Reset incident baseline for new route — next poll will seed the
    // seen set with current incidents, then only notify about new ones
    _clearSeenIncidents();

    if (customRoute || !routeData) {
      // Custom locations: just use origin + destination, OSRM provides the path
      currentWaypoints = [fromStop, toStop];
    } else {
      // Both predefined: use existing route-finding logic
      currentWaypoints = Cameras.findRoute(routeData, fromStop.id, toStop.id);
    }

    currentRouteGeometry = null; // Reset until OSRM geometry loads
    API.setRouteGeometry(null);
    _lastFilteredIds = ''; // Reset so filters re-render for new route
    _hasZoomedForScroll = false; // Reset so map auto-zooms to visible cameras
    TripMap.drawRoute(currentWaypoints);
    const viewKey = currentWaypoints.map(p => `${p.lat},${p.lon}`).join('|') + `:${fromStop.id}:${toStop.id}`;
    const restored = TripMap.setViewKey(viewKey, generation === 1);
    if (restored) {
      _userHasInteractedWithMap = true;
      _hasZoomedForScroll = true;
    } else TripMap.fitToRoute(currentWaypoints, { paddingBottom: sheetPeekPadding() });

    // Fetch precise OSRM road geometry for filtering (in parallel with camera loading)
    TripMap.fetchRoadGeometry(currentWaypoints)
      .then(latlngs => {
        if (generation !== _routeGeneration) return; // Stale — route changed since
        // Convert [lat, lon] arrays to {lat, lon} objects for cameras.js
        currentRouteGeometry = latlngs.map(p => ({ lat: p[0], lon: p[1] }));
        // Share geometry with API for California district optimization
        API.setRouteGeometry(currentRouteGeometry);
        // Road geometry may pass through regions missed by the straight line.
        _incidentReducedPath = null;
        _incidentRegions = null;
        _lastFilteredIds = '';
        applyFilters();
        loadCamerasForGeometry(generation);
      })
      .catch(e => {
        if (generation !== _routeGeneration) return;
        console.warn('Could not fetch route geometry for filtering:', e.message);
      });
  }

  // Interpolate points along a straight line for rough region detection
  // when OSRM geometry isn't available yet
  function _interpolateWaypoints(waypoints, numPoints) {
    if (waypoints.length >= numPoints || waypoints.length < 2) return waypoints;
    const result = [];
    const count = Math.max(1, Math.ceil(numPoints / (waypoints.length - 1)));
    for (let i = 0; i < waypoints.length - 1; i++) {
      const a = waypoints[i], b = waypoints[i + 1];
      for (let j = 0; j < count; j++) {
        const t = j / count;
        result.push({ lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * (b.lon - a.lon) });
      }
    }
    result.push(waypoints[waypoints.length - 1]);
    return result;
  }

  // Primary camera loading path for custom routes. Called immediately with
  // straight-line waypoints, then OSRM geometry re-filters when it arrives.
  async function loadCamerasForGeometry(generation, force = false) {
    const state = _routeLoad;
    if (!state || state.controller.signal.aborted) return;
    try {
      const path = currentRouteGeometry || currentWaypoints;
      if (!path?.length) return;
      const detectionPath = path.length < 10 ? _interpolateWaypoints(path, 50) : path;
      const detected = await API.getRegionsForRoute(detectionPath);
      if (generation !== _routeGeneration) return;
      const regions = new Set([fromStop?.region, ...detected, toStop?.region].filter(r => API.hasRegion(r)));
      const needed = new Set([...regions].filter(r => !state.loading.has(r) && (force || !state.loaded.has(r))));
      if (!needed.size) { _loadingCameras = state.loading.size > 0; return; }
      needed.forEach(r => state.loading.add(r));
      _loadingCameras = true;
      const debounce = _debouncedApplyFilters(generation, 100);
      await API.fetchProgressive((region, result) => {
        if (generation !== _routeGeneration) return;
        _cameraSources.set(region, result);
        if (result.data?.length) {
          const next = new Map(allCameras.filter(c => c.region !== region).map(c => [c.id, c]));
          result.data.forEach(c => next.set(c.id, c));
          allCameras = [...next.values()];
        }
        debounce.schedule();
        updateOnlineStatus();
      }, needed, { signal: state.controller.signal, force });
      debounce.flush();
      if (generation !== _routeGeneration) return;
      needed.forEach(r => { state.loading.delete(r); state.loaded.add(r); });
      _loadingCameras = state.loading.size > 0;
      applyFilters();
      if (!_loadingCameras) dom.skeletonList.classList.add('hidden');
      requestAnimationFrame(() => _openCameraFromHash());
    } catch (e) {
      if (generation !== _routeGeneration) return;
      console.warn('Camera loading failed:', e.message);
      state.loading.clear();
      _loadingCameras = false;
      applyFilters();
      dom.skeletonList.classList.add('hidden');
    }
  }

  // ── Highlight + scroll helper ───────────────────────────────

  function highlightCard(card) {
    if (!card) return;
    // Scroll only the camera list. scrollIntoView also moves the document
    // behind Safari's controls and can shift the entire map/sheet.
    const list = dom.cameraList;
    const bounds = list.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, window.innerHeight);
    let delta = 0;
    if (rect.top < bounds.top || rect.height > bottom - bounds.top) {
      delta = rect.top - bounds.top;
    } else if (rect.bottom > bottom) {
      delta = rect.bottom - bottom;
    }
    if (delta) list.scrollTo({ top: list.scrollTop + delta, behavior: 'smooth' });
    card.classList.add('highlighted');
    setTimeout(() => card.classList.remove('highlighted'), 2000);
  }

  // ── Geolocation helpers ─────────────────────────────────────

  function updateUserLocation(pos) {
    const { latitude, longitude } = pos.coords;
    TripMap.showUserLocation(latitude, longitude);
    const nearest = allStops.length > 0 ? Cameras.nearestStop(latitude, longitude, allStops) : null;
    userLocation = { lat: latitude, lon: longitude, nearestStop: nearest };
    _lastGeoUpdateTime = Date.now();
    return { latitude, longitude };
  }

  function refreshLocationOnResume() {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - _lastGeoUpdateTime < GEO_THROTTLE_MS) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => { updateUserLocation(pos); },
      () => {},
      GEO_OPTS
    );
  }

  function snapToCurrentLocation() {
    const cards = dom.cameraList.querySelectorAll('.camera-card');

    if (!userLocation) {
      highlightCard(cards[0]);
      return;
    }

    const { lat, lon } = userLocation;
    const camById = new Map(filteredCameras.map(c => [c.id, c]));
    let nearestCard = null;
    let minDist = Infinity;

    for (const card of cards) {
      const cam = camById.get(card.dataset.id);
      if (!cam) continue;
      const d = Cameras.haversine(lat, lon, cam.lat, cam.lon);
      if (d < minDist) {
        minDist = d;
        nearestCard = card;
      }
    }

    highlightCard(nearestCard);
    TripMap.panTo(userLocation.lat, userLocation.lon);
  }

  // ── URL Hash ─────────────────────────────────────────────────

  // Encode a stop for the URL hash
  function encodeStopForHash(stop) {
    if (!stop) return '';
    // Predefined stop: just the id
    if (!stop.source || stop.source === 'predefined') return stop.id;
    // Custom: lat,lon,name,region
    return `${stop.lat.toFixed(4)},${stop.lon.toFixed(4)},${encodeURIComponent(stop.name)},${stop.region}`;
  }

  // Decode a stop from the URL hash
  function decodeStopFromHash(val) {
    if (!val) return null;
    // Check if it's a predefined stop id first
    const predefined = allStops.find(s => s.id === val);
    if (predefined) return predefined;
    // Try parsing as lat,lon,name,region
    const parts = val.split(',');
    if (parts.length >= 4) {
      const lat = parseFloat(parts[0]);
      const lon = parseFloat(parts[1]);
      const rawName = parts.slice(2, -1).join(',');
      let name = rawName;
      try { name = decodeURIComponent(rawName); } catch { /* tolerate literal percent signs */ }
      const region = parts[parts.length - 1].toUpperCase();
      if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && /^[A-Z]{2}$/.test(region)) {
        return {
          id: `custom-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${region}`,
          name, region, lat, lon,
          country: ['AB','BC','SK','MB','ON','QC','NB','NS','PE','NL','YT'].includes(region) ? 'CA' : 'US',
          source: 'geocode',
          displayName: `${name}, ${region}`,
        };
      }
    }
    return null;
  }

  function parseHash() {
    const hash = window.location.hash.slice(1);
    if (!hash) return;
    const params = new URLSearchParams(hash);
    const from = params.get('from');
    const to = params.get('to');
    if (from) fromStop = decodeStopFromHash(from);
    if (to) toStop = decodeStopFromHash(to);
    if (fromStop) _prefsOrHashSetOrigin = true;
  }

  function updateHash() {
    if (fromStop && toStop) {
      let hash = `from=${encodeStopForHash(fromStop)}&to=${encodeStopForHash(toStop)}`;
      // Preserve camera param if modal is open
      const camId = _getCameraIdFromHash();
      if (camId) hash += `&camera=${camId}`;
      window.location.hash = hash;
    }
  }


  // ── Camera Loading ───────────────────────────────────────────

  async function loadCameras(force = false) {
    const generation = _routeGeneration;
    const saved = API.getCachedImmediate(null);
    if (saved?.length) allCameras = saved;
    else allCameras = [];
    _loadingCameras = true;
    _lastFilteredIds = '';
    applyFilters();
    if (!filteredCameras.length) dom.skeletonList.classList.remove('hidden');
    if (!sheetRevealed && !isWideLayout()) peekSheet();
    await loadCamerasForGeometry(generation, force);
    if (generation !== _routeGeneration) return;
    _loadingCameras = _routeLoad?.loading.size > 0;
    applyFilters();
    if (!_loadingCameras) dom.skeletonList.classList.add('hidden');
  }

  let _lastFilteredIds = ''; // Track last rendered set to skip no-op re-renders

  function applyFilters() {
    // Use OSRM geometry with tight buffer when available, fall back to waypoints
    const useGeometry = currentRouteGeometry && currentRouteGeometry.length > 0;
    const filterPath = useGeometry ? currentRouteGeometry : currentWaypoints;
    // OSRM geometry: 1km (road-level precision). Predefined waypoints: use configured
    // buffer. Straight-line (2 waypoints, no geometry): 5km to avoid catching
    // cameras on parallel highways near the route endpoints.
    const buffer = useGeometry ? 1
      : (currentWaypoints.length > 2 ? (routeData?.corridorBuffer || 25) : 5);

    // The segment index makes exact road geometry cheap to query; keep all
    // bends for camera inclusion and reuse its positions for sorting.
    const reducedPath = filterPath;

    // Filter by corridor
    let cameras = reducedPath.length > 0
      ? Cameras.filterByCorridor(allCameras, reducedPath, buffer)
      : allCameras;

    // Quick check: skip expensive sort+render if camera set hasn't changed.
    // Always re-render when empty so the "No cameras found" state can appear.
    const idSet = JSON.stringify(cameras);
    if (cameras.length > 0 && idSet === _lastFilteredIds) {
      return; // Same cameras — no sort or DOM work needed
    }

    // Sort by route order
    if (reducedPath.length > 0) {
      cameras = Cameras.sortByRoute(cameras, reducedPath);
    }
    _lastFilteredIds = idSet;

    filteredCameras = cameras;

    // Cluster nearby cameras and sort each cluster by travel direction
    const sortPath = reducedPath.length > 0 ? reducedPath : currentWaypoints;
    // Detect if user is traveling opposite to the waypoint order.
    // Waypoints are always in geographic route order; if fromStop is closer
    // to the end of the waypoints, the travel direction is reversed.
    let reversed = false;
    if (fromStop && sortPath.length >= 2) {
      const first = sortPath[0];
      const last = sortPath[sortPath.length - 1];
      const dFromFirst = Cameras.haversine(fromStop.lat, fromStop.lon, first.lat, first.lon);
      const dFromLast = Cameras.haversine(fromStop.lat, fromStop.lon, last.lat, last.lon);
      reversed = dFromLast < dFromFirst;
    }
    filteredClusters = Cameras.clusterCameras(cameras);
    // Reverse cluster order so the list matches travel direction (origin → destination)
    if (reversed) filteredClusters.reverse();
    _clusterByCamId = new Map();
    filteredClusters.forEach((cluster, idx) => {
      if (sortPath.length >= 2) {
        Cameras.sortClusterByTravelDirection(cluster, sortPath, reversed);
      }
      cluster.cameras.forEach(cam => _clusterByCamId.set(cam.id, idx));
    });

    renderCameraList(filteredClusters);
    TripMap.setMarkers(cameras, onMarkerClick);

    // Auto-peek the bottom sheet on narrow viewports once cameras are available
    if (!sheetRevealed && !isWideLayout() && cameras.length > 0) {
      peekSheet();
    }
  }

  // ── Camera List Rendering ────────────────────────────────────

  function removeCameraCards() {
    const cards = dom.cameraList.querySelectorAll('.camera-card, .empty-state');
    cards.forEach(c => c.remove());
  }

  function formatTimeSince(dateStr, nowMs, compact) {
    if (!dateStr && !compact) return '';
    const ts = typeof dateStr === 'number' ? dateStr : new Date(dateStr).getTime();
    if (Number.isNaN(ts)) return '';
    const diffMs = (nowMs || Date.now()) - ts;
    if (diffMs < 0) return '';
    const mins = Math.floor(diffMs / 60000);
    if (compact) {
      if (mins < 1) return 'just now';
      if (mins < 60) return `${mins}m ago`;
      const hours = Math.floor(mins / 60);
      if (hours < 24) return `${hours}h ago`;
      return `${Math.floor(hours / 24)}d ago`;
    }
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins === 1 ? '1 minute ago' : `${mins} minutes ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
    const days = Math.floor(hours / 24);
    return days === 1 ? '1 day ago' : `${days} days ago`;
  }

  function buildCameraCard(cam, index, showRegion, nowMs) {
    const card = document.createElement('div');
    card.dataset.id = cam.id;
    card.style.animationDelay = `${Math.min(index * 30, 300)}ms`;

    const hasImage = cam.imageUrl && cam.status === 'active';
    const regionBadge = showRegion ? `<span class="thumb-region ${_esc(cam.region)}">${_esc(cam.region)}</span>` : '';

    if (hasImage) {
      card.className = 'camera-card';
      const imgSrc = cam.thumbnailUrl || cam.imageUrl;
      card.innerHTML = `
        <div class="camera-thumb">
          <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
               data-src="${_esc(imgSrc)}" data-camera-id="${_esc(cam.id)}"
               alt="${_esc(cam.name)}"
               width="640" height="360"
               loading="lazy">
          <div class="thumb-overlay">
            ${regionBadge}
            <div class="camera-name">${_esc(cam.name)}</div>
            ${cam.temperature != null ? `<span class="thumb-temp">${Math.round(cam.temperature)}°C</span>` : ''}
            ${cam.lastUpdated ? `<span class="thumb-updated" data-updated="${_esc(cam.lastUpdated)}">${formatTimeSince(cam.lastUpdated, nowMs)}</span>` : ''}
          </div>
        </div>
      `;
      card.addEventListener('click', () => openModal(cam, null, card));
      card.addEventListener('mouseenter', () => {
        _hoveredCameraId = cam.id;
        TripMap.hoverMarker(cam.id);
      });
      card.addEventListener('mouseleave', () => {
        _hoveredCameraId = null;
        TripMap.unhoverMarker();
      });
    } else {
      card.className = 'camera-card camera-card-disabled';
      card.innerHTML = `
        ${regionBadge}
        <span class="camera-name">${_esc(cam.name)}</span>
        <span class="camera-highway-inline">${_esc(cam.highway)}${cam.direction ? ' · ' + cam.direction : ''}</span>
        <span class="camera-status offline"><span class="status-dot"></span>Offline</span>
      `;
    }

    return card;
  }

  // Build a paginated cluster card with scroll-snap slides for each camera
  function buildClusterCard(cluster, index, showRegion, nowMs) {
    const cams = cluster.cameras;
    const firstCam = cams[0];
    const card = document.createElement('div');
    card.className = 'camera-card cluster-card';
    card.dataset.id = firstCam.id; // primary camera id for map sync
    card.dataset.clusterIds = cams.map(c => c.id).join(',');
    card.style.animationDelay = `${Math.min(index * 30, 300)}ms`;

    const regionBadge = showRegion ? `<span class="thumb-region ${_esc(firstCam.region)}">${_esc(firstCam.region)}</span>` : '';

    // Build slides HTML
    const slidesHtml = cams.map((cam, i) => {
      const imgSrc = cam.thumbnailUrl || cam.imageUrl;
      // Only show direction label if meaningful and not already in the camera name
      const dir = cam.direction || '';
      const nameLower = cam.name.toLowerCase();
      const showDir = dir && dir.toLowerCase() !== 'unknown' && !nameLower.includes(dir.toLowerCase());
      return `
        <div class="cluster-slide" data-cam-id="${cam.id}" data-slide-idx="${i}">
          <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
               data-src="${_esc(imgSrc)}" data-camera-id="${_esc(cam.id)}"
               alt="${_esc(cam.name)}"
               width="640" height="360"
               loading="lazy">
          <div class="thumb-overlay">
            ${i === 0 ? regionBadge : (showRegion ? `<span class="thumb-region ${_esc(cam.region)}">${_esc(cam.region)}</span>` : '')}
            <div class="camera-name">${_esc(cam.name)}${showDir ? ` <span class="cluster-direction">${_esc(dir)}</span>` : ''}</div>
            ${cam.temperature != null ? `<span class="thumb-temp">${Math.round(cam.temperature)}°C</span>` : ''}
            ${cam.lastUpdated ? `<span class="thumb-updated" data-updated="${_esc(cam.lastUpdated)}">${formatTimeSince(cam.lastUpdated, nowMs)}</span>` : ''}
          </div>
        </div>
      `;
    }).join('');

    // Dot indicators
    const dotsHtml = cams.map((_, i) =>
      `<button class="cluster-dot${i === 0 ? ' active' : ''}" data-idx="${i}" aria-label="Camera ${i + 1} of ${cams.length}"></button>`
    ).join('');

    card.innerHTML = `
      <div class="camera-thumb cluster-thumb">
        <div class="cluster-track">${slidesHtml}</div>
        <button class="cluster-arrow cluster-arrow-prev" aria-label="Previous camera" style="display:none">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <button class="cluster-arrow cluster-arrow-next" aria-label="Next camera">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>
        </button>
        <div class="cluster-dots">${dotsHtml}</div>
      </div>
    `;

    // ── Pagination state & logic ──
    const track = card.querySelector('.cluster-track');
    const dots = card.querySelectorAll('.cluster-dot');
    const prevBtn = card.querySelector('.cluster-arrow-prev');
    const nextBtn = card.querySelector('.cluster-arrow-next');
    let currentPage = 0;

    function goToPage(page) {
      if (page < 0 || page >= cams.length) return;
      currentPage = page;
      card.dataset.page = String(page);
      loadListImage(track.children[page].querySelector("img"));
      track.style.transform = `translateX(-${page * 100}%)`;
      dots.forEach((d, i) => d.classList.toggle('active', i === page));
      prevBtn.style.display = page === 0 ? 'none' : '';
      nextBtn.style.display = page === cams.length - 1 ? 'none' : '';
      // Update card's primary data-id for map sync
      card.dataset.id = cams[page].id;
    }

    prevBtn.addEventListener('click', (e) => { e.stopPropagation(); goToPage(currentPage - 1); });
    nextBtn.addEventListener('click', (e) => { e.stopPropagation(); goToPage(currentPage + 1); });
    dots.forEach(dot => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        goToPage(parseInt(dot.dataset.idx));
      });
    });

    // ── Trackpad two-finger horizontal swipe ──
    // Page once per gesture, then lock until inertia dies.
    // Uses idle-based unlock: only re-arms after 300ms of no wheel events,
    // so macOS trackpad inertia can never trigger a second page change.
    let wheelAccumX = 0;
    let wheelLocked = false;
    let wheelIdleTimer = null;
    const clusterThumb = card.querySelector('.cluster-thumb');

    clusterThumb.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      e.preventDefault();
      e.stopPropagation();

      // Every event resets the idle timer; unlock after 300ms of silence
      clearTimeout(wheelIdleTimer);
      wheelIdleTimer = setTimeout(() => { wheelAccumX = 0; wheelLocked = false; }, 300);

      if (wheelLocked) return;

      wheelAccumX += e.deltaX;

      if (Math.abs(wheelAccumX) >= 60) {
        const dir = wheelAccumX > 0 ? 1 : -1;
        const targetPage = currentPage + dir;

        // Lock immediately — all subsequent inertia events are ignored
        wheelAccumX = 0;
        wheelLocked = true;

        if (targetPage < 0 || targetPage >= cams.length) {
          // Rubber band — shift track slightly then spring back
          const rubberPx = dir * -30;
          track.style.transition = 'none';
          track.style.transform = `translateX(calc(-${currentPage * 100}% + ${rubberPx}px))`;
          requestAnimationFrame(() => {
            track.style.transition = 'transform 0.35s var(--spring-bounce)';
            track.style.transform = `translateX(-${currentPage * 100}%)`;
          });
        } else {
          goToPage(targetPage);
        }
      }
    }, { passive: false });

    // ── Touch swipe ──
    let touchStartX = 0;
    let touchStartY = 0;
    let swiping = false;

    track.addEventListener('touchstart', (e) => {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      swiping = false;
    }, { passive: true });

    track.addEventListener('touchmove', (e) => {
      const dx = e.touches[0].clientX - touchStartX;
      const dy = e.touches[0].clientY - touchStartY;
      // Lock to horizontal if mostly horizontal
      if (!swiping && Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 10) {
        swiping = true;
      }
      if (swiping) {
        e.preventDefault();
      }
    }, { passive: false });

    track.addEventListener('touchend', (e) => {
      if (!swiping) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      if (dx < -40) goToPage(currentPage + 1);
      else if (dx > 40) goToPage(currentPage - 1);
    }, { passive: true });

    // ── Click opens modal for current page camera ──
    card.addEventListener('click', () => {
      openModal(cams[currentPage], cluster, card);
    });

    // ── Hover / focus map sync ──
    card.addEventListener('mouseenter', () => {
      _hoveredCameraId = cams[currentPage].id;
      TripMap.hoverMarker(cams[currentPage].id);
    });
    card.addEventListener('mouseleave', () => {
      _hoveredCameraId = null;
      TripMap.unhoverMarker();
    });

    return card;
  }

  let _pendingRenderRaf = null;

  function renderCameraList(clusters) {
    const listTop = dom.cameraList.getBoundingClientRect().top;
    const previousCards = [...dom.cameraList.querySelectorAll('.camera-card')];
    const oldScroll = dom.cameraList.scrollTop;
    const anchor = previousCards.find(card => card.getBoundingClientRect().bottom > listTop);
    const anchorId = anchor?.dataset.id;
    const anchorOffset = anchor ? anchor.getBoundingClientRect().top - listTop : 0;
    const reusable = new Map(previousCards.map(card => [card.dataset.renderKey, card]));
    _mapInitiatedScroll = true;
    removeCameraCards();
    if (_pendingRenderRaf) { cancelAnimationFrame(_pendingRenderRaf); _pendingRenderRaf = null; }

    // Flatten for counting / empty check
    const totalCameras = clusters.reduce((n, cl) => n + cl.cameras.length, 0);

    // Hide skeleton immediately so camera cards aren't pushed below the peek viewport
    if (totalCameras > 0) {
      dom.skeletonList.classList.add('hidden');
    }

    if (totalCameras === 0) {
      _mapInitiatedScroll = false;
      if (_loadingCameras) return;
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `
        <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
          <circle cx="12" cy="13" r="4"/>
        </svg>
        <h3>${[..._cameraSources.values()].some(r => r.error) ? "Camera services unavailable" : "No cameras found"}</h3>
        <p>Saved cameras appear when available. Retry when service improves.</p>
        <button class="retry-cameras" type="button">Retry cameras</button>
      `;
      empty.querySelector('button').addEventListener('click', () => loadCameras(true));
      dom.cameraList.appendChild(empty);
      return;
    }

    // Only show region badges when cameras span multiple regions
    const regions = new Set(filteredCameras.map(c => c.region));
    const showRegion = regions.size > 1;

    // Render first batch immediately for fast initial paint
    const firstBatch = clusters.slice(0, INITIAL_RENDER_BATCH);
    const restBatch = clusters.slice(INITIAL_RENDER_BATCH);
    const nowMs = Date.now();

    const makeCard = (cluster, index) => {
      const key = JSON.stringify([showRegion, cluster.cameras]);
      const existing = reusable.get(key);
      if (existing) return existing;
      const card = cluster.cameras.length === 1 ? buildCameraCard(cluster.cameras[0], index, showRegion, nowMs)
        : buildClusterCard(cluster, index, showRegion, nowMs);
      card.dataset.renderKey = key;
      return card;
    };
    const restoreScroll = () => {
      const card = anchorId && [...dom.cameraList.querySelectorAll('.camera-card')].find(c => c.dataset.id === anchorId);
      dom.cameraList.scrollTop = card ? dom.cameraList.scrollTop + card.getBoundingClientRect().top - listTop - anchorOffset : oldScroll;
      requestAnimationFrame(() => { _mapInitiatedScroll = false; });
    };
    const fragment = document.createDocumentFragment();
    firstBatch.forEach((cluster, i) => fragment.appendChild(makeCard(cluster, i)));
    dom.cameraList.appendChild(fragment);
    if (!restBatch.length) restoreScroll();

    // Defer remaining cards to next frame so UI is interactive sooner
    if (restBatch.length > 0) {
      _pendingRenderRaf = requestAnimationFrame(() => {
        _pendingRenderRaf = null;
        const restFragment = document.createDocumentFragment();
        restBatch.forEach((cluster, i) => restFragment.appendChild(makeCard(cluster, INITIAL_RENDER_BATCH + i)));
        dom.cameraList.appendChild(restFragment);
        restoreScroll();

        // Re-setup observers for the new cards
        setupLazyLoading();
        setupScrollTracking(filteredCameras);
        prefetchUpcoming(filteredCameras);
      });
    }

    // Setup observers for first batch immediately
    setupLazyLoading();
    setupScrollTracking(filteredCameras);
    prefetchUpcoming(filteredCameras);

    // On wide layout, auto-zoom map to show cameras visible in the list
    if (isWideLayout() && !_hasZoomedForScroll && !_userHasInteractedWithMap) {
      requestAnimationFrame(() => {
        _hasZoomedForScroll = true;
        const listRect = dom.cameraList.getBoundingClientRect();
        const visIds = new Set();
        for (const card of dom.cameraList.querySelectorAll('.camera-card')) {
          const rect = card.getBoundingClientRect();
          if (rect.top < listRect.bottom && rect.bottom > listRect.top) {
            visIds.add(card.dataset.id);
          }
        }
        if (visIds.size > 0) {
          TripMap.fitToVisible(visIds);
        }
      });
    }
  }

  // Time-bucketed cache key: same URL reused within each bucket so SW cache hits.
  // On good connections: 5-min buckets. On slow/offline: 30-min buckets.
  function cacheBustUrl(src) {
    const bucketMs = 5 * 60 * 1000;
    const bucket = Math.floor(Date.now() / bucketMs) * bucketMs;
    const url = new URL(src, window.location.href);
    url.searchParams.set('_t', String(bucket));
    return url.href;
  }

  function loadListImage(img, force = false) {
    if (!img || (!img.dataset.src && !force)) return;
    const original = img.dataset.src || img.dataset.originalSrc;
    if (!original) return;
    img.dataset.originalSrc = original;
    img.loading = 'eager';
    img.onload = null;
    img.onerror = () => { img.onerror = null; img.src = 'img/placeholder.svg'; img.alt += ' — image unavailable'; };
    const url = new URL(cacheBustUrl(original), window.location.href);
    if (force) { url.searchParams.set('_fresh', '1'); url.searchParams.set('_t', String(Date.now())); }
    if (typeof CameraTimeline === 'undefined' || !CameraTimeline.show(img, url.href, img.dataset.cameraId, true)) img.src = url.href;
    img.removeAttribute('data-src');
  }
  let _lazyObserver = null;
  function setupLazyLoading() {
    if (_lazyObserver) _lazyObserver.disconnect();
    // Observe cards, not all the horizontally hidden slides. Loading every
    // direction of a camera cluster can saturate a weak mobile connection.
    const cards = dom.cameraList.querySelectorAll('.camera-card');
    const loadCard = card => {
      const slides = card.querySelectorAll('.cluster-slide');
      const img = slides.length ? slides[Number(card.dataset.page) || 0].querySelector('img') : card.querySelector('img');
      loadListImage(img);
    };
    if ('IntersectionObserver' in window) {
      _lazyObserver = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) {
          loadCard(entry.target);
          _lazyObserver.unobserve(entry.target);
        }
      }, { root: dom.cameraList, rootMargin: getLazyMargin() });
      cards.forEach(card => _lazyObserver.observe(card));
    } else cards.forEach(loadCard);
  }

  // Lazy-load rootMargin: load more ahead on fast connections, less on slow
  function getLazyMargin() {
    if (isSlowConnection()) return '50px';   // Conservative on slow connections
    return navigator.connection ? '250px' : '100px';                           // Aggressive prefetch on fast connections
  }

  // ── Prefetch upcoming camera images into SW cache ────────────

  function prefetchUpcoming(cameras) {
    // On slow connections, skip prefetching to save bandwidth
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (isSlowConnection() || !conn || conn.downlink < 5) return;

    // Prefetch thumbnails for the first N cameras that haven't loaded yet
    const PREFETCH_COUNT = 6;
    const activeCameras = cameras
      .filter(c => c.imageUrl && c.status === 'active')
      .slice(0, INITIAL_RENDER_BATCH + PREFETCH_COUNT);

    // Use low-priority link prefetch hints for cameras just beyond the viewport
    const existing = document.querySelectorAll('link[data-prefetch-cam]');
    existing.forEach(el => el.remove());

    activeCameras.slice(INITIAL_RENDER_BATCH).forEach(cam => {
      const src = cam.thumbnailUrl || cam.imageUrl;
      const link = document.createElement('link');
      link.rel = 'prefetch';
      link.as = 'image';
      link.href = cacheBustUrl(src);
      link.dataset.prefetchCam = '1';
      document.head.appendChild(link);
    });
  }

  // ── Scroll Tracking (highlight markers for visible cards) ────

  let scrollTrackingObserver = null;
  let _scrollTrackingHandler = null;
  let _hasZoomedForScroll = false;    // true once initial zoom-to-visible is done (one-time)

  function isWideLayout() {
    return window.matchMedia('(min-width: 769px)').matches;
  }

  /** Bottom padding for fitToRoute so the route clears the peeking sheet. */
  function sheetPeekPadding() {
    return (!isWideLayout() && !sheetRevealed) ? 140 : 40;
  }

  function setupScrollTracking(cameras) {
    if (scrollTrackingObserver) scrollTrackingObserver.disconnect();
    if (_scrollTrackingHandler) {
      dom.cameraList.removeEventListener('scroll', _scrollTrackingHandler);
      _scrollTrackingHandler = null;
    }
    if (!('IntersectionObserver' in window)) return;

    const visibleIds = new Set();

    scrollTrackingObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = entry.target.dataset.id;
        if (entry.isIntersecting) {
          visibleIds.add(id);
        } else {
          visibleIds.delete(id);
        }
      }
      TripMap.highlightVisible(visibleIds);
    }, {
      root: dom.cameraList,
      rootMargin: '0px',
      threshold: 0.5,
    });

    const cards = dom.cameraList.querySelectorAll('.camera-card');
    cards.forEach(card => scrollTrackingObserver.observe(card));

    // Focused camera tracking: find the card closest to center and sync map.
    // On very first scroll, smoothly fly to fit visible cameras.
    // After that, only ever pan.
    let focusDebounce = null;
    _scrollTrackingHandler = () => {
      if (_mapInitiatedScroll) return;
      if (!isWideLayout() && !sheetRevealed) return;

      if (!_hasZoomedForScroll) {
        _hasZoomedForScroll = true;
        // One-time: instantly zoom to fit cameras visible in the list
        const listRect = dom.cameraList.getBoundingClientRect();
        const visIds = new Set();
        for (const card of dom.cameraList.querySelectorAll('.camera-card')) {
          const rect = card.getBoundingClientRect();
          if (rect.top < listRect.bottom && rect.bottom > listRect.top) {
            visIds.add(card.dataset.id);
          }
        }
        if (visIds.size > 0) {
          TripMap.fitToVisible(visIds);
        }
      }

      // Update top camera marker immediately for responsiveness
      updateTopCamera();

      clearTimeout(focusDebounce);
      const gesture = _mapGestureVersion;
      focusDebounce = setTimeout(() => {
        if (gesture !== _mapGestureVersion) return;
        updateFocusedCamera();
      }, 150);
    };
    dom.cameraList.addEventListener('scroll', _scrollTrackingHandler, { passive: true });
  }

  // Find the card at the top of the visible scroll area and focus its marker.
  function updateTopCamera() {
    const listRect = dom.cameraList.getBoundingClientRect();
    const topEdge = listRect.top;
    const cards = dom.cameraList.querySelectorAll('.camera-card');

    let topCard = null;
    for (const card of cards) {
      const rect = card.getBoundingClientRect();
      // First card whose bottom is below the list top (i.e. it's visible)
      if (rect.bottom > topEdge + 10) {
        topCard = card;
        break;
      }
    }

    if (!topCard) return;
    const camId = topCard.dataset.id;
    if (camId === _topCameraId) return;
    _topCameraId = camId;

  }

  function updateFocusedCamera() {
    if (_mapInitiatedScroll) return;
    // Only auto-pan on wide layout, or narrow with sheet expanded
    if (!isWideLayout() && !sheetRevealed) return;

    const listRect = dom.cameraList.getBoundingClientRect();
    const centerY = listRect.top + listRect.height / 2;
    const cards = dom.cameraList.querySelectorAll('.camera-card');

    let closestCard = null;
    let closestDist = Infinity;

    for (const card of cards) {
      const rect = card.getBoundingClientRect();
      const cardCenter = rect.top + rect.height / 2;
      const dist = Math.abs(cardCenter - centerY);
      if (dist < closestDist) {
        closestDist = dist;
        closestCard = card;
      }
    }

    if (!closestCard) return;
    const camId = closestCard.dataset.id;
    if (camId === _focusedCameraId) return;

    // Update focused state
    const prevFocused = dom.cameraList.querySelector('.camera-card.focused');
    if (prevFocused) prevFocused.classList.remove('focused');
    closestCard.classList.add('focused');
    _focusedCameraId = camId;

    // Find the camera data and pan map to it (no zoom change)
    const cam = filteredCameras.find(c => c.id === camId);
    if (cam) {
      TripMap.highlightMarkerVisual(camId);
      TripMap.smoothPanTo(cam.lat, cam.lon);
    }
  }

  // ── Map Interactions ─────────────────────────────────────────

  function onMarkerClick(cam) {
    // Find cluster card — check both data-id and data-cluster-ids
    let card = [...dom.cameraList.querySelectorAll('.camera-card')].find(c => c.dataset.id === cam.id);
    if (!card) {
      // Camera might be a non-primary member of a cluster
      const cards = dom.cameraList.querySelectorAll('.cluster-card');
      for (const c of cards) {
        const ids = (c.dataset.clusterIds || '').split(',');
        if (ids.includes(cam.id)) { card = c; break; }
      }
    }
    if (card) {
      highlightCard(card);
    }

    // Find cluster for modal navigation
    const clusterIdx = _clusterByCamId.get(cam.id);
    const cluster = clusterIdx !== undefined ? filteredClusters[clusterIdx] : null;
    openModal(cam, cluster, card);
  }

  function toggleMap() {
    const isSat = TripMap.toggleSatellite();
    dom.mapToggle.classList.toggle('active', isSat);
  }

  let _centerMapInFlight = false;

  function centerMap() {
    if (_centerMapInFlight) return;

    if (!navigator.geolocation) {
      if (userLocation) { snapToCurrentLocation(); return; }
      if (currentWaypoints.length > 0) TripMap.fitToRoute(currentWaypoints, { paddingBottom: sheetPeekPadding() });
      setCenterMapButtonState('error');
      return;
    }

    _centerMapInFlight = true;
    setCenterMapButtonState('loading');

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        _centerMapInFlight = false;
        updateUserLocation(pos);
        snapToCurrentLocation();
        setCenterMapButtonState('idle');
      },
      () => {
        _centerMapInFlight = false;
        if (userLocation) {
          snapToCurrentLocation();
          setCenterMapButtonState('idle');
        } else {
          if (currentWaypoints.length > 0) TripMap.fitToRoute(currentWaypoints, { paddingBottom: sheetPeekPadding() });
          setCenterMapButtonState('error');
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  }

  function setCenterMapButtonState(state) {
    const btn = dom.centerMapBtn;
    if (!btn) return;
    btn.classList.remove('is-loading', 'is-error');
    if (state === 'loading') {
      btn.classList.add('is-loading');
      btn.setAttribute('aria-busy', 'true');
    } else if (state === 'error') {
      btn.classList.add('is-error');
      btn.removeAttribute('aria-busy');
      setTimeout(() => btn.classList.remove('is-error'), 1200);
    } else {
      btn.removeAttribute('aria-busy');
    }
  }

  // ── Sheet reveal / collapse ─────────────────────────────────

  function peekSheet() {
    if (isWideLayout()) return;
    dom.sheet.classList.add('peeking');
    dom.sheet.classList.remove('revealed');
    dom.cameraList.scrollTop = 0;
    dom.cameraList.style.overflowY = 'hidden';
  }

  function revealSheet() {
    if (sheetRevealed || isWideLayout()) return;
    sheetRevealed = true;
    sheetRevealedAt = Date.now();
    dom.mapContainer.style.height = 'var(--expanded-map-height)';
    dom.sheet.classList.remove('peeking');
    dom.sheet.classList.add('revealed');
    document.body.classList.add('sheet-expanded');
    dom.cameraList.scrollTop = 0;
    dom.cameraList.style.overflowY = '';
    TripMap.invalidateSize();
    const gesture = _mapGestureVersion;
    const generation = _routeGeneration;
    // After sheet transition completes, animate map to show the first visible cameras
    setTimeout(() => {
      if (!sheetRevealed || gesture !== _mapGestureVersion || generation !== _routeGeneration) return;
      TripMap.invalidateSize();
      requestAnimationFrame(() => {
        // Find the top camera card visible in the list
        const listRect = dom.cameraList.getBoundingClientRect();
        const cards = dom.cameraList.querySelectorAll('.camera-card');
        let topCamId = null;
        for (const card of cards) {
          const rect = card.getBoundingClientRect();
          if (rect.bottom > listRect.top + 10) {
            topCamId = card.dataset.id;
            break;
          }
        }
        // Pan & zoom to the focused camera's position on the route
        if (topCamId) {
          const cam = filteredCameras.find(c => c.id === topCamId);
          if (cam) {
            TripMap.panTo(cam.lat, cam.lon, 10);
            TripMap.highlightMarkerVisual(topCamId);
          }
        } else {
          // Fallback: fit to all visible cameras
          const visibleIds = new Set();
          for (const card of cards) {
            const rect = card.getBoundingClientRect();
            if (rect.top < listRect.bottom && rect.bottom > listRect.top) {
              visibleIds.add(card.dataset.id);
            }
          }
          if (visibleIds.size > 0) {
            TripMap.fitToVisible(visibleIds);
          }
        }
      });
    }, 350);
  }

  function _collapseSheetDOM() {
    sheetRevealed = false;
    dom.mapContainer.style.height = '';
    dom.sheet.classList.remove('revealed');
    dom.sheet.classList.add('peeking');
    document.body.classList.remove('sheet-expanded');
    dom.cameraList.style.overflowY = 'hidden';
    dom.cameraList.scrollTop = 0;
    TripMap.invalidateSize();
  }

  /** Reset UI to the overview/collapsed state (used when route changes). */
  function resetToOverview() {
    _hasZoomedForScroll = false;
    if (!isWideLayout() && sheetRevealed) _collapseSheetDOM();
    else dom.cameraList.scrollTop = 0;
  }

  function collapseSheet() {
    if (!sheetRevealed || isWideLayout()) return;
    _collapseSheetDOM();
    const gesture = _mapGestureVersion;
    const generation = _routeGeneration;
    setTimeout(() => {
      if (!sheetRevealed && gesture === _mapGestureVersion && generation === _routeGeneration) {
        TripMap.fitToRoute(currentWaypoints, { paddingBottom: 140 });
      }
    }, 200);
  }

  // ── List scroll interactions (reveal, pull-to-refresh) ───────

  function initListScrollExpand() {
    const list = dom.cameraList;
    const ptr = dom.pullToRefresh;
    let touchStartY = 0;
    let touchStartScrollTop = 0;
    const THRESHOLD = 30;
    const PTR_MAX = 60;
    const PTR_TRIGGER = 48;
    let triggered = false;
    let isPulling = false;
    let isRefreshing = false;

    // ── Touch events ──
    // Only a single-finger gesture starting in the list controls the sheet.
    // Map pans and pinches must stay with Leaflet for the whole gesture.

    let touchOnHandle = false;
    let touchOnList = false;
    let singleTouchGesture = false;

    document.addEventListener('touchstart', (e) => {
      if (isWideLayout()) return;
      singleTouchGesture = e.touches.length === 1;
      touchOnList = list.contains(e.target);
      touchOnHandle = dom.sheetHandle.contains(e.target);
      if (!singleTouchGesture || !touchOnList || touchOnHandle) {
        resetPull();
        return;
      }
      touchStartY = e.touches[0].clientY;
      touchStartScrollTop = list.scrollTop;
      triggered = false;
      if (!touchOnHandle && !isRefreshing && touchStartScrollTop <= 0) {
        isPulling = true;
        ptr.classList.add('pulling');
      }
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 1) {
        singleTouchGesture = false;
        resetPull();
      }
      if (isWideLayout() || triggered || touchOnHandle || !touchOnList || !singleTouchGesture) return;

      const y = e.touches[0].clientY;
      const delta = y - touchStartY; // positive = finger moving down

      if (!sheetRevealed) {
        // Collapsed: swipe up (finger moves up) reveals the sheet
        if (delta < -THRESHOLD) {
          triggered = true;
          isPulling = false;
          resetPull();
          revealSheet();
          return;
        }
        // Collapsed: swipe down (finger moves down) triggers pull-to-refresh
        if (isPulling && !isRefreshing && delta > 0) {
          const pull = Math.min(delta, PTR_MAX);
          const progress = pull / PTR_MAX;
          ptr.style.height = pull + 'px';
          ptr.style.opacity = progress;
          // Reveal ticks proportionally as user pulls
          const ticks = ptr.querySelectorAll('.ios-tick');
          const visibleCount = Math.round(progress * ticks.length);
          ticks.forEach((t, i) => { t.style.opacity = i < visibleCount ? '0.6' : '0.15'; });
          if (pull >= PTR_TRIGGER && !triggered) {
            triggered = true;
            // Start spinning and fetch immediately
            ticks.forEach(t => { t.style.opacity = ''; });
            ptr.classList.add('spinning');
            isRefreshing = true;
            const t0 = Date.now();
            doRefresh().then(() => {
              // Keep spinner visible for at least 600ms so it doesn't just flash
              const elapsed = Date.now() - t0;
              const delay = Math.max(0, 600 - elapsed);
              setTimeout(() => {
                isRefreshing = false;
                ptr.classList.remove('loading', 'spinning');
                ptr.style.height = '';
                ptr.style.opacity = '';
              }, delay);
            });
          }
        }
        return;
      }

      // Revealed & at top: swipe down collapses the sheet
      if (touchStartScrollTop <= 0 && list.scrollTop <= 0 && delta > THRESHOLD) {
        triggered = true;
        isPulling = false;
        resetPull();
        collapseSheet();
        return;
      }
    }, { passive: true });

    document.addEventListener('touchend', () => {
      singleTouchGesture = false;
      if (!isPulling) return;
      isPulling = false;

      if (isRefreshing) {
        // Transition from inline pull styles to the CSS loading state
        ptr.classList.remove('pulling');
        ptr.style.height = '';
        ptr.style.opacity = '';
        ptr.querySelectorAll('.ios-tick').forEach(t => { t.style.opacity = ''; });
        ptr.classList.add('loading');
      } else {
        resetPull();
      }
    }, { passive: true });

    document.addEventListener('touchcancel', () => {
      singleTouchGesture = false;
      resetPull();
    }, { passive: true });

    function resetPull() {
      isPulling = false;
      ptr.classList.remove('pulling', 'spinning');
      ptr.style.height = '';
      ptr.style.opacity = '';
      ptr.querySelectorAll('.ios-tick').forEach(t => { t.style.opacity = ''; });
    }

    async function doRefresh() {
      await refreshCameraData();
    }

    // ── Wheel events (trackpad / mouse) ──
    // Handle wheel gestures over the list, leaving map zoom untouched.
    let wheelAccum = 0;
    let wheelCooldown = false;
    let wheelIdleTimer = null;
    const WHEEL_THRESHOLD = 60;
    const WHEEL_IDLE_MS = 200;

    document.addEventListener('wheel', (e) => {
      // Map zoom (including trackpad pinch) belongs to Leaflet, not the sheet.
      if (isWideLayout() || e.ctrlKey || !list.contains(e.target)) return;

      // Reset idle timer on every event. Safari momentum scrolling fires
      // events long after the physical gesture, so cooldown is only cleared
      // once events fully stop — preventing momentum from the reveal gesture
      // from immediately triggering a collapse.
      clearTimeout(wheelIdleTimer);
      wheelIdleTimer = setTimeout(() => {
        wheelAccum = 0;
        wheelCooldown = false;
      }, WHEEL_IDLE_MS);

      // Sheet not yet revealed — any scroll gesture reveals it.
      // Direction-agnostic so it works with both natural and traditional
      // trackpad scrolling on macOS.
      if (!sheetRevealed) {
        if (wheelCooldown) { e.preventDefault(); return; }
        wheelAccum += Math.abs(e.deltaY);
        e.preventDefault();
        e.stopPropagation(); // prevent Leaflet map zoom
        if (wheelAccum >= WHEEL_THRESHOLD) {
          wheelAccum = 0;
          wheelCooldown = true;
          revealSheet();
        }
        return;
      }

      // Sheet is revealed — scrolling up past the top collapses it.
      // deltaY < 0 = scroll up (decrease scrollTop). When already at the top,
      // continued scroll-up means the user wants to dismiss the sheet — same
      // gesture as the touch handler's "finger moves down → collapse".
      // Grace period: ignore collapse for 600ms after reveal so momentum
      // from the reveal gesture doesn't immediately collapse.
      if (list.scrollTop <= 0 && e.deltaY < 0 && Date.now() - sheetRevealedAt > 600) {
        if (wheelCooldown) { e.preventDefault(); return; }
        wheelAccum += Math.abs(e.deltaY);
        e.preventDefault();
        e.stopPropagation();
        if (wheelAccum >= WHEEL_THRESHOLD) {
          wheelAccum = 0;
          wheelCooldown = true;
          collapseSheet();
        }
      } else {
        // Scrolling into the list or mid-list — let native scroll handle it
        wheelAccum = 0;
      }
    }, { capture: true, passive: false });
  }

  // ── Handle drag (tap & drag to reveal/collapse) ─────────────

  function initHandleDrag() {
    const handle = dom.sheetHandle;
    const sheet = dom.sheet;
    let startY = 0;
    let dragging = false;
    let didDrag = false;
    const DRAG_THRESHOLD = 30;
    let lastTapTime = 0;
    const DOUBLE_TAP_MS = 300;

    function onStart(e) {
      if (isWideLayout()) return;
      if (e.touches && e.touches.length !== 1) return;
      dragging = true;
      didDrag = false;
      startY = (e.touches ? e.touches[0] : e).clientY;
      sheet.style.transition = 'none';
      e.preventDefault();
    }

    function onMove(e) {
      if (!dragging) return;
      if (e.touches && e.touches.length !== 1) {
        dragging = false;
        sheet.style.transition = '';
        return;
      }
      const y = (e.touches ? e.touches[0] : e).clientY;
      const delta = y - startY; // positive = finger/mouse moving down

      if (sheetRevealed && delta > DRAG_THRESHOLD) {
        dragging = false;
        didDrag = true;
        sheet.style.transition = '';
        collapseSheet();
      } else if (!sheetRevealed && delta < -DRAG_THRESHOLD) {
        dragging = false;
        didDrag = true;
        sheet.style.transition = '';
        revealSheet();
      }
    }

    function onEnd() {
      if (!dragging) return;
      const tapped = !didDrag;
      dragging = false;
      didDrag = false;
      sheet.style.transition = '';

      if (tapped) {
        const now = Date.now();
        if (now - lastTapTime < DOUBLE_TAP_MS) {
          lastTapTime = 0;
          if (!sheetRevealed) revealSheet();
          snapToCurrentLocation();
        } else {
          lastTapTime = now;
        }
      }
    }

    handle.addEventListener('touchstart', onStart, { passive: false });
    handle.addEventListener('mousedown', onStart);
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('mousemove', onMove);
    document.addEventListener('touchend', onEnd);
    document.addEventListener('touchcancel', () => {
      dragging = false;
      sheet.style.transition = '';
    });
    document.addEventListener('mouseup', onEnd);
  }

  // ── Modal ────────────────────────────────────────────────────

  let _modalImageTimer = null;
  let _modalRefreshTimer = null;
  let _modalGeneration = 0;
  let _modalCluster = null; // cluster object when viewing a clustered camera
  let _modalClusterPage = 0;
  let _modalSourceCardEl = null; // reference to the card element that opened the modal
  let _flipClone = null; // the floating image clone used during FLIP animation
  let _modalOpenedViaHistory = false; // true when opened from popstate / URL parse

  // Prefer reduced motion?
  function _prefersReducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  // Find the source card element for a given camera id
  function _findSourceCard(camId) {
    let card = [...dom.cameraList.querySelectorAll('.camera-card')].find(c => c.dataset.id === camId);
    if (!card) {
      const cards = dom.cameraList.querySelectorAll('.cluster-card');
      for (const c of cards) {
        const ids = (c.dataset.clusterIds || '').split(',');
        if (ids.includes(camId)) { card = c; break; }
      }
    }
    return card;
  }

  // Get the thumbnail image element from a card
  function _getCardThumbImg(card) {
    if (!card) return null;
    // For cluster cards, find the currently visible slide's image
    const activeSlide = card.querySelectorAll('.cluster-slide')[Number(card.dataset.page) || 0];
    if (activeSlide) return activeSlide.querySelector('img');
    // For single camera cards
    return card.querySelector('.camera-thumb img');
  }

  // Check if an element is visible within the camera list viewport
  function _isCardVisible(card) {
    if (!card) return false;
    const listRect = dom.cameraList.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    return cardRect.bottom > listRect.top && cardRect.top < listRect.bottom;
  }

  function _createFlipClone(imageSrc, rect, borderRadius) {
    const clone = document.createElement('div');
    clone.className = 'modal-transition-clone';
    const img = document.createElement('img');
    img.src = imageSrc;
    clone.appendChild(img);
    clone.style.top = rect.top + 'px';
    clone.style.left = rect.left + 'px';
    clone.style.width = rect.width + 'px';
    clone.style.height = rect.height + 'px';
    clone.style.borderRadius = borderRadius;
    document.body.appendChild(clone);
    return clone;
  }

  function openModal(cam, cluster, sourceCard) {
    const generation = ++_modalGeneration;
    currentModalCamera = cam;
    _modalCluster = cluster && cluster.cameras.length > 1 ? cluster : null;
    _modalClusterPage = _modalCluster ? _modalCluster.cameras.indexOf(cam) : 0;
    if (_modalClusterPage < 0) _modalClusterPage = 0;

    // Find the source card if not provided
    if (!sourceCard) sourceCard = _findSourceCard(cam.id);
    _modalSourceCardEl = sourceCard;

    // Build modal image content (single image or carousel)
    _buildModalImageContent();
    clearInterval(_modalRefreshTimer);
    _modalRefreshTimer = setInterval(() => {
      if (document.visibilityState !== 'hidden' && navigator.onLine !== false && !isSlowConnection()) {
        _showModalImage(dom.modal.querySelector('.modal-image-container'), true);
      }
    }, 30000);
    dom.modalName.textContent = cam.name;

    // ── FLIP animation ──
    const thumbImg = _getCardThumbImg(sourceCard);
    const canFlip = thumbImg && _isCardVisible(sourceCard) && !_prefersReducedMotion();

    if (canFlip) {
      const firstRect = thumbImg.getBoundingClientRect();
      const cardRadius = getComputedStyle(sourceCard).borderRadius || '16px';

      // Keep modal invisible during the FLIP; suppress its own CSS transition
      dom.modal.style.transition = 'none';
      dom.modal.style.opacity = '0';
      dom.modal.style.transform = 'translateY(0)';
      dom.modal.classList.add('flip-animating');
      dom.modalOverlay.classList.add('active');
      document.body.style.overflow = 'hidden';

      const clone = _createFlipClone(
        thumbImg.src || thumbImg.dataset.src || 'img/placeholder.svg',
        firstRect, cardRadius
      );
      _flipClone = clone;

      // Force overlay + modal layout so flex centering is resolved (Safari needs this)
      void dom.modalOverlay.offsetHeight;

      // Double-rAF ensures Safari has fully resolved the flex layout before measuring
      requestAnimationFrame(() => { requestAnimationFrame(() => {
        const modalImgContainer = dom.modal.querySelector('.modal-image-container');
        const modalImg = modalImgContainer.querySelector('.cluster-slide img, :scope > img');
        const lastRect = modalImgContainer.getBoundingClientRect();
        // Fall back to thumbnail aspect ratio if modal image hasn't loaded yet
        let targetHeight;
        if (modalImg && modalImg.naturalWidth && modalImg.naturalHeight) {
          targetHeight = lastRect.width * (modalImg.naturalHeight / modalImg.naturalWidth);
        } else if (thumbImg.naturalWidth && thumbImg.naturalHeight) {
          targetHeight = lastRect.width * (thumbImg.naturalHeight / thumbImg.naturalWidth);
        } else {
          targetHeight = lastRect.width * 0.75; // 4:3 fallback
        }

        clone.style.top = lastRect.top + 'px';
        clone.style.left = lastRect.left + 'px';
        clone.style.width = lastRect.width + 'px';
        clone.style.height = targetHeight + 'px';
        clone.style.borderRadius = '16px 16px 0 0';

        let cleaned = false;
        const cleanup = () => {
          if (cleaned || generation !== _modalGeneration) { clone.remove(); return; }
          cleaned = true;
          dom.modal.style.transition = 'none';
          dom.modal.style.opacity = '1';
          dom.modal.style.transform = 'translateY(0)';
          void dom.modal.offsetHeight; // paint opacity:1 before removing clone
          clone.remove();
          if (_flipClone === clone) _flipClone = null;
          requestAnimationFrame(() => {
            dom.modal.style.transition = '';
            dom.modal.style.opacity = '';
            dom.modal.style.transform = '';
            dom.modal.classList.remove('flip-animating');
          });
        };
        clone.addEventListener('transitionend', function onEnd(e) {
          if (e.propertyName !== 'top' && e.propertyName !== 'width') return;
          clone.removeEventListener('transitionend', onEnd);
          cleanup();
        }, { once: false });
        setTimeout(cleanup, 600);
      }); });
    } else {
      dom.modalOverlay.classList.add('active');
      document.body.style.overflow = 'hidden';
    }

    TripMap.highlightMarker(cam.id);
    TripMap.panTo(cam.lat, cam.lon);
    _pushCameraHash(cam.id);
  }

  // Build the modal image area — single image or carousel with dots/arrows
  function _buildModalImageContent() {
    const container = dom.modal.querySelector('.modal-image-container');
    // Clear previous content
    container.innerHTML = '';

    if (_modalCluster) {
      const cams = _modalCluster.cameras;

      // Build slides
      const slidesHtml = cams.map((c) =>
        `<div class="cluster-slide"><img data-camera-id="${_esc(c.id)}" data-src="${_esc(c.imageUrl || 'img/placeholder.svg')}" alt="${_esc(c.name)}"></div>`
      ).join('');

      // Dots
      const dotsHtml = cams.map((_, i) =>
        `<button class="cluster-dot${i === _modalClusterPage ? ' active' : ''}" data-idx="${i}" aria-label="Camera ${i + 1} of ${cams.length}"></button>`
      ).join('');

      container.innerHTML = `
        <div class="cluster-track" style="transform:translateX(-${_modalClusterPage * 100}%)">${slidesHtml}</div>
        <button class="cluster-arrow cluster-arrow-prev" aria-label="Previous camera" ${_modalClusterPage === 0 ? 'style="display:none"' : ''}>
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <button class="cluster-arrow cluster-arrow-next" aria-label="Next camera" ${_modalClusterPage === cams.length - 1 ? 'style="display:none"' : ''}>
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>
        </button>
        <div class="cluster-dots">${dotsHtml}</div>
        <div class="modal-loading" id="modalLoading"><div class="spinner"></div></div>
      `;

      // Wire up carousel controls
      const track = container.querySelector('.cluster-track');
      const dots = container.querySelectorAll('.cluster-dot');
      const prevBtn = container.querySelector('.cluster-arrow-prev');
      const nextBtn = container.querySelector('.cluster-arrow-next');

      function goToPage(page) {
        if (page < 0 || page >= cams.length) return;
        _modalClusterPage = page;
        track.style.transform = `translateX(-${page * 100}%)`;
        dots.forEach((d, i) => d.classList.toggle('active', i === page));
        prevBtn.style.display = page === 0 ? 'none' : '';
        nextBtn.style.display = page === cams.length - 1 ? 'none' : '';
        // Update state
        currentModalCamera = cams[page];
        _showModalImage(container);
        dom.modalName.textContent = cams[page].name;
        _replaceCameraHash(cams[page].id);
        TripMap.highlightMarker(cams[page].id);
        TripMap.panTo(cams[page].lat, cams[page].lon);
      }

      prevBtn.addEventListener('click', () => goToPage(_modalClusterPage - 1));
      nextBtn.addEventListener('click', () => goToPage(_modalClusterPage + 1));
      dots.forEach(dot => dot.addEventListener('click', () => goToPage(parseInt(dot.dataset.idx))));

      // Touch swipe on modal carousel
      let touchStartX = 0, touchStartY = 0, swiping = false;
      track.addEventListener('touchstart', (e) => { touchStartX = e.touches[0].clientX; touchStartY = e.touches[0].clientY; swiping = false; }, { passive: true });
      track.addEventListener('touchmove', (e) => {
        const dx = e.touches[0].clientX - touchStartX;
        const dy = e.touches[0].clientY - touchStartY;
        if (!swiping && Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 10) swiping = true;
        if (swiping) e.preventDefault();
      }, { passive: false });
      track.addEventListener('touchend', (e) => {
        if (!swiping) return;
        const dx = e.changedTouches[0].clientX - touchStartX;
        if (dx < -40) goToPage(_modalClusterPage + 1);
        else if (dx > 40) goToPage(_modalClusterPage - 1);
      }, { passive: true });

      // Trackpad two-finger horizontal swipe
      // Page once per gesture, then lock until inertia dies.
      // Uses idle-based unlock (300ms) so deliberate back-and-forth swiping feels snappy.
      let wheelAccumX = 0;
      let wheelLocked = false;
      let wheelIdleTimer = null;

      container.addEventListener('wheel', (e) => {
        if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
        e.preventDefault();
        e.stopPropagation();

        // Every event resets the idle timer; unlock after 300ms of silence
        clearTimeout(wheelIdleTimer);
        wheelIdleTimer = setTimeout(() => { wheelAccumX = 0; wheelLocked = false; }, 300);

        if (wheelLocked) return;

        wheelAccumX += e.deltaX;

        if (Math.abs(wheelAccumX) >= 60) {
          const dir = wheelAccumX > 0 ? 1 : -1;
          const targetPage = _modalClusterPage + dir;

          // Lock immediately — all subsequent inertia events are ignored
          wheelAccumX = 0;
          wheelLocked = true;

          if (targetPage < 0 || targetPage >= cams.length) {
            const rubberPx = dir * -30;
            track.style.transition = 'none';
            track.style.transform = `translateX(calc(-${_modalClusterPage * 100}% + ${rubberPx}px))`;
            requestAnimationFrame(() => {
              track.style.transition = 'transform 0.35s var(--spring-bounce)';
              track.style.transform = `translateX(-${_modalClusterPage * 100}%)`;
            });
          } else {
            goToPage(targetPage);
          }
        }
      }, { passive: false });

    } else {
      // Single camera — just an image
      const cam = currentModalCamera;
      container.innerHTML = `
        <img id="modalImage" data-camera-id="${_esc(cam.id)}" alt="${_esc(cam.name)}" data-src="${_esc(cacheBustUrl(cam.imageUrl || 'img/placeholder.svg'))}">
        <div class="modal-loading" id="modalLoading"><div class="spinner"></div></div>
      `;
    }

    _showModalImage(container);
  }

  function _showModalImage(container, force = false) {
    clearTimeout(_modalImageTimer);
    const imgs = container.querySelectorAll('img');
    const img = imgs[_modalCluster ? _modalClusterPage : 0];
    const loading = container.querySelector('.modal-loading');
    if (!img) return;
    const stop = () => { clearTimeout(_modalImageTimer); loading?.classList.remove('active'); };
    img.onload = stop;
    img.onerror = () => {
      stop();
      img.onerror = null;
      img.src = 'img/placeholder.svg';
      img.alt = `${currentModalCamera?.name || 'Camera'} — image unavailable`;
    };
    if (img.dataset.src || force) {
      const url = new URL(cacheBustUrl(img.dataset.src || currentModalCamera.imageUrl), window.location.href);
      if (force) { url.searchParams.set('_t', String(Date.now())); url.searchParams.set('_fresh', '1'); }
      loading?.classList.add('active');
      img.dataset.originalSrc = url.href;
      if (typeof CameraTimeline === 'undefined' || !CameraTimeline.show(img, url.href, currentModalCamera?.id, true)) img.src = url.href;
      else stop();
      img.removeAttribute('data-src');
    } else if (!img.complete) loading?.classList.add('active');
    if (img.complete && img.naturalWidth) stop();
    else _modalImageTimer = setTimeout(() => img.onerror?.(), 12000);
  }

  function closeModal() {
    if (!dom.modalOverlay.classList.contains('active')) return;
    _closeModalVisual();
    _clearCameraHash();
  }

  // Visual close with reverse FLIP animation (also used by popstate)
  function _closeModalVisual() {
    if (!dom.modalOverlay.classList.contains('active')) return;
    const generation = ++_modalGeneration;
    clearTimeout(_modalImageTimer);
    clearInterval(_modalRefreshTimer);

    const sourceCard = _modalSourceCardEl;
    const thumbImg = _getCardThumbImg(sourceCard);
    const canFlip = thumbImg && _isCardVisible(sourceCard) && !_prefersReducedMotion();

    if (canFlip) {
      // Measure positions while modal is still visible
      const modalImgContainer = dom.modal.querySelector('.modal-image-container');
      const visibleImg = modalImgContainer.querySelector('.cluster-slide img, :scope > img');
      const modalRect = modalImgContainer.getBoundingClientRect();
      const cardRect = thumbImg.getBoundingClientRect();
      const cardRadius = getComputedStyle(sourceCard).borderRadius || '16px';

      const clone = _createFlipClone(
        (visibleImg && visibleImg.src) || 'img/placeholder.svg',
        modalRect, '16px 16px 0 0'
      );

      // NOW hide the modal (clone is covering the image so it's seamless)
      dom.modal.style.opacity = '0';
      // Start fading the overlay backdrop (CSS transition handles the fade)
      dom.modalOverlay.classList.remove('active');

      // Animate clone from modal position → card position
      requestAnimationFrame(() => {
        clone.style.top = cardRect.top + 'px';
        clone.style.left = cardRect.left + 'px';
        clone.style.width = cardRect.width + 'px';
        clone.style.height = cardRect.height + 'px';
        clone.style.borderRadius = cardRadius;
      });

      // Clean up after animation completes
      let cleaned = false;
      const done = () => {
        if (cleaned) return;
        cleaned = true;
        clone.remove();
        if (generation === _modalGeneration) _resetModalState();
      };
      clone.addEventListener('transitionend', (e) => {
        if (e.propertyName === 'top' || e.propertyName === 'width') done();
      });
      setTimeout(done, 600);
    } else {
      // No FLIP — just fade out
      dom.modalOverlay.classList.remove('active');
      _resetModalState();
    }
  }

  function _resetModalState() {
    dom.modal.style.transition = '';
    dom.modal.style.opacity = '';
    dom.modal.style.transform = '';
    document.body.style.overflow = '';
    currentModalCamera = null;
    _modalSourceCardEl = null;
  }

  // ── URL Hash Routing for Shareable Cameras ──────────────────

  function _pushCameraHash(camId) {
    // Preserve existing route hash params, add camera
    const base = _getRouteHashBase();
    const newHash = base ? `${base}&camera=${camId}` : `camera=${camId}`;
    if (window.location.hash !== '#' + newHash) {
      history.pushState({ camera: camId }, '', '#' + newHash);
    }
  }

  function _replaceCameraHash(camId) {
    const base = _getRouteHashBase();
    const newHash = base ? `${base}&camera=${camId}` : `camera=${camId}`;
    history.replaceState({ camera: camId }, '', '#' + newHash);
  }

  function _clearCameraHash() {
    const base = _getRouteHashBase();
    if (base) {
      history.replaceState(null, '', '#' + base);
    } else {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }

  function _getRouteHashBase() {
    // Extract from/to params from current hash, excluding camera
    const hash = window.location.hash.slice(1);
    if (!hash) return '';
    const params = new URLSearchParams(hash);
    params.delete('camera');
    return params.toString();
  }

  function _getCameraIdFromHash() {
    const hash = window.location.hash.slice(1);
    if (!hash) return null;
    const params = new URLSearchParams(hash);
    return params.get('camera') || null;
  }

  function _openCameraFromHash() {
    const camId = _getCameraIdFromHash();
    if (!camId) return;
    const cam = filteredCameras.find(c => c.id === camId) ||
                allCameras.find(c => c.id === camId);
    if (!cam) return;

    // Find cluster
    const clusterIdx = _clusterByCamId.get(cam.id);
    const cluster = clusterIdx !== undefined ? filteredClusters[clusterIdx] : null;
    const sourceCard = _findSourceCard(cam.id);

    _modalOpenedViaHistory = true;
    openModal(cam, cluster, sourceCard);
    _modalOpenedViaHistory = false;
  }


  // ── Shared status bar ────────────────────────────────────────

  let _connectionNotice = '';
  let _dismissedConnectionNotice = '';
  let _retryingConnection = false;
  let _applyingUpdate = false;

  function updateOnlineStatus() {
    const sources = [..._cameraSources.values()];
    const notice = navigator.onLine === false ? 'offline'
      : _savedImageAt || sources.some(r => r.stale && r.data?.length) ? 'saved'
      : sources.some(r => r.error || r.stale) ? 'unavailable' : '';
    if (notice !== _connectionNotice) _dismissedConnectionNotice = '';
    _connectionNotice = notice;
    _renderStatusBar();
  }

  function _renderStatusBar() {
    const update = !!_waitingSW;
    const visible = !_applyingUpdate && (update ||
      (!!_connectionNotice && _connectionNotice !== _dismissedConnectionNotice));
    dom.updateBanner.classList.toggle('visible', visible);
    // Hidden bars must not leave focusable controls behind.
    dom.updateBtn.hidden = !visible || (!update && _connectionNotice === 'offline');
    dom.statusDismissBtn.hidden = !visible || update;
    dom.updateBtn.disabled = !update && _retryingConnection;
    const message = update ? 'A new version is available'
      : _connectionNotice === 'offline' ? 'Offline · Using saved data'
      : _connectionNotice === 'saved' ? 'Using saved camera data'
      : _connectionNotice === 'unavailable' ? 'Some feeds unavailable' : '';
    if (dom.statusMessage.textContent !== message) dom.statusMessage.textContent = message;
    dom.updateBtn.textContent = update ? 'Refresh' : _retryingConnection ? 'Retrying…' : 'Retry';
  }

  function _dismissConnectionNotice() {
    if (_waitingSW) return;
    _dismissedConnectionNotice = _connectionNotice;
    _renderStatusBar();
  }

  async function _onStatusAction() {
    if (_waitingSW) { _applyUpdate(); return; }
    if (_retryingConnection || !_connectionNotice ||
        _connectionNotice === _dismissedConnectionNotice || navigator.onLine === false) return;
    _retryingConnection = true;
    _renderStatusBar();
    try {
      await refreshCameraData();
    } catch (e) {
      console.warn('Could not refresh camera data:', e.message);
    } finally {
      _retryingConnection = false;
      updateOnlineStatus();
    }
  }

  async function refreshCameraData() {
    _savedImageAt = 0;
    _lastFilteredIds = '';
    await loadCameras(true);
    const list = dom.cameraList;
    const bounds = list.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, window.innerHeight);
    for (const card of list.querySelectorAll('.camera-card')) {
      const rect = card.getBoundingClientRect();
      if (rect.bottom > bounds.top && rect.top < bottom) {
        const slides = card.querySelectorAll('.cluster-slide');
        loadListImage(slides.length ? slides[Number(card.dataset.page) || 0].querySelector('img') : card.querySelector('img'), true);
      }
    }
    updateOnlineStatus();
  }

  // ── Service Worker ───────────────────────────────────────────

  let _waitingSW = null;
  let _updateFallbackTimer = null;

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      // If a new SW is already waiting (e.g. from a previous page load)
      if (reg.waiting) {
        _showUpdateBanner(reg.waiting);
      }

      reg.addEventListener('updatefound', () => {
        const newSW = reg.installing;
        if (!newSW) return;
        newSW.addEventListener('statechange', () => {
          // New SW installed and waiting to activate
          if (newSW.state === 'installed' && navigator.serviceWorker.controller) {
            _showUpdateBanner(newSW);
          }
        });
      });
    }).catch(err => {
      console.warn('SW registration failed:', err);
    });

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      try { sessionStorage.removeItem('sw-skip-waiting'); } catch {}
      if (_updateFallbackTimer) clearTimeout(_updateFallbackTimer);
      if (hadController || _waitingSW) window.location.reload();
    });

    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'CACHED_IMAGE') {
        _savedImageAt = event.data.cachedAt || Date.now();
        updateOnlineStatus();
      }
      if (event.data && event.data.type === 'NAVIGATE_INCIDENT') {
        _navigateToIncident(event.data.lat, event.data.lon, event.data.zoom);
      }
    });
  }

  function _showUpdateBanner(waitingSW) {
    _waitingSW = waitingSW;
    _renderStatusBar();
  }

  function _applyUpdate() {
    if (_applyingUpdate) return;
    _applyingUpdate = true;
    _renderStatusBar();
    if (_waitingSW) {
      _waitingSW.postMessage({ type: 'SKIP_WAITING' });
    }
    // Track that we initiated skip-waiting, so we can detect if it
    // silently failed after the page reloads (common in Safari/WebKit)
    try { sessionStorage.setItem('sw-skip-waiting', '1'); } catch {}
    // Fallback if controllerchange doesn't fire
    _updateFallbackTimer = setTimeout(() => window.location.reload(), 2000);
  }

  // ── Incident Notifications ──────────────────────────────────

  const INCIDENT_POLL_INTERVAL = 3 * 60 * 1000; // 3 minutes
  const INCIDENT_POLL_THROTTLE = 30 * 1000; // min interval between polls
  const INCIDENT_CORRIDOR_BUFFER_GEOMETRY = 1; // km — OSRM road geometry
  const INCIDENT_CORRIDOR_BUFFER_STRAIGHT = 3; // km — straight-line fallback
  const NOTIF_ENABLED_KEY = 'tripcams_notif_enabled';
  let _incidentPollTimer = null;
  let _seenIncidentIds = new Set();
  let _notificationsEnabled = false;
  let _incidentBaselineLoaded = false;
  let _notificationHistory = []; // recent incidents that triggered notifications
  let _lastPollTime = 0;
  let _incidentPolling = false; // guard against concurrent polls
  // Cached per-route: recomputed on route change, reused across polls
  let _incidentReducedPath = null;
  let _incidentCorridorBuffer = 0;
  let _incidentRegions = null; // Set of region codes, null = needs recompute

  function _clearSeenIncidents() {
    _seenIncidentIds = new Set();
    _incidentBaselineLoaded = false;
    _incidentReducedPath = null;
    _incidentRegions = null;
  }

  function _startIncidentPolling() {
    if (_incidentPollTimer) return;
    setTimeout(() => _pollIncidents(), 5000);
    _incidentPollTimer = setInterval(_pollIncidents, INCIDENT_POLL_INTERVAL);
  }

  // Registered once in init, not inside _startIncidentPolling
  function _onVisibilityChangeForIncidents() {
    if (document.visibilityState === 'visible' && _notificationsEnabled) {
      _pollIncidents();
    }
  }

  async function _pollIncidents() {
    if (!_notificationsEnabled || !fromStop || !toStop || document.visibilityState === 'hidden' || navigator.onLine === false) return;
    if (_incidentPolling) return;
    if (Date.now() - _lastPollTime < INCIDENT_POLL_THROTTLE) return;

    const generation = _routeGeneration;
    _incidentPolling = true;
    _lastPollTime = Date.now();

    try {
      // Compute regions once per route, cache for subsequent polls
      if (!_incidentRegions) {
        _incidentRegions = new Set();
        for (const stop of [fromStop, toStop]) {
          if (stop?.region && API.hasIncidentRegion(stop.region)) {
            _incidentRegions.add(stop.region);
          }
        }
        for (const wp of currentWaypoints) {
          if (wp.region && API.hasIncidentRegion(wp.region)) _incidentRegions.add(wp.region);
        }
        if (currentRouteGeometry && currentRouteGeometry.length > 0) {
          try {
            const geoRegions = await API.getRegionsForRoute(currentRouteGeometry);
            for (const r of geoRegions) {
              if (API.hasIncidentRegion(r)) _incidentRegions.add(r);
            }
          } catch (e) { /* ignore */ }
        }
      }

      if (generation !== _routeGeneration || !_incidentRegions?.size) return;

      const incidents = await API.fetchIncidents(_incidentRegions);
      if (generation === _routeGeneration) _processIncidents(incidents);
    } catch (e) {
      // Silent fail
    } finally {
      _incidentPolling = false;
    }
  }

  function _processIncidents(incidents) {
    if (!incidents || incidents.length === 0) return;

    // Compute corridor filter path once per route, reuse across polls
    if (!_incidentReducedPath) {
      const useGeometry = currentRouteGeometry && currentRouteGeometry.length > 0;
      const filterPath = useGeometry ? currentRouteGeometry : currentWaypoints;
      if (!filterPath || filterPath.length === 0) return;
      _incidentReducedPath = Cameras.downsamplePolyline(filterPath, 0.5);
      _incidentCorridorBuffer = useGeometry
        ? INCIDENT_CORRIDOR_BUFFER_GEOMETRY
        : INCIDENT_CORRIDOR_BUFFER_STRAIGHT;
    }

    const corridorIncidents = incidents.filter(inc => {
      if (!inc.lat || !inc.lon || isNaN(inc.lat) || isNaN(inc.lon)) return false;
      return Cameras.pointToPolylineDistance(inc.lat, inc.lon, _incidentReducedPath) <= _incidentCorridorBuffer;
    });

    if (!_incidentBaselineLoaded) {
      // Seed with existing incidents — only notify about new ones from now on
      for (const inc of corridorIncidents) _seenIncidentIds.add(inc.id);
      _incidentBaselineLoaded = true;
      return;
    }

    for (const inc of corridorIncidents) {
      if (!_seenIncidentIds.has(inc.id)) {
        _seenIncidentIds.add(inc.id);
        _showIncidentNotification(inc);
      }
    }
  }

  async function _showIncidentNotification(incident) {
    _notificationHistory.unshift({ ...incident, notifiedAt: Date.now() });
    if (_notificationHistory.length > 50) _notificationHistory.length = 50;

    const reg = await navigator.serviceWorker?.ready;
    if (!reg?.active) return;

    reg.active.postMessage({
      type: 'SHOW_NOTIFICATION',
      title: incident.road ? `${incident.title} — ${incident.road}` : incident.title,
      body: incident.description || 'Tap to view on map',
      tag: incident.id,
      lat: incident.lat,
      lon: incident.lon,
      zoom: 14,
    });
  }

  function _navigateToIncident(lat, lon, zoom) {
    if (!lat || !lon) return;
    TripMap.panTo(parseFloat(lat), parseFloat(lon), parseInt(zoom) || 13);
    if (!isWideLayout()) {
      document.body.classList.remove('sheet-expanded');
      dom.sheet.classList.remove('revealed');
      dom.sheet.classList.add('peeking');
    }
  }

  function _handleIncidentHash() {
    const hash = window.location.hash.slice(1);
    if (!hash) return;
    const params = new URLSearchParams(hash);
    const incident = params.get('incident');
    if (!incident) return;
    const parts = incident.split(',');
    if (parts.length >= 2) {
      const lat = parseFloat(parts[0]);
      const lon = parseFloat(parts[1]);
      const zoom = parts.length >= 3 ? parseInt(parts[2]) : 13;
      if (!isNaN(lat) && !isNaN(lon)) {
        setTimeout(() => _navigateToIncident(lat, lon, zoom), 500);
        params.delete('incident');
        const remaining = params.toString();
        window.location.hash = remaining || '';
      }
    }
  }

  // Off by default — only auto-start if user previously opted in
  function _enableIncidentNotifications() {
    if (_notificationsEnabled) return;
    if (!('Notification' in window) || !('serviceWorker' in navigator)) return;

    try {
      if (localStorage.getItem(NOTIF_ENABLED_KEY) !== 'true') return;
    } catch (e) { return; }

    if (Notification.permission === 'granted') {
      _notificationsEnabled = true;
      _startIncidentPolling();
    }
  }

  function _setNotificationsEnabled(enabled) {
    try { localStorage.setItem(NOTIF_ENABLED_KEY, enabled ? 'true' : 'false'); } catch (e) { /* ignore */ }
    const toggle = document.getElementById('notifToggle');

    if (!enabled) {
      _notificationsEnabled = false;
      if (_incidentPollTimer) {
        clearInterval(_incidentPollTimer);
        _incidentPollTimer = null;
      }
      return;
    }

    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
      if (toggle) toggle.checked = false;
      return;
    }

    if (Notification.permission === 'granted') {
      _notificationsEnabled = true;
      _startIncidentPolling();
      return;
    }

    if (Notification.permission === 'denied') {
      if (toggle) toggle.checked = false;
      return;
    }

    // Permission is 'default' — request it (this is from a user gesture)
    Notification.requestPermission().then(result => {
      if (result === 'granted') {
        _notificationsEnabled = true;
        _startIncidentPolling();
      } else {
        // Denied or dismissed — revert toggle
        if (toggle) toggle.checked = false;
        try { localStorage.setItem(NOTIF_ENABLED_KEY, 'false'); } catch (e) { /* ignore */ }
      }
    });
  }

  // ── Notifications Panel ─────────────────────────────────────

  function _openNotificationsPanel() {
    let panel = document.getElementById('notifPanel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'notifPanel';
      panel.className = 'notif-panel-overlay';
      document.body.appendChild(panel);
    }

    const hasNotifSupport = ('Notification' in window) && ('serviceWorker' in navigator);
    const permDenied = hasNotifSupport && Notification.permission === 'denied';
    const isEnabled = _notificationsEnabled;

    const items = _notificationHistory.length > 0
      ? _notificationHistory.map(inc => {
          const time = formatTimeSince(inc.notifiedAt, Date.now(), true);
          const title = inc.road ? `${inc.title} — ${inc.road}` : inc.title;
          return `<button class="notif-item" data-lat="${Number(inc.lat)}" data-lon="${Number(inc.lon)}">
            <div class="notif-item-title">${_esc(title)}</div>
            ${inc.description ? `<div class="notif-item-desc">${_esc(inc.description)}</div>` : ''}
            <div class="notif-item-time">${time}</div>
          </button>`;
        }).join('')
      : `<div class="notif-empty">No alerts yet for this route.</div>`;

    panel.innerHTML = `
      <div class="notif-panel">
        <div class="notif-panel-header">
          <h2>Route Alerts</h2>
          <button class="notif-panel-close" id="notifPanelClose" aria-label="Close">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
              <path d="M18 6L6 18M6 6l12 12"/>
            </svg>
          </button>
        </div>
        <div class="notif-toggle-row">
          <label class="notif-toggle-label" for="notifToggle">
            <span>Push notifications</span>
            ${permDenied ? '<span class="notif-denied">Blocked by browser</span>' : ''}
          </label>
          <label class="notif-switch">
            <input type="checkbox" id="notifToggle" ${isEnabled ? 'checked' : ''} ${!hasNotifSupport || permDenied ? 'disabled' : ''}>
            <span class="notif-switch-slider"></span>
          </label>
        </div>
        <div class="notif-list">${items}</div>
      </div>
    `;

    // Prevent scroll bleed-through to camera list underneath
    panel.addEventListener('touchmove', (e) => {
      // Allow scrolling inside the notif-list if it overflows
      if (!e.target.closest('.notif-list')) e.preventDefault();
    }, { passive: false });

    requestAnimationFrame(() => panel.classList.add('active'));

    panel.querySelector('#notifPanelClose').addEventListener('click', _closeNotificationsPanel);
    panel.addEventListener('click', (e) => {
      if (e.target === panel) _closeNotificationsPanel();
    });

    const toggle = panel.querySelector('#notifToggle');
    if (toggle) {
      toggle.addEventListener('change', () => _setNotificationsEnabled(toggle.checked));
    }

    panel.querySelectorAll('.notif-item').forEach(item => {
      item.addEventListener('click', () => {
        const lat = parseFloat(item.dataset.lat);
        const lon = parseFloat(item.dataset.lon);
        if (!isNaN(lat) && !isNaN(lon)) {
          _closeNotificationsPanel();
          _navigateToIncident(lat, lon, 14);
        }
      });
    });
  }

  function _closeNotificationsPanel() {
    const panel = document.getElementById('notifPanel');
    if (!panel) return;
    panel.classList.remove('active');
    const remove = () => { if (panel.parentNode) panel.remove(); };
    panel.addEventListener('transitionend', remove, { once: true });
    setTimeout(remove, 400);
  }

  function _esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ── Boot ─────────────────────────────────────────────────────

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  return { init };
})();

