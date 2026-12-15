/**
 * Load test: many riders booking at the same moment, against a running API.
 *
 *   npx tsx scripts/booking-load-test.ts [riders=1000] [apiUrl=http://localhost:8080] [perSecond]
 *   npx tsx scripts/booking-load-test.ts 5000 http://localhost:8080 300 800   (5000 riders, 300 bookings a second, 800 drivers online)
 *   With perSecond the bookings are spread out at that rate; without it they all start at the same instant.
 *
 * Uses DATABASE_URL to create test riders (phone +2769xxxxxxx, name "Load test") with a test card, signs their
 * access tokens with JWT_SECRET (the dev default unless set), then fires every rider's quote + booking at once.
 * Test drivers are copies of an approved seeded driver (profile, car, documents), put online around Johannesburg.
 * Checks afterwards: every booking stored once, no driver holding two offers or two active trips, no 5xx errors.
 * The test trips and riders are removed at the end. Never run it against production.
 */
import { randomUUID } from 'node:crypto';
import { createPool } from '../src/db/pool.js';
import { signAccess } from '../src/lib/tokens.js';
import { Redis } from 'ioredis';

const N = Number(process.argv[2] ?? 1000);
const APIS = (process.argv[3] ?? 'http://localhost:8080').split(','); // several copies: comma-separated, used in turn
const API = APIS[0];
const RATE = Number(process.argv[4] ?? 0);
const DRIVERS = Number(process.argv[5] ?? Math.min(1000, Math.ceil(N / 3)));   // online test drivers
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
const DB = process.env.DATABASE_URL ?? 'postgres://fuo:fuo@localhost:5432/fuo';
const SECRET = process.env.JWT_SECRET ?? 'dev-only-secret-change-me-dev-only-secret-change-me';
if (APIS.some((u) => /prod/i.test(u)) || process.env.NODE_ENV === 'production') throw new Error('Not against production');

const PLACES = [
  { lat: -26.1076, lng: 28.0567, address: 'Sandton City' }, { lat: -26.1458, lng: 28.0423, address: 'Rosebank Mall' },
  { lat: -26.1326, lng: 28.2311, address: 'OR Tambo Airport' }, { lat: -26.1046, lng: 28.0539, address: 'Nelson Mandela Square' },
  { lat: -26.2041, lng: 28.0473, address: 'Johannesburg CBD' }, { lat: -26.0905, lng: 28.0063, address: 'Randburg' },
];
const pct = (a: number[], p: number) => a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0;

