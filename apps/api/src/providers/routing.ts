/**
 * Road distance and time for quotes.
 *  straight - great-circle distance × 1.3 road factor at 30 km/h city average. No account needed.
 *             Good enough for development; NOT accurate enough to charge real riders.
 *  osrm     - OSRM (open source; self-host it for production). Not run here (no network).
 *  google   - Google Routes API computeRoutes. Needs GOOGLE_MAPS_API_KEY (paid). Not run here.
 */
import type { Config } from '../config.js';
import { haversine, LatLng } from '../lib/geo.js';

export interface RouteResult { distanceM: number; durationS: number; polyline?: string; provider: string }
export interface Router { name: string; route(points: LatLng[]): Promise<RouteResult> }

export class StraightLineRouter implements Router {
  name = 'straight';
  async route(points: LatLng[]): Promise<RouteResult> {
    let d = 0;
    for (let i = 1; i < points.length; i++) d += haversine(points[i - 1], points[i]);
    const distanceM = Math.round(d * 1.3);
    return { distanceM, durationS: Math.round(distanceM / (30 / 3.6)), provider: this.name };
  }
}

export class OsrmRouter implements Router {
  name = 'osrm';
  constructor(private base: string) {}
  async route(points: LatLng[]): Promise<RouteResult> {
    const coords = points.map((p) => `${p.lng},${p.lat}`).join(';');
    const res = await fetch(`${this.base}/route/v1/driving/${coords}?overview=simplified&geometries=polyline`);
    const j = (await res.json()) as any;
    if (j.code !== 'Ok') throw new Error(`OSRM: ${j.code}`);
    const r = j.routes[0];
    return { distanceM: Math.round(r.distance), durationS: Math.round(r.duration), polyline: r.geometry, provider: this.name };
  }
}

export class GoogleRouter implements Router {
  name = 'google';
  constructor(private key: string) {}
  async route(points: LatLng[]): Promise<RouteResult> {
    const wp = (p: LatLng) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': this.key, 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline' },
      body: JSON.stringify({
        origin: wp(points[0]), destination: wp(points[points.length - 1]),
        intermediates: points.slice(1, -1).map(wp), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE',
      }),
    });
    const j = (await res.json()) as any;
    const r = j.routes?.[0];
    if (!r) throw new Error(`Google Routes: ${j.error?.message ?? 'no route'}`);
    return { distanceM: r.distanceMeters, durationS: parseInt(r.duration, 10), polyline: r.polyline?.encodedPolyline, provider: this.name };
  }
}

export function createRouter(cfg: Config): Router {
  if (cfg.ROUTING_PROVIDER === 'osrm') return new OsrmRouter(cfg.OSRM_URL);
  if (cfg.ROUTING_PROVIDER === 'google') {
    if (!cfg.GOOGLE_MAPS_API_KEY) throw new Error('GOOGLE_MAPS_API_KEY is required');
    return new GoogleRouter(cfg.GOOGLE_MAPS_API_KEY);
  }
  return new StraightLineRouter();
}
