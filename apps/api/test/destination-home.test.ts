/** Change destination during a trip, and the driver's "heading home" filter. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550171', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
});
afterAll(async () => { await t?.close(); });

async function book(to: string) {
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place(to)] })).body;
  const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId });
  return { id: b.body.id as string, q };
}

describe('change destination', () => {
  it('re-prices the trip, tells the driver, and the driver is paid 80% of the new fare', async () => {
    const { id, q } = await book('rosebank');
    expect((await t.call('POST', `/v1/trips/${id}/destination`, tok.rider, place('braam'))).body.error.code).toBe('destination_not_now');
    const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
    await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
    const far = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place('braam')] })).body;
    t.events.length = 0;
    const r = await t.call('POST', `/v1/trips/${id}/destination`, tok.rider, place('braam'));
    expect(r.body).toMatchObject({ oldFareCents: q.fareCents, fareCents: far.fareCents, dropoff: place('braam').address });
    expect(far.fareCents).toBeGreaterThan(q.fareCents);
    const ev = t.events.find((e) => e.channel === `user:${ids.thabo}` && e.event.type === 'destination_changed');
    expect(ev?.event).toMatchObject({ tripId: id, fareCents: far.fareCents });
    expect(ev?.event.address).toBeUndefined();                       // area only until the PIN, as with every booking
    await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
    const pin = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.pin;
    await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin });
    expect((await t.call('GET', `/v1/trips/${id}`, tok.thabo)).body.dropoff.address).toBe(place('braam').address);
    const d0 = await owed(t.db, `driver_payable:${ids.thabo}`);
    await t.call('POST', '/v1/driver/location', tok.thabo, place('braam'));   // the driver reaches the new drop-off ("complete" checks the GPS)
    const c = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
    expect(c.body.payment.status).toBe('succeeded');
    expect((await owed(t.db, `driver_payable:${ids.thabo}`)) - d0).toBe(Math.floor((far.fareCents * 8000 + 5000) / 10000));
    expect((await t.db.query(`SELECT amount_cents FROM payment_intents WHERE trip_id = $1`, [id])).rows[0].amount_cents).toBe(far.fareCents);
  });

  it('only the rider can change it', async () => {
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    const { id } = await book('rosebank');
    const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
    await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
    expect((await t.call('POST', `/v1/trips/${id}/destination`, tok.thabo, place('braam'))).status).toBe(403);
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, {});
  });
});

describe('heading home', () => {
  it('only offers trips that end closer to home', async () => {
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    expect((await t.call('PUT', '/v1/driver/heading-home', tok.thabo, place('midrand'))).body).toMatchObject({ on: true, usesLeftToday: 1 });
    const away = await book('braam');                                // Sandton -> Braamfontein: away from Midrand
    expect((await t.call('GET', '/v1/driver/offer', tok.thabo)).body?.trip_id).not.toBe(away.id);
    await t.call('POST', `/v1/trips/${away.id}/cancel`, tok.rider, {});
    const towards = await book('moa');                               // Sandton -> Mall of Africa: towards Midrand
    expect((await t.call('GET', '/v1/driver/offer', tok.thabo)).body.trip_id).toBe(towards.id);
    await t.call('POST', `/v1/trips/${towards.id}/cancel`, tok.rider, {});
  });

  it('twice a day, then it is refused; turning it off offers every trip again', async () => {
    expect((await t.call('PUT', '/v1/driver/heading-home', tok.thabo, place('midrand'))).body.usesLeftToday).toBe(0);
    expect((await t.call('PUT', '/v1/driver/heading-home', tok.thabo, place('midrand'))).body.error.code).toBe('heading_home_limit');
    expect((await t.call('DELETE', '/v1/driver/heading-home', tok.thabo)).body).toEqual({ on: false });
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    const away = await book('braam');
    expect((await t.call('GET', '/v1/driver/offer', tok.thabo)).body.trip_id).toBe(away.id);
  });
});
