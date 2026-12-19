/**
 * Live check of the road-directions service in this server's settings (ROUTING_PROVIDER osrm or google):
 *   docker compose exec api node apps/api/dist/tools/check-route.js
 * It asks for two fixed test trips in Johannesburg and the route choices for one of them (no rider data), prints the
 * road distance, the time and how long the service took to answer, and exits with 1 if any answer was missing, wrong
 * or later than ROUTE_TIMEOUT_MS. In the app such a request is answered by FUO's own straight-line estimate instead.
 *
 * With --google-key-on-stdin it checks Google with a key read from standard input instead of the settings, so
 * install.sh can try a new key before it saves it (the key never appears on a command line):
 *   printf %s "$KEY" | docker compose exec -T api node apps/api/dist/tools/check-route.js --google-key-on-stdin
 * Each run sends three requests to the service; Google bills each one.
 */
import '../env.js';
import { loadConfig } from '../config.js';
import { haversine, type LatLng } from '../lib/geo.js';
import { GoogleRouter, OsrmRouter, ROUTE_TIMEOUT_MS, type RouteResult, type Router } from '../providers/routing.js';

const TRIPS: [name: string, from: LatLng, to: LatLng][] = [
  ['Sandton City to OR Tambo Airport', { lat: -26.107458, lng: 28.057492 }, { lat: -26.133135, lng: 28.241451 }],
  ['Rosebank Mall to Melrose Arch', { lat: -26.145422, lng: 28.043398 }, { lat: -26.131607, lng: 28.069222 }],
];

/** A real road is never shorter than the straight line, and these trips are never four times longer. */
const sensible = (r: RouteResult, from: LatLng, to: LatLng) => {
  const line = haversine(from, to);
  return r.distanceM >= line * 0.95 && r.distanceM <= line * 4 && r.durationS > 0;
};
/** The reason in plain words: no answer in time, no connection, or the service's own message (a wrong key, say). */
const why = (e: unknown) => {
  if (e instanceof Error && e.name === 'TimeoutError') return `no answer within ${ROUTE_TIMEOUT_MS / 1000} s`;
  if (e instanceof Error && e.message === 'fetch failed') {
    const code = (e.cause as { code?: string } | undefined)?.code;
    return `could not reach the service${code ? ` (${code})` : ''}`;
  }
  return e instanceof Error ? e.message : String(e);
};
const km = (m: number) => `${(m / 1000).toFixed(1)} km`;
const min = (s: number) => `${Math.max(1, Math.round(s / 60))} min`;

async function readStdin(): Promise<string> {
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s.replace(/\s+/g, '');
}

async function main() {
  const cfg = loadConfig();
  let router: Router, label: string;
  if (process.argv.includes('--google-key-on-stdin')) {
    const key = await readStdin();
    if (!key) { console.error('No Google key was given on standard input.'); process.exit(1); }
    router = new GoogleRouter(key); label = 'Google';
  } else if (cfg.ROUTING_PROVIDER === 'google') {
    if (!cfg.GOOGLE_MAPS_API_KEY) { console.error('ROUTING_PROVIDER=google needs GOOGLE_MAPS_API_KEY.'); process.exit(1); }
    router = new GoogleRouter(cfg.GOOGLE_MAPS_API_KEY); label = 'Google';
  } else if (cfg.ROUTING_PROVIDER === 'osrm') {
    router = new OsrmRouter(cfg.OSRM_URL); label = `OSRM, ${new URL(cfg.OSRM_URL).host}`;
  } else {
    console.error('ROUTING_PROVIDER is "straight": FUO estimates every distance itself and asks no directions service. Set ROUTING_PROVIDER to osrm or google, restart the API, then run this again.');
    process.exit(1);
  }

  console.log(`FUO directions check: ${label}. Each answer must come within ${ROUTE_TIMEOUT_MS / 1000} s.\n`);
  let failed = 0, slowest = 0;
  const ask = async <T>(what: string, call: () => Promise<T>, good: (r: T) => boolean, show: (r: T) => string) => {
    const t0 = Date.now();
    try {
      const r = await call();
      const ms = Date.now() - t0;
      slowest = Math.max(slowest, ms);
      const ok = good(r);
      if (!ok) failed++;
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}\n      ${ok ? show(r) : `answer does not look like a real road: ${show(r)}`}   [${label}, ${ms} ms]`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${what}\n      ${why(e)}   [${label}, ${Date.now() - t0} ms]`);
    }
  };
  for (const [name, from, to] of TRIPS)
    await ask(name, () => router.route([from, to]), (r) => sensible(r, from, to), (r) => `${km(r.distanceM)}, ${min(r.durationS)}`);
  const [name, from, to] = TRIPS[0];
  await ask(`Route choices, ${name}`, () => router.alternatives([from, to]),
    (rs) => rs.length > 0 && rs.every((r) => sensible(r, from, to) && (r.line?.length ?? 0) > 1),
    (rs) => `${rs.length} road${rs.length === 1 ? '' : 's'}: ${rs.map((r) => `${km(r.distanceM)} ${min(r.durationS)}`).join(', ')}`);

  const total = TRIPS.length + 1;
  console.log(failed
    ? `\n${failed} of ${total} checks failed. Bookings still work: when the directions service does not answer, FUO uses its own straight-line estimate, so prices are less exact and route choices do not follow streets.`
    : `\nAll ${total} directions checks passed: prices and route choices use real roads. Slowest answer: ${slowest} ms.`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
