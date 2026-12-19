/**
 * AUDIT (concurrency around cancel):
 *  1. cancel() decides who pays a fee from an UNLOCKED read of the trip (t0) and uses t0.driver_id after the locked
 *     transition. If the driver drops the trip at the same moment, the rider's cancel still charges the late
 *     cancellation fee and pays it to the driver who had already given the trip back.
 *  2. respond() locks the offer row and then the trip row; a rider's cancel locks the trip row and then updates the
 *     offer row. Opposite order: when the two meet, Postgres has to break a deadlock (1 s stall, one of them gets 500).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550161', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  (t.ctx.log as any).error = () => {};   // the deadlock is reported by the HTTP status below
});
afterAll(async () => { await t?.close(); });

async function bookOffered() {
  await t.db.query(`UPDATE trip_offers SET status = 'cancelled' WHERE status = 'pending'`);
  await t.db.query(`UPDATE trips SET status = 'cancelled' WHERE status NOT IN ('completed','cancelled','no_driver')`);
  await t.db.query(`UPDATE platform_settings SET value = '100' WHERE key = 'auth_fail_limit'`);
  await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
  const q = await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  const trip = (await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.body.quoteId })).body;
  const offer = (await t.call('GET', '/v1/driver/offer', tok.thabo)).body;
  if (trip.status !== 'offered' || !offer?.id) throw new Error(`setup: trip ${trip.status ?? JSON.stringify(trip)} offer ${offer?.id}`);
  return { trip, offer };
}

describe('AUDIT concurrency: cancel', () => {
  it('driver drops the trip while the rider cancels: the rider must not pay a late-cancellation fee to that driver', async () => {
    let charged = 0, tries = 0; const seen: string[] = [];
    for (let i = 0; i < 8 && !charged; i++) {
      const { trip, offer } = await bookOffered();
      await t.call('POST', `/v1/offers/${offer.id}/accept`, tok.thabo);
      await t.db.query(`UPDATE trips SET accepted_at = accepted_at - interval '3 minutes' WHERE id = $1`, [trip.id]);   // past the 2 free minutes
      const before = await owed(t.db, `driver_payable:${ids.thabo}`);
      tries++;
      const [drop, cancel] = await Promise.all([
        t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.thabo, { reason: 'flat tyre' }),     // driver: "I cannot come" -> trip goes back to the search
        t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.rider, { reasonCode: 'plans_changed' }),
      ]);
      const events = (await t.db.query(`SELECT type FROM trip_events WHERE trip_id = $1 AND type IN ('driver_dropped','cancelled') ORDER BY id`, [trip.id])).rows.map((r) => r.type).join('>');
      const earned = (await owed(t.db, `driver_payable:${ids.thabo}`)) - before;
      seen.push(`${drop.status}/${cancel.status} ${events} fee=${cancel.body?.cancellationFee?.cents ?? 0} driver+${earned}`);
      if (drop.status === 200 && drop.body.refound && cancel.body?.cancellationFee?.status === 'succeeded') charged++;
    }
    // Expected: when the driver's drop went through first, the rider cancels a trip that has no driver: no fee.
    expect({ riderChargedAfterDriverDropped: charged, tries, outcomes: seen }).toEqual({ riderChargedAfterDriverDropped: 0, tries, outcomes: seen });
  });

  it('driver accepts while the rider cancels: no request may end in a server error (lock order offer->trip vs trip->offer)', async () => {
    const results: string[] = []; let serverErrors = 0, slow = 0;
    for (const delay of [0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 1, 2, 3, 4, 5, 6]) {
      if (serverErrors) break;
      const { trip, offer } = await bookOffered();
      const t0 = Date.now();
      const cancel = t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.rider, { reasonCode: 'mistake' });
      if (delay) await sleep(delay);
      const accept = t.call('POST', `/v1/offers/${offer.id}/accept`, tok.thabo);
      const [c, a] = await Promise.all([cancel, accept]);
      const ms = Date.now() - t0;
      if (c.status >= 500 || a.status >= 500) serverErrors++;
      if (ms > 900) slow++;
      results.push(`delay ${delay}ms: cancel ${c.status} accept ${a.status} in ${ms} ms`);
    }
    // Expected: one of the two wins cleanly (200 + 409), never a 500 and never a 1-second lock wait.
    expect({ serverErrors, stalledOverOneSecond: slow, last: results[results.length - 1] }).toEqual({ serverErrors: 0, stalledOverOneSecond: 0, last: results[results.length - 1] });
  });
});
