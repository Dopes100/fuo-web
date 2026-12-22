/**
 * AUDIT (dispatch / location): what the matcher does with drivers whose phones are silent.
 *  1. A parked driver: the driver app only sends a fix after the car moved 20 m (expo-location distanceInterval: 20,
 *     apps/mobile/src/app/driver.tsx:65), so a waiting driver sends nothing. The server calls a position older than
 *     LOCATION_STALE_S (60 s) stale and skips the driver, while GET /v1/driver/me still says "online".
 *  2. Ghosts: nothing ever removes a silent driver from the Redis set drivers:geo. loadCandidates() cuts the list to the
 *     nearest 100 non-busy drivers BEFORE it looks at how old their positions are, so 100 ghosts near a pickup hide a
 *     live, free driver a little further away.
 *  3. Redis loses its data (restart / failover) while the API keeps running: every driver is silently offline.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setup, T, place, driverSeed } from './helpers.js';
import { sweep } from '../src/modules/dispatch/service.js';
import { signAccess } from '../src/lib/tokens.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ riderA: '+27715550161', riderB: '+27715550162', riderC: '+27715550163', thabo: '+27795550111', sipho: '+27615550133' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  for (const k of ['riderA', 'riderB', 'riderC'])
    await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

async function book(who: string) {
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  return (await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId })).body;
}
async function reset() {
  await t.db.query(`UPDATE trip_offers SET status = 'cancelled' WHERE status = 'pending'`);
  await t.db.query(`UPDATE trips SET status = 'cancelled' WHERE status NOT IN ('completed','cancelled','no_driver')`);
  await t.redis.del('drivers:geo');
  for (const k of await t.redis.keys('driver:*:state')) await t.redis.del(k);
}
/** Approved saver drivers, copied from a seeded one (same way as scripts/booking-load-test.ts). */
async function cloneDrivers(n: number) {
  const tpl = ids.thabo;
  const drivers = (await t.db.query(`INSERT INTO users (phone, full_name, gender, status)
    SELECT '+27680' || lpad(g::text, 6, '0'), 'Ghost driver', 'male', 'active' FROM generate_series(1, $1) g RETURNING id`, [n])).rows.map((r) => r.id as string);
  await t.db.query(`INSERT INTO user_roles (user_id, role) SELECT unnest($1::uuid[]), 'driver'`, [drivers]);
  await t.db.query(`INSERT INTO driver_profiles SELECT (jsonb_populate_record(NULL::driver_profiles, to_jsonb(dp) || jsonb_build_object('user_id', d))).*
    FROM driver_profiles dp, unnest($1::uuid[]) d WHERE dp.user_id = $2`, [drivers, tpl]);
  await t.db.query(`INSERT INTO vehicles SELECT (jsonb_populate_record(NULL::vehicles, to_jsonb(v) || jsonb_build_object('id', gen_random_uuid(), 'driver_id', d,
    'plate', 'GH' || upper(substr(md5(d::text), 1, 8))))).* FROM vehicles v, unnest($1::uuid[]) d WHERE v.driver_id = $2 AND v.active`, [drivers, tpl]);
  await t.db.query(`INSERT INTO driver_documents SELECT (jsonb_populate_record(NULL::driver_documents, to_jsonb(x) || jsonb_build_object('id', gen_random_uuid(), 'driver_id', d))).*
    FROM driver_documents x, unnest($1::uuid[]) d WHERE x.driver_id = $2`, [drivers, tpl]);
  const tokens = await Promise.all(drivers.map((id) => signAccess(t.ctx.cfg.JWT_SECRET, 3600, { id, roles: ['driver'], sid: randomUUID() })));
  return { drivers, tokens };
}

describe('AUDIT dispatch: silent phones', () => {
  it('a parked driver who is online stops getting trips after 60 seconds', async () => {
    expect((await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'))).body).toEqual({ online: true });
    // The car is parked about 1.2 km from the pickup. The phone sends no fix because it has not moved 20 m.
    t.clock.t += 61_000;
    expect((await t.call('GET', '/v1/driver/me', tok.thabo)).body.online).toBe(true);   // the driver app shows "You are online"
    const trip = await book('riderA');
    // Expected: the only online driver, about 1.2 km away, is offered the trip.
    expect(trip.status).toBe('offered');
  });

  it('the parked driver is skipped as stale_location and the rider ends with no_driver', async () => {
    const live = (await t.db.query(`SELECT id FROM trips WHERE rider_id = $1 AND status = 'requested'`, [ids.riderA])).rows[0];
    t.clock.t += 181_000;
    await sweep(t.ctx);
    const ev = (await t.db.query(`SELECT data FROM trip_events WHERE trip_id = $1 AND type = 'no_driver'`, [live?.id])).rows[0];
    // Expected: no such event (the driver was online and free the whole time).
    expect(ev?.data?.skipped ?? null).toBeNull();
  });

  it('100 silent drivers near the pickup hide a live, free driver 1.5 km away', async () => {
    await reset();
    const { tokens } = await cloneDrivers(101);
    const p = place('sandton');
    // 101 drivers went online within about 300 m of the pickup, then their phones went quiet (app closed, battery, no signal).
    for (let i = 0; i < tokens.length; i += 25)
      await Promise.all(tokens.slice(i, i + 25).map((tk, j) => t.call('POST', '/v1/driver/online', tk, { lat: p.lat + ((i + j) % 11 - 5) * 0.0004, lng: p.lng + ((i + j) % 7 - 3) * 0.0004 })));
    t.clock.t += 10 * 60_000;
    // Sipho is online, free and fresh, about 1.5 km from the pickup (inside the first search circle).
    const sipho = { lat: p.lat - 0.0125, lng: p.lng };
    expect((await t.call('POST', '/v1/driver/online', tok.sipho, sipho)).body).toEqual({ online: true });
    expect(await t.redis.zcard('drivers:geo')).toBe(102);                                  // the ghosts are still "online" in Redis
    const trip = await book('riderB');
    const offered = (await t.db.query(`SELECT driver_id FROM trip_offers WHERE trip_id = $1`, [trip.id])).rows.map((r) => r.driver_id);
    // Expected: the trip is offered to Sipho.
    expect({ status: trip.status, offeredTo: offered }).toEqual({ status: 'offered', offeredTo: [ids.sipho] });
  });

  it('after Redis loses its data, a driver who is still sending GPS stays invisible to dispatch', async () => {
    await reset();
    expect((await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'))).body).toEqual({ online: true });
    await t.redis.flushdb();                                                                // Redis restarted without its data; the API keeps running
    const fix = await t.call('POST', '/v1/driver/location', tok.thabo, { ...at('d1'), accuracyM: 8 });   // the phone keeps reporting
    expect(fix.status).toBe(200);
    const pg = (await t.db.query('SELECT online FROM driver_presence WHERE driver_id = $1', [ids.thabo])).rows[0].online;
    const trip = await book('riderC');
    // Expected: the driver is still online (Postgres says so and the phone is reporting), so the trip is offered.
    expect({ postgresSaysOnline: pg, redisHasDriver: await t.redis.zcard('drivers:geo'), trip: trip.status })
      .toEqual({ postgresSaysOnline: true, redisHasDriver: 1, trip: 'offered' });
  });
});
