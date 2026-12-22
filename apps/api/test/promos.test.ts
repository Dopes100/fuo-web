/** Promo codes and refer-a-friend: FUO pays the discount, the driver is paid on the full fare, the referrer is paid once. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed, balance } from '../src/modules/payments/ledger.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ ref: '+27715550161', friend: '+27715550162', other: '+27715550163', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  for (const k of ['ref', 'friend', 'other']) await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
});
afterAll(async () => { await t?.close(); });

const quote = async (who: string, to = 'rosebank') => (await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place(to)] })).body;
async function ride(who: string, promoCode?: string) {
  const q = await quote(who);
  const b = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.quoteId, ...(promoCode ? { promoCode } : {}) });
  if (b.status !== 200) return { error: b.body.error, q };
  const id = b.body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  const pin = (await t.call('GET', `/v1/trips/${id}`, tok[who])).body.pin;
  expect((await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
  await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver reaches the drop-off ("complete" checks the GPS)
  const c = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
  expect(c.body.payment.status).toBe('succeeded');
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  return { id, q, booked: b.body };
}

describe('promo codes and refer-a-friend', () => {
  let code = '';
  it('every rider has one referral code to share', async () => {
    const r = (await t.call('GET', '/v1/me/referral', tok.ref)).body;
    expect(r.code).toMatch(/^FUO[A-Z0-9]{5}$/);
    expect(r).toMatchObject({ friendGetsCents: 5000, youGetCents: 5000, friendsJoined: 0 });
    expect((await t.call('GET', '/v1/me/referral', tok.ref)).body.code).toBe(r.code);
    code = r.code;
  });

  it('codes are checked before booking, with clear reasons', async () => {
    const q = await quote('friend');
    const ok = (await t.call('POST', '/v1/promos/check', tok.friend, { code: code.toLowerCase(), quoteId: q.quoteId })).body;
    expect(ok).toMatchObject({ code, centsOff: Math.min(5000, q.fareCents - 1000) });
    expect((await t.call('POST', '/v1/promos/check', tok.friend, { code: 'NOPE1234', quoteId: q.quoteId })).body.error.code).toBe('promo_invalid');
    const own = await quote('ref');
    expect((await t.call('POST', '/v1/promos/check', tok.ref, { code, quoteId: own.quoteId })).body.error.code).toBe('promo_own_code');
  });

  it('the friend pays less; FUO pays the discount; the driver still gets 80% of the full fare; the referrer gets R50', async () => {
    const d0 = await owed(t.db, `driver_payable:${ids.thabo}`), p0 = await balance(t.db, 'promotions');
    const r = await ride('friend', code);
    const fare = r.q.fareCents, off = Math.min(5000, fare - 1000);
    expect(r.booked).toMatchObject({ discountCents: off, promoCode: code });
    const pi = (await t.db.query(`SELECT amount_cents FROM payment_intents WHERE trip_id = $1 AND purpose = 'trip'`, [r.id])).rows[0];
    expect(pi.amount_cents).toBe(fare - off);                                                    // card charged the discounted price
    expect((await owed(t.db, `driver_payable:${ids.thabo}`)) - d0).toBe(Math.floor((fare * 8000 + 5000) / 10000));   // 80% of the FULL fare
    expect((await balance(t.db, 'promotions')) - p0).toBe(off + 5000);                           // discount + referral reward, both FUO's cost
    expect(await owed(t.db, `rider_wallet:${ids.ref}`)).toBe(5000);
    const rc = (await t.call('GET', `/v1/me/receipts/${r.id}`, tok.friend)).body.data;
    expect(rc).toMatchObject({ discountCents: off, promoCode: code, totalCents: fare - off });
    expect((await t.call('GET', '/v1/me/referral', tok.ref)).body).toMatchObject({ friendsJoined: 1, friendsRode: 1, earnedCents: 5000 });
  });

  it('a first-trip code cannot be used twice or after a paid trip', async () => {
    const r = await ride('friend', code);
    expect(r.error?.code).toMatch(/promo_already_used|promo_first_trip/);
    const w = await ride('friend', 'WELCOME');
    expect(w.error?.code).toBe('promo_first_trip');
  });

  it('a cancelled trip gives the code back', async () => {
    const q = await quote('other');
    const b = await t.call('POST', '/v1/trips', tok.other, { quoteId: q.quoteId, promoCode: 'welcome' });
    expect(b.body.discountCents).toBe(Math.min(4000, Math.round(q.fareCents * 0.2), q.fareCents - 1000));
    await t.call('POST', `/v1/trips/${b.body.id}/cancel`, tok.other, {});
    const q2 = await quote('other');
    expect((await t.call('POST', '/v1/promos/check', tok.other, { code: 'WELCOME', quoteId: q2.quoteId })).status).toBe(200);
  });

  it('admins create codes; limited codes run out', async () => {
    expect((await t.call('POST', '/v1/admin/promos', tok.other, { code: 'TEN', centsOff: 1000 })).status).toBe(403);
    expect((await t.call('POST', '/v1/admin/promos', tok.admin, { code: 'JOBURG10', centsOff: 1000, usesLeft: 1, description: 'R10 off' })).status).toBe(200);
    expect((await t.call('POST', '/v1/admin/promos', tok.admin, { code: 'JOBURG10', centsOff: 1000 })).body.error.code).toBe('promo_exists');
    await ride('other', 'JOBURG10');
    const q = await quote('ref');
    expect((await t.call('POST', '/v1/promos/check', tok.ref, { code: 'JOBURG10', quoteId: q.quoteId })).body.error.code).toBe('promo_used_up');
  });
});
