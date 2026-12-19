/**
 * AUDIT (dispatch): the 2-second dispatch sweep releases scheduled trips with ONE statement for every due trip.
 * A rider may hold a scheduled trip next to a live trip (requestTrip allows it), but the database allows only one
 * live trip per rider (trips_one_live_per_rider). When such a scheduled trip comes due, the statement fails for
 * everybody and sweep() throws before it (re)dispatches any waiting trip.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { sweep } from '../src/modules/dispatch/service.js';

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

async function quote(who: string) {
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  expect(q.status).toBe(200);
  return q.body.quoteId as string;
}
const status = async (id: string) => (await t.db.query('SELECT status FROM trips WHERE id = $1', [id])).rows[0].status;

describe('AUDIT dispatch: one rider can stop the dispatch sweep for everyone', () => {
  it('a scheduled trip that comes due while its rider is on another trip makes sweep() throw; other riders are not dispatched', async () => {
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    // Rider A is on a live trip (accepted by Thabo).
    const a1 = await t.call('POST', '/v1/trips', tok.riderA, { quoteId: await quote('riderA') });
    expect(a1.body.status).toBe('offered');
    const offer = await t.call('GET', '/v1/driver/offer', tok.thabo);
    expect((await t.call('POST', `/v1/offers/${offer.body.id}/accept`, tok.thabo)).body.status).toBe('accepted');
    // Rider A also has a ride scheduled 16 minutes from now: the API accepts it.
    const s = await t.call('POST', '/v1/trips', tok.riderA, { quoteId: await quote('riderA'), scheduledFor: new Date(t.clock.t + 16 * 60_000).toISOString() });
    expect(s.status).toBe(200);
    expect(s.body.status).toBe('scheduled');
    // Rider B books now. No driver is free yet, so the trip waits for the sweep.
    const b1 = await t.call('POST', '/v1/trips', tok.riderB, { quoteId: await quote('riderB') });
    expect(b1.body.status).toBe('requested');
    // A free driver comes online; 90 s later rider A's scheduled trip is inside the 15-minute release window.
    await t.call('POST', '/v1/driver/online', tok.sipho, at('d3'));
    t.clock.t += 90_000;
    await t.call('POST', '/v1/driver/location', tok.sipho, at('d3'));

    let err: any = null;
    await sweep(t.ctx).catch((e) => { err = e; });
    await sweep(t.ctx).catch(() => {});   // the next 2-second tick fails the same way
    // Expected: the sweep survives and rider B's waiting trip is offered to the free driver.
    expect({ sweepError: err ? `${err.code} ${err.constraint ?? err.message}` : null, riderB: await status(b1.body.id) })
      .toEqual({ sweepError: null, riderB: 'offered' });
  });

  it('two scheduled trips of one rider, due in the same window, make every sweep fail until someone repairs the data', async () => {
    // Clean slate (the trips from the first test are closed by hand).
    await t.db.query(`UPDATE trip_offers SET status = 'cancelled' WHERE status = 'pending'`);
    await t.db.query(`UPDATE trips SET status = 'cancelled' WHERE status NOT IN ('completed','cancelled','no_driver')`);
    const s1 = await t.call('POST', '/v1/trips', tok.riderC, { quoteId: await quote('riderC'), scheduledFor: new Date(t.clock.t + 16 * 60_000).toISOString() });
    const s2 = await t.call('POST', '/v1/trips', tok.riderC, { quoteId: await quote('riderC'), scheduledFor: new Date(t.clock.t + 17 * 60_000).toISOString() });
    expect([s1.body.status, s2.body.status]).toEqual(['scheduled', 'scheduled']);   // both bookings are accepted
    t.clock.t += 150_000;                                                           // both are now due for release
    const errors: string[] = [];
    for (let i = 0; i < 5; i++) await sweep(t.ctx).catch((e) => errors.push(e.constraint ?? e.message));
    // Expected: no failing sweeps, and at least the first scheduled trip was released to the search.
    expect({ failedSweeps: errors.length, constraint: errors[0] ?? null, s1: await status(s1.body.id), s2: await status(s2.body.id) })
      .toEqual({ failedSweeps: 0, constraint: null, s1: expect.stringMatching(/requested|offered/), s2: 'scheduled' });
  });
});
