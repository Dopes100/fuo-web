/**
 * AUDIT (reviewer routelock): which trips get a route lock at booking.
 *  - a routing-provider error at booking is swallowed: the trip runs with NO lock and NO silence watch;
 *  - day hire is meant to have no fixed road, but the check reads a field that is never written, so it IS locked.
 * A FAILING test shows the defect.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { routeWatchTick } from '../src/modules/trips/routelock.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const A = place('sandton'), B = place('rosebank');

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550381', hirer: '+27715550382', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  for (const k of ['rider', 'hirer']) await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

const tick = (s: number) => { t.clock.t += s * 1000; };
const trip = async (id: string, who = 'rider') => (await t.call('GET', `/v1/trips/${id}`, tok[who])).body;
const incidents = (id: string) => t.db.query('SELECT kind, description FROM incidents WHERE trip_id = $1 ORDER BY created_at', [id]).then((r) => r.rows);
const east = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat, lng: p.lng + m / (111320 * Math.cos((p.lat * Math.PI) / 180)) });

describe('AUDIT route lock at booking', () => {
  it('a routing error while booking must not leave the trip unwatched without anyone knowing', async () => {
    t.clock.t = Date.now();
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, B] })).body;
    // The maps provider answers the quote, then fails once (quota, time-out, 5xx) when asked for the roads.
    const real = t.ctx.router.alternatives.bind(t.ctx.router);
    const errs = t.ctx.log.error; let logged = 0; t.ctx.log.error = () => { logged++; };
    t.ctx.router.alternatives = async () => { throw new Error('Google Routes: RESOURCE_EXHAUSTED'); };
    const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId, routeChoice: 'fastest' });
    t.ctx.router.alternatives = real; t.ctx.log.error = errs;
    expect(b.status).toBe(200);
    const id = b.body.id as string;
    const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
    await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
    const pin = (await trip(id)).pin;
    await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
    expect((await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
    const view = await trip(id);
    // The car drives 6 km away from the road, then both phones go dark for 5 minutes.
    tick(30); await t.call('POST', '/v1/driver/location', tok.thabo, east(A, 6000)); await routeWatchTick(t.ctx);
    tick(300); await routeWatchTick(t.ctx);
    const inc = await incidents(id);
    await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
    await t.db.query(`UPDATE trips SET status = 'completed' WHERE id = $1 AND status <> 'completed'`, [id]);
    expect(logged).toBe(1);   // the only trace: one log line "route lock failed"
    expect({ bookingSays: b.body.routeChoice, lockOnTrip: !!view.routeLock, alarms: inc.map((i: any) => i.kind) })
      .toEqual({ bookingSays: 'fastest', lockOnTrip: true, alarms: ['sos'] });
  });

  it('day hire ("the rider tells the driver where to go") is not locked to the pickup -> drop-off road', async () => {
    t.clock.t = Date.now();
    const q = await t.call('POST', '/v1/quotes', tok.hirer, { rideClass: 'exec', pax: 4, stops: [A, B], hire: { days: 1, hoursPerDay: 8, overnight: false } });
    expect(q.status).toBe(200);
    expect(q.body.hire).toBeTruthy();
    const b = await t.call('POST', '/v1/trips', tok.hirer, { quoteId: q.body.quoteId });
    expect(b.status).toBe(200);
    const row = (await t.db.query(`SELECT status, options->'hire' AS hire_in_options, route_line IS NOT NULL AS locked, jsonb_array_length(route_line) AS points FROM trips WHERE id = $1`, [b.body.id])).rows[0];
    const breakdown = (await t.db.query(`SELECT breakdown->'hire' IS NOT NULL AND breakdown->'hire' <> 'null'::jsonb AS is_hire FROM quotes WHERE id = $1`, [q.body.quoteId])).rows[0];
    expect(breakdown.is_hire).toBe(true);
    // The trip on the road (state set directly: a hire trip is dispatched 15 min before its start time).
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    await t.db.query(`UPDATE trips SET status = 'in_progress', driver_id = $2, started_at = now() WHERE id = $1`, [b.body.id, ids.thabo]);
    // The client asks to be driven to a meeting 3 km east of the straight pickup -> drop-off line.
    await t.call('POST', '/v1/driver/location', tok.thabo, east(A, 3000));
    const inc = await incidents(b.body.id);
    await t.db.query(`UPDATE trips SET status = 'completed' WHERE id = $1`, [b.body.id]);
    expect({ locked: row.locked, alarms: inc.map((i: any) => `${i.kind}: ${i.description}`) }).toEqual({ locked: false, alarms: [] });
  });
});
