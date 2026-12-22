/**
 * Cancelling like riders know it from other apps: free at first, a R30 fee once the driver has been on the way
 * for 2 minutes or is waiting at pickup, a no-show fee after 5 minutes of waiting, and a dropped trip is re-matched.
 * The driver gets the fee less FUO's 20%.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550141', thabo: '+27795550111', sipho: '+27615550133' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  await t.call('POST', '/v1/driver/online', tok.sipho, at('d3'));
});
afterAll(async () => { await t?.close(); });

async function book() {
  const q = await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  const r = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.body.quoteId });
  expect(r.status).toBe(200);
  return r.body.id as string;
}
async function acceptBy() {
  for (const k of ['thabo', 'sipho']) {
    const o = await t.call('GET', '/v1/driver/offer', tok[k]);
    if (o.body?.id) { expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok[k])).status).toBe(200); return k; }
  }
  throw new Error('no offer');
}

describe('cancellation and no-show fees', () => {
  it('rider cancels within 2 minutes of the driver accepting: free', async () => {
    const id = await book(); await acceptBy();
    const trip = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body;
    expect(trip.cancelPolicy).toMatchObject({ feeCents: 3000 });
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reason: 'changed plans' });
    expect(r.body.status).toBe('cancelled');
    expect(r.body.cancellationFee).toBeNull();
  });

  it('rider cancels after 2 minutes: R30, the driver gets R24 (80%), FUO R6', async () => {
    const id = await book(); const k = await acceptBy();
    const before = await owed(t.db, `driver_payable:${ids[k]}`);
    t.clock.t += 3 * 60_000;
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reason: 'too slow' });
    t.clock.t -= 3 * 60_000;
    expect(r.body.status).toBe('cancelled');
    expect(r.body.cancellationFee).toMatchObject({ cents: 3000, kind: 'late_cancellation_fee', status: 'succeeded' });
    expect(r.body.cancelFeeCents).toBe(3000);
    expect((await owed(t.db, `driver_payable:${ids[k]}`)) - before).toBe(2400);
  });

  it('no-show: the driver must wait 5 minutes at pickup, then the rider pays the fee', async () => {
    const id = await book(); const k = await acceptBy();
    await t.call('POST', '/v1/driver/location', tok[k], place('sandton'));   // the driver drives to the pickup ("arrived" checks the GPS)
    expect((await t.call('POST', `/v1/trips/${id}/arrived`, tok[k])).status).toBe(200);
    expect((await t.call('POST', `/v1/trips/${id}/cancel`, tok[k], { reason: 'no_show' })).body.error.code).toBe('no_show_too_early');
    const before = await owed(t.db, `driver_payable:${ids[k]}`);
    t.clock.t += 6 * 60_000;
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok[k], { reason: 'no_show' });
    t.clock.t -= 6 * 60_000;
    expect(r.body.status).toBe('cancelled');
    expect(r.body.cancellationFee).toMatchObject({ cents: 3000, kind: 'no_show_fee' });
    expect((await owed(t.db, `driver_payable:${ids[k]}`)) - before).toBe(2400);
  });

  it('a driver who drops the trip does not cancel it: the rider gets another driver and pays nothing', async () => {
    const id = await book(); const k = await acceptBy();
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok[k], { reason: 'flat tyre' });
    expect(r.body).toMatchObject({ status: 'requested', refound: true });
    const trip = (await t.db.query('SELECT status, driver_id, cancel_fee_cents FROM trips WHERE id = $1', [id])).rows[0];
    expect(['offered', 'requested']).toContain(trip.status);
    expect(trip.cancel_fee_cents).toBe(0);
    const other = k === 'thabo' ? 'sipho' : 'thabo';
    const offer = await t.call('GET', '/v1/driver/offer', tok[other]);
    expect(offer.body.trip_id).toBe(id);                                     // the other driver is asked
    expect((await t.call('GET', '/v1/driver/offer', tok[k])).body?.trip_id).not.toBe(id);   // not the one who dropped it
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, {});
  });
});
