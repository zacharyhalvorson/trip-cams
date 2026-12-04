# Protomaps Leaflet

Unmodified browser distribution from `protomaps-leaflet@5.1.0` on npm.
Upstream: https://github.com/protomaps/protomaps-leaflet
License: BSD-3-Clause (see LICENSE and bundled dependency notices).

The production app serves this local file; npm/Storybook are development tools.
To update, pin the new npm version, copy its `dist/protomaps-leaflet.js` and
LICENSE here, and run the map/cache tests and component previews. The app uses
public View/TileCache/label APIs and wraps ZxySource's abort-controller list to
bound requests and release finished controllers; verify that adapter on update.

SHA-256: `26af014f7b1af308ec120b791cff76657bb9c3383633b52033e6edf9e5e4cdb5`
