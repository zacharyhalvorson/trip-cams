/* Map position follows the space between camera cards, rather than jumping
   from one card to the next. Pure geometry, shared with the component stories. */
globalThis.TripScrollFollow = (() => {
  function create(path = [], routePosition, distance) {
    const positions = new Map();
    const lengths = [0];
    for (let i = 1; i < path.length; i++) lengths.push(lengths[i - 1] + distance(path[i - 1].lat, path[i - 1].lon, path[i].lat, path[i].lon));

    function position(camera) {
      if (!positions.has(camera.id)) {
        const index = Math.max(0, Math.min(path.length - 1, routePosition(camera.lat, camera.lon, path)));
        const lower = Math.min(Math.floor(index), path.length - 2);
        positions.set(camera.id, lengths[lower] + (lengths[lower + 1] - lengths[lower]) * (index - lower));
      }
      return positions.get(camera.id);
    }

    function interpolate(a, b, t) {
      if (path.length < 2 || !routePosition || !distance) return {
        lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t,
      };
      const at = position(a) + (position(b) - position(a)) * t;
      let low = 0, high = lengths.length - 1;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (lengths[mid] <= at) low = mid; else high = mid;
      }
      const fraction = (at - lengths[low]) / (lengths[high] - lengths[low] || 1);
      return { lat: path[low].lat + (path[high].lat - path[low].lat) * fraction,
        lon: path[low].lon + (path[high].lon - path[low].lon) * fraction };
    }

    function sample(items, offset) {
      if (!items.length) return null;
      let low = 0, high = items.length - 1;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (items[mid].center <= offset) low = mid; else high = mid;
      }
      const a = items[low], b = items[high];
      const t = Math.max(0, Math.min(1, (offset - a.center) / (b.center - a.center || 1)));
      return { ...interpolate(a.camera, b.camera, t), camera: t < 0.5 ? a.camera : b.camera };
    }
    return { sample };
  }
  return { create };
})();
