/**
 * The rider's PIN can start a trip straight from "accepted", for a driver whose "arrived" was refused because their GPS
 * was far from the pickup pin. Wrong PINs on that path are counted too: locked after 5, the right PIN is refused
 * afterwards, and the rider is told. (Before this, only guesses after "arrived" were counted.)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {};
beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550381', thabo: '+27795550111' })) tok[k] = (await t.otpLogin(phone)).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

describe('trip PIN typed before "arrived"', () => {
  it('counts wrong PINs and locks after 5, like after "arrived"', async () => {
    t.clock.t = Date.now();
    const d1 = driverSeed('d1');
    await t.call('POST', '/v1/driver/online', tok.thabo, { lat: d1.lat, lng: d1.lng });
    const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] })).body;
    const id = (await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId })).body.id as string;
    const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
    await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
    const pin = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.pin as string;
    const far = await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);   // about 1.2 km from the pickup: refused
    expect(far.body.error?.code).toBe('not_at_pickup');

    const rev = [...pin].reverse().join('');
    const guesses: string[] = [];
    for (let g = 1000; guesses.length < 7; g++) { const s = String(g); if (s !== pin && s !== rev) guesses.push(s); }
    const codes: string[] = [];
    for (const g of guesses) codes.push((await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin: g })).body.error?.code ?? 'started');
    expect(codes).toEqual(['pin_wrong', 'pin_wrong', 'pin_wrong', 'pin_wrong', 'pin_wrong', 'pin_locked', 'pin_locked']);
    expect((await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin })).body.error?.code).toBe('pin_locked');
    expect((await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.status).toBe('accepted');
    const ev = await t.db.query(`SELECT 1 FROM trip_events WHERE trip_id = $1 AND type = 'pin_locked'`, [id]);
    expect(ev.rowCount).toBe(1);
  });
});
