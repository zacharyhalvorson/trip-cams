# Trip Cams

**Live highway cameras along your driving route.**

**Live site: [https://tripcams.pizza](https://tripcams.pizza)**

Trip Cams is a progressive web app that shows real-time highway camera feeds along any driving route across North America. Enter any origin and destination — or pick a predefined corridor — and instantly see what road conditions look like between here and there.

## Features

- **Route anywhere** — enter any origin and destination via search, or choose a predefined corridor (Northern, Southern, Lethbridge Spur). Routes are computed using OSRM road geometry
- **35 camera regions** — live feeds from 11 Canadian provinces/territories and 24 US states, with cameras detected automatically based on your route
- **Smart corridor filtering** — 1 km buffer along OSRM road geometry for precise camera matching; falls back to 25 km for predefined routes or 5 km for straight-line segments
- **Detailed map** with city, town, highway and street names, clustered cameras, satellite labels, and the route polyline
- **Weather radar and forecast** — auto-looping observed radar and forecasts in a single 1h/12h timeline, an intensity legend popover, and provider camera replay
- **Synced map + list** — scroll the camera list and the map follows, or pan the map and the list scrolls to the nearest camera
- **Progressive loading** — camera regions fetch in parallel and render as they arrive
- **Works offline** — service worker caches cameras, images, and map tiles so the app stays usable on spotty highway connections
- **Installable PWA** — add to your home screen for a native app experience
- **Light and dark mode** — follows your system preference
- **Geolocation** — detects your position and snaps to the nearest camera
- **Shareable routes** — URL hash encoding lets you share a link to a specific route and camera

## Getting Started

No build tools required. Trip Cams is a static site — just serve the files.

```bash
git clone https://github.com/zacharyhalvorson/trip-cams.git
cd trip-cams

# Use any local HTTP server
python3 -m http.server 8000
# or
npx serve .
```

Then open [http://localhost:8000](http://localhost:8000).

Run the offline route coverage and interaction regression checks before deploying:

```bash
node --test tests/*.test.js
```

GitHub Pages deployment runs all checks automatically. When changing JavaScript,
bump `CACHE_NAME` in `sw.js` so installed copies receive the update.

## Project Structure

```
trip-cams/
├── index.html            # Single-page entry point
├── manifest.json         # PWA manifest
├── sw.js                 # Service worker (offline + caching)
├── css/
│   └── styles.css        # All styles, light/dark themes
├── js/
│   ├── app.js            # Core UI, state management, rendering
│   ├── api.js            # Camera API fetching + CORS proxy fallback
│   ├── cameras.js        # Data normalization, corridor filtering, sorting
│   ├── map.js            # Leaflet map, markers, route polyline
│   └── weather.js        # ECCC radar, viewport images, playback, bounded offline cache
├── data/
│   ├── route.json        # Predefined route definitions + city stops
│   ├── region-bounds.json# Geographic bounds for all supported regions
│   ├── cameras-ab.json   # Alberta camera fallback data
│   └── cameras-bc.json   # BC camera fallback data
├── img/                  # Icons, favicon, placeholder
└── ios/TripCams/         # Native iOS companion app (SwiftUI)
```

## How It Works

1. **Pick a route** — search for any origin and destination, or select a predefined corridor from the dropdowns
2. **Route geometry** — OSRM computes the actual road geometry; the app detects which camera regions the route passes through
3. **Cameras load** — camera data fetches in parallel from each region's API, filtered to a tight corridor along your route
4. **Browse conditions** — scroll through camera cards or explore the map; views stay synced
5. **Tap a camera** — opens a full-screen modal with auto-refresh every 30 seconds while visible and online (paused on connections reported as slow)

Camera data is cached with a progressive strategy: saved camera catalogs appear immediately and fresh results update the same view as they arrive. If APIs are unreachable, bundled fallback data keeps things working.

## Using it with weak or no service

Open your route while online before leaving. The app saves the shell, road geometry,
regional camera catalogs, recently viewed camera images, and visited map tiles. Previously
saved routes and images remain usable when requests fail. New routes and unvisited imagery
still require service; browser storage eviction can remove saved content.

A visible warning identifies offline or stale fallback data. Saved images are snapshots,
not proof of current road conditions. Route lines show the path only; the app does not
provide live traffic speed colors.

Map libraries are bundled in `vendor/` at their existing pinned versions (Leaflet 1.9.4
and MarkerCluster 1.5.3), with their licenses alongside them. Runtime caches have item
limits and recover from storage quota failures. Camera requests have a regional deadline,
can be cancelled on route changes, and publish refreshed catalogs to the current UI.

The Cloudflare worker in `cors-proxy/` is deployed separately from GitHub Pages. Its
reviewed timeout, pagination validation, and request coalescing changes require a worker
deployment as well as the website deployment.

Weather is off by default. [RainViewer](https://www.rainviewer.com/api/weather-maps-api.html)
provides observed radar at ten-minute intervals; at most four CDN tiles cover the visible
map. Turning weather on starts playback. The 1h/12h control combines past observations
and future precipitation in one timeline, with Now marking the transition. The info button
shows a shared blue-to-yellow relative-intensity legend and source attribution.

[ECCC / MSC GeoMet](https://eccc-msc.github.io/open-data/msc-geomet/wms_en/)
provides experimental radar extrapolation for 1h and hourly HRDPS rain-equivalent rates
for 12h. Forecasts are pinned to their model run and load independently of observed radar;
cold forecast renders can take tens of seconds. The proxy caches only validated PNGs,
and applies a trusted shared intensity style. Gray areas may lack radar coverage. Diagonal hatching marks gaps in forecast data.
Valid dry forecasts stay clear. These are not road-ice or precipitation-type predictions.

The local day, clock and progress bar move at a steady rate through Now. Playback uses
the closest loaded radar image through Now and the closest loaded forecast after it.
If playback catches up to a download, it waits at Now or the last loaded forecast
and resumes automatically. If all forecasts fail, observed radar continues to loop.
Camera replay follows the actual image timestamp. Scrubbing pauses the clock at the
selected time. Failed updates keep the previous image. Viewed weather has a separate
80-image/12 MiB cache. A per-browser 80-tile/minute budget stays below RainViewer's public
limit, and pans within the same snapped region reuse data. Hiding weather or the page
cancels image work; a manually paused timeline stays paused after returning.

DriveBC's public ReplayTheDay service supplies actual earlier camera captures when
available (closest preceding capture within 15 minutes). Other cameras are labeled Latest
when viewing past radar. Cameras return to live images during the forecast.
There is no continuous recording service or archival storage.

## Camera Data Sources

### Canada

| Region | Source |
|--------|--------|
| Alberta | [511 Alberta](https://511.alberta.ca) |
| British Columbia | [DriveBC](https://www.drivebc.ca) |
| Saskatchewan | [511 Saskatchewan](https://511.saskatchewan.ca) |
| Manitoba | [511 Manitoba](https://511.manitoba.ca) |
| Ontario | [511 Ontario](https://511.ontario.ca) |
| Quebec | [Transports Quebec](https://www.quebec511.info) |
| New Brunswick | [511 New Brunswick](https://511.gnb.ca) |
| Nova Scotia | [511 Nova Scotia](https://511.novascotia.ca) |
| Prince Edward Island | [511 PEI](https://511.gov.pe.ca) |
| Newfoundland | [511 Newfoundland](https://511.gov.nl.ca) |
| Yukon | [511 Yukon](https://511.yukon.ca) |

### United States

| Region | Source |
|--------|--------|
| Washington | [WSDOT](https://wsdot.wa.gov) |
| Oregon | [ODOT TripCheck](https://tripcheck.com) |
| California | [Caltrans](https://cwwp2.dot.ca.gov) (12 districts) |
| Idaho, Utah, Nevada, Arizona | 511 (IBI platform) |
| Montana, Wyoming, Colorado, New Mexico | State DOTs |
| North Dakota, South Dakota, Nebraska, Kansas | State DOTs |
| Minnesota, Iowa, Wisconsin, Illinois, Missouri | State DOTs |
| Georgia, Louisiana, Kentucky, Arkansas | State DOTs |
| New York, Ohio, Maryland, Delaware | State DOTs |

## iOS App

A native iOS companion app lives in `ios/TripCams/`. Built with SwiftUI, it mirrors the web app's single-screen design: full-screen MapKit map, glassmorphic route picker overlay, draggable bottom sheet with camera cards, and a hero-animated image modal. Shares the same camera API sources and route data as the web app.

Open `ios/TripCams/TripCams.xcodeproj` in Xcode to build and run.

## Tech Stack

- **Vanilla JavaScript** — no frameworks, no bundler, no build step (web)
- **SwiftUI** + **MapKit** — native iOS app
- **Leaflet** + **Leaflet.MarkerCluster** — interactive mapping (web)
- **OpenFreeMap vector tiles + Protomaps Canvas renderer** — quiet light/dark maps, with every place/road label drawn locally using the app's font; base and above-weather labels share one decoded-tile cache. Esri supplies satellite imagery. Visited map tiles are cached for poor service.
- **OSRM** — road geometry for route computation and corridor filtering
- **Photon/Komoot** — geocoding for custom origin/destination search
- **Service Worker** — tiered caching for API responses, images, map tiles (web)
- **GitHub Pages** — automatic deployment via GitHub Actions

The vector renderer is vendored (Protomaps Leaflet 5.1.0, BSD-3-Clause) and uses
Canvas, without WebGL, remote glyphs, or sprite downloads. This existing Leaflet
app uses its [maintenance-mode integration](https://docs.protomaps.com/pmtiles/leaflet).
[OpenFreeMap](https://openfreemap.org/quick_start/) requires no API key. Its dataset
metadata refreshes at most daily with a 1.8-second deadline and a saved-source
fallback; each session keeps one dataset URL so cached base tiles and labels
stay consistent offline.

### Component workshop

```sh
npm ci
npm run storybook         # http://localhost:6006
npm run build-storybook   # validates the static workshop; also checked in CI
npm test
```

Storybook uses the production CSS, status renderer and vector map renderer.
It covers all status messages, narrow screens, status transitions, light/dark/
satellite map labels, and camera-list following. The All States story checks
that every status bar is 56px tall without horizontal overflow. Use the width
control to check other screen sizes. The camera browsing story uses placeholder
images for repeatable scrolling; map previews fetch live public tiles.
Storybook is a development tool and is not included in the production app.
The website still serves static files without a build step.

## Deployment

Pushes to `main` trigger an automatic GitHub Pages deployment via the workflow in `.github/workflows/deploy.yml`. The site is served at `tripcams.pizza` via a custom domain configured in the `CNAME` file.

The camera/weather proxy deploys independently with its pinned Wrangler version:

```bash
cd cors-proxy
npm ci
npm run check
npm run deploy
```

## License

This project is for personal use. Camera data is provided by the respective provincial and state transportation agencies.
