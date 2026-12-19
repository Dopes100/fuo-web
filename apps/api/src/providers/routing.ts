/**
 * Road distance and time for quotes.
 *  straight - great-circle distance × 1.3 road factor at 30 km/h city average. No account needed.
 *             Good enough for development; NOT accurate enough to charge real riders.
 *  osrm     - OSRM (open source; self-host it for production). Not run here (no network).
 *  google   - Google Routes API computeRoutes. Needs GOOGLE_MAPS_API_KEY (paid). Not run here.
 *
 * alternatives(): up to 3 different roads for the same trip, each with its line, for the rider's route choice and the
 * route-lock alarm. OSRM and Google return real roads (not run here). The built-in router returns approximate shapes:
 * the direct line and two bends to either side, so the feature can be built and tested; they do not follow streets.
 */
import type { Config } from '../config.js';
import { haversine, LatLng } from '../lib/geo.js';

export interface RouteResult { distanceM: number; durationS: number; polyline?: string; provider: string; line?: [number, number][] }
export interface Router { name: string; route(points: LatLng[]): Promise<RouteResult>; alternatives(points: LatLng[]): Promise<RouteResult[]> }

/** Google / OSRM encoded polyline -> [[lat,lng], ...]. */
export function decodePolyline(s: string, precision = 5): [number, number][] {
  const f = 10 ** precision, out: [number, number][] = [];
  let i = 0, lat = 0, lng = 0;
  while (i < s.length) {
    for (const k of [0, 1]) {
      let b, shift = 0, r = 0;
      do { b = s.charCodeAt(i++) - 63; r |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = r & 1 ? ~(r >> 1) : r >> 1;
      if (k === 0) lat += d; else lng += d;
    }
    out.push([lat / f, lng / f]);
  }
  return out;
}
const lineLen = (l: [number, number][]) => l.slice(1).reduce((a, p, i) => a + haversine({ lat: l[i][0], lng: l[i][1] }, { lat: p[0], lng: p[1] }), 0);

export class StraightLineRouter implements Router {
  name = 'straight';
  async route(points: LatLng[]): Promise<RouteResult> {
    let d = 0;
    for (let i = 1; i < points.length; i++) d += haversine(points[i - 1], points[i]);
    const distanceM = Math.round(d * 1.3);
    return { distanceM, durationS: Math.round(distanceM / (30 / 3.6)), provider: this.name };
  }
  /** Approximate shapes: direct, a bend to one side (18% of each leg) and a wider bend to the other (30%). */
  async alternatives(points: LatLng[]): Promise<RouteResult[]> {
    return [0, 0.18, -0.3].map((bend) => {
      const line: [number, number][] = [[points[0].lat, points[0].lng]];
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        // Bend: move the middle of the leg sideways (perpendicular), then draw two straight halves, 8 points each.
        const m = { lat: (a.lat + b.lat) / 2 - (b.lng - a.lng) * bend, lng: (a.lng + b.lng) / 2 + (b.lat - a.lat) * bend };
        for (const [p, q] of [[a, m], [m, b]] as const) for (let k = 1; k <= 8; k++) line.push([p.lat + (q.lat - p.lat) * k / 8, p.lng + (q.lng - p.lng) * k / 8]);
      }
      const distanceM = Math.round(lineLen(line) * 1.3);
      return { distanceM, durationS: Math.round(distanceM / (30 / 3.6)), provider: this.name, line };
    });
  }
}

/** How long a road-distance service may take before FUO uses its own estimate instead (see FallbackRouter). */
export const ROUTE_TIMEOUT_MS = 5000;

export class OsrmRouter implements Router {
  name = 'osrm';
  constructor(private base: string) {}
  async route(points: LatLng[]): Promise<RouteResult> {
    const coords = points.map((p) => `${p.lng},${p.lat}`).join(';');
    const res = await fetch(`${this.base}/route/v1/driving/${coords}?overview=simplified&geometries=polyline`, { signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS) });
    const j = (await res.json()) as any;
    if (j.code !== 'Ok') throw new Error(`OSRM: ${j.code}`);
    const r = j.routes[0];
    return { distanceM: Math.round(r.distance), durationS: Math.round(r.duration), polyline: r.geometry, provider: this.name };
  }
  async alternatives(points: LatLng[]): Promise<RouteResult[]> {
    const coords = points.map((p) => `${p.lng},${p.lat}`).join(';');
    const res = await fetch(`${this.base}/route/v1/driving/${coords}?alternatives=3&overview=full&geometries=polyline`, { signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS) });
    const j = (await res.json()) as any;
    if (j.code !== 'Ok') throw new Error(`OSRM: ${j.code}`);
    return j.routes.map((r: any) => ({ distanceM: Math.round(r.distance), durationS: Math.round(r.duration), provider: this.name, line: decodePolyline(r.geometry) }));
  }
}

export class GoogleRouter implements Router {
  name = 'google';
  constructor(private key: string) {}
  async route(points: LatLng[]): Promise<RouteResult> {
    const wp = (p: LatLng) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST', signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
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
  async alternatives(points: LatLng[]): Promise<RouteResult[]> {
    const wp = (p: LatLng) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST', signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': this.key, 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline' },
      body: JSON.stringify({ origin: wp(points[0]), destination: wp(points[points.length - 1]), intermediates: points.slice(1, -1).map(wp),
        travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', computeAlternativeRoutes: points.length === 2 }),
    });
    const j = (await res.json()) as any;
    if (!j.routes?.length) throw new Error(`Google Routes: ${j.error?.message ?? 'no route'}`);
    return j.routes.map((r: any) => ({ distanceM: r.distanceMeters, durationS: parseInt(r.duration, 10), provider: this.name, line: decodePolyline(r.polyline.encodedPolyline) }));
  }
}

/**
 * A road-distance service that is down, slow or refuses a request must never stop people booking: after
 * ROUTE_TIMEOUT_MS, or on any error, FUO's own estimate answers instead. Its results say provider 'straight', so
 * prices and logs show the distance was estimated. Wraps OSRM and Google.
 */
export class FallbackRouter implements Router {
  readonly name: string;
  constructor(private primary: Router, private backup: Router = new StraightLineRouter(), private timeoutMs = ROUTE_TIMEOUT_MS,
    private warn: (msg: string) => void = (m) => console.warn(m)) {
    this.name = primary.name;
  }
  private async withBackup<T>(what: string, ask: () => Promise<T>, instead: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([ask(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${this.timeoutMs} ms`)), this.timeoutMs);
      })]);
    } catch (e) {
      this.warn(`${this.primary.name} ${what} failed (${e instanceof Error ? e.message : String(e)}); using FUO's own distance estimate`);
      return instead();
    } finally {
      clearTimeout(timer);
    }
  }
  route(points: LatLng[]) { return this.withBackup('route', () => this.primary.route(points), () => this.backup.route(points)); }
  alternatives(points: LatLng[]) { return this.withBackup('alternatives', () => this.primary.alternatives(points), () => this.backup.alternatives(points)); }
}

export function createRouter(cfg: Config): Router {
  if (cfg.ROUTING_PROVIDER === 'osrm') return new FallbackRouter(new OsrmRouter(cfg.OSRM_URL));
  if (cfg.ROUTING_PROVIDER === 'google') {
    if (!cfg.GOOGLE_MAPS_API_KEY) throw new Error('GOOGLE_MAPS_API_KEY is required');
    return new FallbackRouter(new GoogleRouter(cfg.GOOGLE_MAPS_API_KEY));
  }
  return new StraightLineRouter();
}
