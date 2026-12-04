import '../vendor/leaflet/leaflet.css';
import '../js/basemap.js';
import '../js/scroll-follow.js';

const cameras = [
  { id: 'a', name: 'Seattle', lat: 47.6062, lon: -122.3321 },
  { id: 'b', name: 'University District', lat: 47.661, lon: -122.312 },
  { id: 'c', name: 'Northgate', lat: 47.708, lon: -122.327 },
  { id: 'd', name: 'Shoreline', lat: 47.755, lon: -122.322 },
  { id: 'e', name: 'Lynnwood', lat: 47.827, lon: -122.292 },
];

export default {
  title: 'Trip Cams/Camera browsing',
  render() {
    const wrapper = document.createElement('section'); wrapper.className = 'story-frame';
    const frame = document.createElement('div'); frame.className = 'story-browse';
    const mapElement = document.createElement('div'); mapElement.className = 'story-follow-map';
    const list = document.createElement('div'); list.className = 'camera-list story-follow-list';
    list.tabIndex = 0; list.setAttribute('aria-label', 'Preview camera list');
    const output = document.createElement('output'); output.className = 'story-follow-output';
    const cards = cameras.map(camera => {
      const card = document.createElement('article'); card.className = 'camera-card';
      const image = document.createElement('div'); image.className = 'story-camera-placeholder';
      image.textContent = camera.name;
      const name = document.createElement('p'); name.textContent = 'Preview image · Scroll to follow this route';
      card.append(image, name); list.append(card); return card;
    });
    frame.append(mapElement, output, list); wrapper.append(frame);
    requestAnimationFrame(() => {
      if (!frame.isConnected) return;
      const map = L.map(mapElement, { zoomControl: false }).setView([cameras[0].lat, cameras[0].lon], 11);
      const pane = map.createPane('mapLabels'); pane.style.zIndex = '550'; pane.style.pointerEvents = 'none';
      globalThis.TripBasemap.create(map).setAppearance(false, false);
      cameras.forEach(camera => L.circleMarker([camera.lat, camera.lon], { radius: 4, color: '#2DB84B' }).addTo(map));
      const follow = globalThis.TripScrollFollow.create();
      let pending = 0;
      function update() {
        pending = 0;
        const rect = list.getBoundingClientRect();
        const items = cards.map((card, i) => {
          const bounds = card.getBoundingClientRect();
          return { camera: cameras[i], center: bounds.top - rect.top + list.scrollTop + bounds.height / 2 };
        });
        const position = follow.sample(items, list.scrollTop + items[0].center);
        map.panTo([position.lat, position.lon], { animate: false });
        output.textContent = `${position.camera.name} · ${position.lat.toFixed(4)}, ${position.lon.toFixed(4)}`;
      }
      list.addEventListener('scroll', () => { if (!pending) pending = requestAnimationFrame(update); }, { passive: true });
      update();
      const observer = new MutationObserver(() => {
        if (!frame.isConnected) { cancelAnimationFrame(pending); map.remove(); observer.disconnect(); }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    return wrapper;
  },
};
export const ScrollThroughRoute = {};
