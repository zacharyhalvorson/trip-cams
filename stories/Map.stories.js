import '../vendor/leaflet/leaflet.css';
import '../js/basemap.js';

export default {
  title: 'Trip Cams/Map',
  args: { dark: false, satellite: false, zoom: 10 },
  argTypes: { zoom: { control: { type: 'range', min: 4, max: 18, step: 1 } } },
  render(args) {
    const wrapper = document.createElement('section');
    wrapper.className = 'story-frame';
    const note = document.createElement('p');
    note.textContent = 'Map labels and this text use the same app font. Zoom to check cities, highways and street names. Live map data requires a connection on first use.';
    const container = document.createElement('div'); container.className = 'story-map';
    wrapper.append(note, container);
    requestAnimationFrame(() => {
      if (!container.isConnected) return;
      const map = L.map(container).setView([47.65, -122.3], args.zoom);
      const pane = map.createPane('mapLabels'); pane.style.zIndex = '550'; pane.style.pointerEvents = 'none';
      const basemap = globalThis.TripBasemap.create(map);
      basemap.setAppearance(args.dark, args.satellite);
      const observer = new MutationObserver(() => {
        if (!container.isConnected) { map.remove(); observer.disconnect(); }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    return wrapper;
  },
};
export const Light = {};
export const Dark = { args: { dark: true } };
export const Satellite = { args: { satellite: true } };
export const Region = { args: { zoom: 7 } };
export const Streets = { args: { zoom: 15 } };
