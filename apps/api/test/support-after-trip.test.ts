/** Cancel reasons (fee waived for "driver asked me to cancel" and safety, with a help desk ticket) and talking to the driver after the trip. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550181', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

async function accepted() {
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] })).body;
  const id = (await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId })).body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  return id;
}

describe('cancel reasons', () => {
  it('"Requested by mistake" inside 2 minutes: free, reason saved', async () => {
    const id = await accepted();
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'mistake' });
    expect(r.body).toMatchObject({ status: 'cancelled', cancellationFee: null, cancelReason: 'Requested by mistake' });
  });
  it('late "My plans changed" pays the fee', async () => {
    const id = await accepted();
    t.clock.t += 3 * 60_000;
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'plans_changed' });
    t.clock.t -= 3 * 60_000;
    expect(r.body.cancellationFee).toMatchObject({ cents: 3000 });
  });
  it('"Driver asked me to cancel": no fee, and the help desk gets a ticket about the driver', async () => {
    const id = await accepted();
    t.clock.t += 3 * 60_000;
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'driver_asked' });
    t.clock.t -= 3 * 60_000;
    expect(r.body.cancellationFee).toBeNull();
    expect(r.body.feeNote).toMatch(/must not ask riders to cancel/);
    const q = (await t.call('GET', '/v1/support/queue', tok.admin)).body;
    expect(JSON.stringify(q)).toContain(r.body.ref);
  });
  it('"I felt unsafe": no fee, safety ticket', async () => {
    const id = await accepted();
    await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'safety' });
    expect(r.body.cancellationFee).toBeNull();
    const mine = (await t.call('GET', '/v1/support/tickets', tok.rider)).body;
    expect(mine.some((x: any) => x.category === 'safety')).toBe(true);
  });
  it('"Driver asked me" a third time in 30 days: the normal fee applies', async () => {
    const a = await accepted(); await t.call('POST', `/v1/trips/${a}/cancel`, tok.rider, { reasonCode: 'driver_asked' });
    const id = await accepted();
    t.clock.t += 3 * 60_000;
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'driver_asked' });
    t.clock.t -= 3 * 60_000;
    expect(r.body.cancellationFee).toMatchObject({ cents: 3000 });
  });
  it('an unknown reason is refused', async () => {
    const id = await accepted();
    expect((await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'bored' })).status).toBe(400);
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'mistake' });
  });
});

describe('after the trip', () => {
  it('rider and driver can message for 24 hours after the trip, then Help takes over', async () => {
    const id = await accepted();
    await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
    const pin = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.pin;
    await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin });
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver reaches the drop-off ("complete" checks the GPS)
    await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
    const trip = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body;
    expect(trip.chatOpen).toBe(true);
    const m = await t.call('POST', `/v1/trips/${id}/messages`, tok.rider, { body: 'Hi, I think I left my sunglasses on the back seat' });
    expect(m.status).toBe(200);
    expect((await t.call('POST', `/v1/trips/${id}/messages`, tok.thabo, { body: 'Yes, I have them' })).status).toBe(200);
    t.clock.t += 25 * 3600_000;
    expect((await t.call('POST', `/v1/trips/${id}/messages`, tok.rider, { body: 'Still there?' })).body.error.code).toBe('chat_closed');
    // a lost-item case opens the chat again until the item is back
    const lost = await t.call('POST', '/v1/support/tickets', tok.rider, { asRole: 'rider', category: 'lost', tripId: id, message: 'Back seat', item: 'Black sunglasses' });
    expect(lost.status).toBe(200);
    expect((await t.call('POST', `/v1/trips/${id}/messages`, tok.rider, { body: 'Can I collect them today?' })).status).toBe(200);
    expect((await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.chatOpen).toBe(true);
    t.clock.t -= 25 * 3600_000;
  });
});
