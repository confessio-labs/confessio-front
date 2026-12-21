export const API = "https://confessio.fr/front/api";

export const LIMITS = [40, 50, 60, 80, 100, 120, 150];

// Approximate: the app sends the bounds of its active area (the part of the
// map not under the sheet), which differs by layout. render.mjs records the
// real requests.
export const DEVICES = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
};

const PLACES = {
  paris: [48.8566, 2.3522],
  lyon: [45.764, 4.8357],
  marseille: [43.2965, 5.3698],
  lille: [50.6292, 3.0573],
  nantes: [47.2184, -1.5536],
  angers: [47.4784, -0.5632],
  mayenne: [48.303, -0.6136],
  cantal: [45.0333, 2.4333],
  france: [46.6, 2.4],
};

const ZOOMS = {
  paris: [10, 11, 12, 13, 14],
  lyon: [11, 12, 13],
  marseille: [11, 12, 13],
  lille: [11, 12, 13],
  nantes: [11, 12, 13],
  angers: [11, 12, 13],
  mayenne: [9, 10, 11, 12],
  cantal: [9, 10, 11, 12],
  france: [6],
};

// The app's first screen: Map.tsx fits this box when the URL has no bounds.
export const DEFAULT_START_BOX = {
  south: 48.815,
  west: 2.25,
  north: 48.902,
  east: 2.42,
};

const TILE = 256;
const project = ([lat, lng], zoom) => {
  const scale = TILE * 2 ** zoom;
  const sin = Math.sin((lat * Math.PI) / 180);
  return {
    x: ((lng + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
  };
};
const unproject = ({ x, y }, zoom) => {
  const scale = TILE * 2 ** zoom;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  return [
    (180 / Math.PI) * Math.atan(Math.sinh(n)),
    (x / scale) * 360 - 180,
  ];
};

export const boundsAt = (center, zoom, { width, height }) => {
  const c = project(center, zoom);
  const [north, west] = unproject({ x: c.x - width / 2, y: c.y - height / 2 }, zoom);
  const [south, east] = unproject({ x: c.x + width / 2, y: c.y + height / 2 }, zoom);
  return { south, west, north, east };
};

// Leaflet's fitBounds with the default zoomSnap of 1.
export const fitBounds = (box, size) => {
  const center = [(box.south + box.north) / 2, (box.west + box.east) / 2];
  let zoom = 0;
  for (let z = 0; z <= 18; z++) {
    const nw = project([box.north, box.west], z);
    const se = project([box.south, box.east], z);
    if (se.x - nw.x > size.width || se.y - nw.y > size.height) break;
    zoom = z;
  }
  return { center, zoom };
};

export const scenarios = () => {
  const list = [];
  for (const [device, size] of Object.entries(DEVICES)) {
    const start = fitBounds(DEFAULT_START_BOX, size);
    list.push({
      id: `start-view/${device}`,
      device,
      zoom: start.zoom,
      bounds: boundsAt(start.center, start.zoom, size),
    });
    for (const [place, center] of Object.entries(PLACES)) {
      for (const zoom of ZOOMS[place]) {
        list.push({
          id: `${place}/z${zoom}/${device}`,
          device,
          zoom,
          bounds: boundsAt(center, zoom, size),
        });
      }
    }
  }
  return list;
};

export const searchUrl = (bounds, limit) => {
  const params = new URLSearchParams({
    min_lat: String(bounds.south),
    min_lng: String(bounds.west),
    max_lat: String(bounds.north),
    max_lng: String(bounds.east),
  });
  if (limit !== undefined) params.set("limit", String(limit));
  return `${API}/search?${params}`;
};