async function main() {
  const db = createPool(DB);
  const tag = `load-${Date.now()}`;
  console.log(`Creating ${N} test riders…`);
  const users = (await db.query(`INSERT INTO users (phone, full_name, status)
      SELECT '+2769' || lpad(($1::int + g)::text, 7, '0'), $2, 'active' FROM generate_series(1, $3) g
      ON CONFLICT DO NOTHING RETURNING id`, [Math.floor(Math.random() * 8_000_000), `Load test ${tag}`, N])).rows.map((r) => r.id as string);
  await db.query(`INSERT INTO user_roles (user_id, role) SELECT unnest($1::uuid[]), 'rider' ON CONFLICT DO NOTHING`, [users]);
  await db.query(`INSERT INTO payment_methods (user_id, kind, gateway, token, brand, last4, exp_month, exp_year, is_default)
      SELECT unnest($1::uuid[]), 'card', 'mock', 'tok_visa_4242', 'Visa', '4242', 12, 2030, true`, [users]);
  const tokens = await Promise.all(users.map((id) => signAccess(SECRET, 3600, { id, roles: ['rider'], sid: randomUUID() })));
  // Drivers: copies of an approved seeded driver, so every check (documents, car, approval) passes for real.
  const tpl = (await db.query(`SELECT u.id FROM users u JOIN driver_profiles dp ON dp.user_id = u.id
      JOIN vehicles v ON v.driver_id = u.id AND v.active WHERE dp.approval_status = 'approved' AND u.status = 'active' AND v.ride_class = 'saver'
      ORDER BY u.created_at LIMIT 1`)).rows[0]?.id;
  if (!tpl) throw new Error('No approved saver driver to copy: seed the database first');
  const drivers = (await db.query(`INSERT INTO users (phone, full_name, gender, status)
      SELECT '+2768' || lpad(($1::int + g)::text, 7, '0'), $2, 'male', 'active' FROM generate_series(1, $3) g RETURNING id`,
    [Math.floor(Math.random() * 8_000_000), `Load test driver ${tag}`, DRIVERS])).rows.map((r) => r.id as string);
  await db.query(`INSERT INTO user_roles (user_id, role) SELECT unnest($1::uuid[]), 'driver'`, [drivers]);
  await db.query(`INSERT INTO driver_profiles SELECT (jsonb_populate_record(NULL::driver_profiles, to_jsonb(dp) || jsonb_build_object('user_id', d))).*
      FROM driver_profiles dp, unnest($1::uuid[]) d WHERE dp.user_id = $2`, [drivers, tpl]);
  await db.query(`INSERT INTO vehicles SELECT (jsonb_populate_record(NULL::vehicles, to_jsonb(v) || jsonb_build_object('id', gen_random_uuid(), 'driver_id', d,
      'plate', 'LT' || upper(substr(md5(d::text), 1, 8))))).* FROM vehicles v, unnest($1::uuid[]) d WHERE v.driver_id = $2 AND v.active`, [drivers, tpl]);
  await db.query(`INSERT INTO driver_documents SELECT (jsonb_populate_record(NULL::driver_documents, to_jsonb(x) || jsonb_build_object('id', gen_random_uuid(), 'driver_id', d))).*
      FROM driver_documents x, unnest($1::uuid[]) d WHERE x.driver_id = $2`, [drivers, tpl]);
  const dTokens = await Promise.all(drivers.map((id) => signAccess(SECRET, 3600, { id, roles: ['driver'], sid: randomUUID() })));
  let online = 0;
  for (let i = 0; i < dTokens.length; i += 50) {
    await Promise.all(dTokens.slice(i, i + 50).map(async (tok, j) => {
      const p = PLACES[(i + j) % PLACES.length];
      const r = await fetch(`${API}/v1/driver/online`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
        body: JSON.stringify({ lat: p.lat + (Math.random() - 0.5) * 0.03, lng: p.lng + (Math.random() - 0.5) * 0.03 }) });
      if (r.ok) online++; else if (i + j === 0) console.error('driver online failed:', r.status, await r.text());
    }));
  }
  console.log(`${online} of ${drivers.length} test drivers online.`);
  console.log(`${users.length} riders ready. Booking${RATE > 0 ? ` at ${RATE} a second` : " all at once"}…`);

  const call = async (method: string, url: string, token: string, body?: unknown, base = API) => {
    const r = await fetch(base + url, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const lat: number[] = [], latQ: number[] = [], latB: number[] = []; const codes: Record<string, number> = {}; const tripIds: string[] = [];
  const t0 = performance.now();
  await Promise.all(tokens.map(async (tok, i) => {
    const a = PLACES[i % PLACES.length], b = PLACES[(i + 1 + (i % 4)) % PLACES.length];
    if (RATE > 0) await new Promise((r) => setTimeout(r, (i / RATE) * 1000));
    const s = performance.now();
    try {
      const sq = performance.now();
      const q = await call('POST', '/v1/quotes', tok, { rideClass: 'saver', stops: [a, b] }, APIS[i % APIS.length]);
      if (q.status !== 200) { codes[`quote ${q.status} ${q.body?.error?.code ?? ''}`] = (codes[`quote ${q.status} ${q.body?.error?.code ?? ''}`] ?? 0) + 1; return; }
      latQ.push(performance.now() - sq); const sb = performance.now();
      const r = await call('POST', '/v1/trips', tok, { quoteId: q.body.quoteId }, APIS[(i + 1) % APIS.length]);
      const k = `book ${r.status}${r.status === 200 ? '' : ' ' + (r.body?.error?.code ?? '')}`;
      latB.push(performance.now() - sb);
      codes[k] = (codes[k] ?? 0) + 1;
      if (r.status === 200) tripIds.push(r.body.id);
    } catch (e) { codes[`network ${(e as Error).message}`] = (codes[`network ${(e as Error).message}`] ?? 0) + 1; }
    lat.push(performance.now() - s);
  }));
  const wall = (performance.now() - t0) / 1000;
  for (const a of [lat, latQ, latB]) a.sort((x, y) => x - y);

  // Correctness checks
  const stored = Number((await db.query(`SELECT count(*) n FROM trips WHERE rider_id = ANY($1::uuid[])`, [users])).rows[0].n);
  const dupQuotes = Number((await db.query(`SELECT count(*) n FROM (SELECT quote_id FROM trips WHERE rider_id = ANY($1::uuid[]) GROUP BY quote_id HAVING count(*) > 1) x`, [users])).rows[0].n);
  const twoOffers = Number((await db.query(`SELECT count(*) n FROM (SELECT driver_id FROM trip_offers WHERE status = 'pending' GROUP BY driver_id HAVING count(*) > 1) x`)).rows[0].n);
  const twoTrips = Number((await db.query(`SELECT count(*) n FROM (SELECT driver_id FROM trips WHERE status IN ('accepted','arrived','in_progress') AND driver_id IS NOT NULL GROUP BY driver_id HAVING count(*) > 1) x`)).rows[0].n);
  const offered = Number((await db.query(`SELECT count(DISTINCT trip_id) n FROM trip_offers o JOIN trips t ON t.id = o.trip_id WHERE t.rider_id = ANY($1::uuid[])`, [users])).rows[0].n);
  const fivexx = Object.entries(codes).filter(([k]) => / 5\d\d/.test(k)).reduce((s, [, v]) => s + v, 0);

  const out = {
    riders: users.length, apiCopies: APIS.length, mode: RATE > 0 ? `${RATE} bookings a second` : 'all at once', wallSeconds: +wall.toFixed(2), bookingsPerSecond: +(tripIds.length / wall).toFixed(1),
    latencyMs: { p50: Math.round(pct(lat, 50)), p95: Math.round(pct(lat, 95)), p99: Math.round(pct(lat, 99)), max: Math.round(lat[lat.length - 1] ?? 0) },
    quoteMs: { p50: Math.round(pct(latQ, 50)), p95: Math.round(pct(latQ, 95)) }, bookMs: { p50: Math.round(pct(latB, 50)), p95: Math.round(pct(latB, 95)) },
    results: codes, driversOnline: online, tripsOfferedToADriver: offered, checks: { bookingsStored: stored, bookingsOk: tripIds.length, sameQuoteBookedTwice: dupQuotes, driversWithTwoOffers: twoOffers, driversOnTwoTrips: twoTrips, serverErrors: fivexx },
  };
  console.log(JSON.stringify(out, null, 2));

  // Clean up: the test trips and riders go.
  await db.query(`DELETE FROM trips WHERE rider_id = ANY($1::uuid[])`, [users]).catch((e) => console.error('cleanup trips:', e.message));
  await db.query(`DELETE FROM quotes WHERE rider_id = ANY($1::uuid[])`, [users]).catch(() => {});
  await db.query(`DELETE FROM payment_methods WHERE user_id = ANY($1::uuid[])`, [users]).catch(() => {});
  await db.query(`DELETE FROM user_roles WHERE user_id = ANY($1::uuid[])`, [users]).catch(() => {});
  const redis = new Redis(REDIS);
  if (drivers.length) await redis.zrem('drivers:geo', ...drivers);
  for (const d of drivers) await redis.del(`driver:${d}`, `driver:${d}:state`);
  await redis.quit();
  await db.query(`DELETE FROM trip_offers WHERE driver_id = ANY($1::uuid[])`, [drivers]).catch(() => {});
  await db.query(`DELETE FROM vehicles WHERE driver_id = ANY($1::uuid[])`, [drivers]).catch(() => {});
  await db.query(`DELETE FROM driver_documents WHERE driver_id = ANY($1::uuid[])`, [drivers]).catch(() => {});
  await db.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[...users, ...drivers]]).catch((e) => console.error('cleanup users (kept, marked "Load test"):', e.message));
  await db.end();
  const ok = stored === tripIds.length && dupQuotes === 0 && twoOffers === 0 && twoTrips === 0 && fivexx === 0;
  console.log(ok ? 'PASS' : 'FAIL'); process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
