/**
 * AUDIT (trip state machine): the server never checks WHERE the driver is when they say "I have arrived"
 * (trips/service.ts arrive -> move(..., 'arrived') with no extra check), although it has the driver's live position.
 * "Arrived" is what (a) stops the lateness clock (reliability.ts lateness() only looks at status 'accepted'),
 * (b) makes the rider's cancellation chargeable at once, and (c) starts the 5-minute no-show timer that lets the
 * driver cancel and be paid the fee.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { lateWatch } from '../src/modules/trips/reliability.js';
import { owed } from '../src/modules/payments/ledger.js';
import { haversine } from '../src/lib/geo.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550161', rider2: '+27715550162', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  for (const k of ['rider', 'rider2'])
    await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
});
afterAll(async () => { await t?.close(); });

async function bookAndAccept(who: string) {
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  const trip = (await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId })).body;
  const offer = await t.call('GET', '/v1/driver/offer', tok.thabo);
  expect((await t.call('POST', `/v1/offers/${offer.body.id}/accept`, tok.thabo)).body.status).toBe('accepted');
  return trip;
}

describe('AUDIT trips: "arrived" and "completed" are accepted from anywhere', () => {
  it('a driver 1.2 km away marks "arrived", never moves, and is paid a no-show fee 5 minutes later', async () => {
    const trip = await bookAndAccept('rider');
    const km = haversine(at('d1'), place('sandton')) / 1000;
    expect(km).toBeGreaterThan(1);                                                    // the driver's last GPS fix is over 1 km from the pickup
    const arrived = await t.call('POST', `/v1/trips/${trip.id}/arrived`, tok.thabo);   // two seconds after accepting, without moving
    const asRider = (await t.call('GET', `/v1/trips/${trip.id}`, tok.rider)).body;
    const swap = await t.call('POST', `/v1/trips/${trip.id}/new-driver`, tok.rider);
    t.clock.t += 20 * 60_000;                                                         // 20 minutes pass; the driver still has not come
    await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));                 // still parked at the same place
    const autoSwaps = await lateWatch(t.ctx);
    const before = await owed(t.db, `driver_payable:${ids.thabo}`);
    const noShow = await t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.thabo, { reason: 'no_show' });
    const earned = (await owed(t.db, `driver_payable:${ids.thabo}`)) - before;
    // Expected: "arrived" is refused 1.2 km from the pickup, so the rider can still swap the late driver and no fee is charged.
    // (Two seconds after accepting the driver is not late yet, so the swap answers not_late_yet, the normal answer for a driver
    // on the way, instead of no_driver_to_replace; FUO's own swap after 15 minutes late then replaces the driver.)
    expect({
      arrivedAccepted: arrived.status === 200 && arrived.body.status === 'arrived',
      riderSeesLateness: asRider.late !== null,
      riderMaySwap: swap.status === 200 ? true : swap.body.error.code,
      lateDriverReplacedByFuo: autoSwaps,
      noShowFee: noShow.body.cancellationFee ?? null,
      driverEarnedCents: earned,
    }).toEqual({ arrivedAccepted: false, riderSeesLateness: true, riderMaySwap: 'not_late_yet', lateDriverReplacedByFuo: 1, noShowFee: null, driverEarnedCents: 0 });
  });

  it('a driver can start with the PIN and complete 4 km from the drop-off seconds later; the full upfront fare is captured', async () => {
    t.clock.t = Date.now();                                                           // back to real time (offers are timed by the database clock)
    await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
    const trip = await bookAndAccept('rider2');
    await t.call('POST', `/v1/trips/${trip.id}/arrived`, tok.thabo);
    const pin = (await t.call('GET', `/v1/trips/${trip.id}`, tok.rider2)).body.pin;
    expect((await t.call('POST', `/v1/trips/${trip.id}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
    const kmFromDropoff = haversine(at('d1'), place('rosebank')) / 1000;
    const done = await t.call('POST', `/v1/trips/${trip.id}/complete`, tok.thabo, {});
    const routePoints = (await t.db.query('SELECT count(*)::int n FROM trip_routes WHERE trip_id = $1', [trip.id])).rows[0].n;
    // Expected: a completion with no driven distance, kilometres from the drop-off, is refused or held for review.
    expect({ kmFromDropoff: Math.round(kmFromDropoff), gpsPointsOnTrip: routePoints, completed: done.status === 200 ? done.body.trip.status : done.body.error.code, paid: done.body.payment?.paymentStatus ?? null })
      .toEqual({ kmFromDropoff: Math.round(kmFromDropoff), gpsPointsOnTrip: routePoints, completed: expect.not.stringMatching(/^completed$/), paid: null });
  });
});
