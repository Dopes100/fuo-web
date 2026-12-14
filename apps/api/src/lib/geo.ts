export interface LatLng { lat: number; lng: number }

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversine(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** WKT for PostGIS: note PostGIS order is (lng lat). */
export const pointWkt = (p: LatLng) => `SRID=4326;POINT(${p.lng} ${p.lat})`;

/** Approximate circle polygon (used to seed circular hotspots from the prototype). */
export function circleWkt(c: LatLng, radiusM: number, segments = 32): string {
  const pts: string[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = (2 * Math.PI * i) / segments;
    const dLat = (radiusM * Math.cos(t)) / 111320;
    const dLng = (radiusM * Math.sin(t)) / (111320 * Math.cos(rad(c.lat)));
    pts.push(`${(c.lng + dLng).toFixed(6)} ${(c.lat + dLat).toFixed(6)}`);
  }
  pts[pts.length - 1] = pts[0];
  return `SRID=4326;POLYGON((${pts.join(',')}))`;
}

/** Geohash (used for demand-heat-map cells). */
export function geohash(p: LatLng, precision = 6): string {
  const B = '0123456789bcdefghjkmnpqrstuvwxyz';
  let lat: [number, number] = [-90, 90], lng: [number, number] = [-180, 180];
  let hash = '', bit = 0, ch = 0, even = true;
  while (hash.length < precision) {
    const r = even ? lng : lat, v = even ? p.lng : p.lat, mid = (r[0] + r[1]) / 2;
    if (v >= mid) { ch = (ch << 1) | 1; r[0] = mid; } else { ch = ch << 1; r[1] = mid; }
    even = !even;
    if (++bit === 5) { hash += B[ch]; bit = 0; ch = 0; }
  }
  return hash;
}

export const LatLngSchemaShape = { lat: { min: -90, max: 90 }, lng: { min: -180, max: 180 } };
