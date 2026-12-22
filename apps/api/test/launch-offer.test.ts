/** Launch offer for new drivers: FUO takes 10% (the driver keeps 90%) on each driver's first 20 rides, then the standard 20%. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup({ launchOffer: true });
  for (const [k, phone] of Object.entries({ rider: '+27715550171', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
});
afterAll(async () => { await t?.close(); });

async function book() {
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] })).body;
  const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId });
  expect(b.status).toBe(200);
  return { id: b.body.id as string, q };
}
async function acceptAndComplete(id: string) {
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  const pin = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.pin;
  await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin });
  await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver reaches the drop-off ("complete" checks the GPS)
  const c = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
  expect(c.body.payment.status).toBe('succeeded');
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  return o.body;
}

describe('launch offer: keep 90% on your first 20 rides', () => {
  it('a new driver sees the offer and 20 rides left', async () => {
    const me = (await t.call('GET', '/v1/driver/me', tok.thabo)).body;
    expect(me.launchOffer).toMatchObject({ active: true, feeBps: 1000, driverPercent: 90, rides: 20, used: 0, left: 20 });
  });

  it('the offer shows the 10% rate before accepting, and the trip is paid 90% / 10%', async () => {
    const { id, q } = await book();
    const o = (await t.call('GET', '/v1/driver/offer', tok.thabo)).body;
    expect(o.platform_fee_bps).toBe(1000);
    expect(o.launchOffer).toMatchObject({ feeBps: 1000, rideNumber: 1, rides: 20 });
    const d0 = await owed(t.db, `driver_payable:${ids.thabo}`);
    await acceptAndComplete(id);
    const tr = (await t.db.query('SELECT platform_fee_bps, launch_offer, standard_fee_bps, fare_cents, waiting_fee_cents, tip_cents FROM trips WHERE id = $1', [id])).rows[0];
    expect(tr).toMatchObject({ platform_fee_bps: 1000, launch_offer: true, standard_fee_bps: 2000 });
    const fare = Number(tr.fare_cents);
    expect(fare).toBe(q.fareCents);
    const gained = (await owed(t.db, `driver_payable:${ids.thabo}`)) - d0;
    expect(gained).toBe(fare - Math.round(fare * 0.1) + Number(tr.waiting_fee_cents) + Number(tr.tip_cents));
    const rc = (await t.call('GET', `/v1/trips/${id}/receipt`, tok.rider));
    if (rc.status === 200) expect(JSON.stringify(rc.body)).not.toMatch(/"platformFeeBps":2000/);
    expect((await t.call('GET', '/v1/driver/me', tok.thabo)).body.launchOffer).toMatchObject({ used: 1, completed: 1, left: 19 });
  });

  it('a ride cancelled by the rider does not use up a launch ride', async () => {
    const { id } = await book();
    const o = (await t.call('GET', '/v1/driver/offer', tok.thabo)).body;
    await t.call('POST', `/v1/offers/${o.id}/accept`, tok.thabo);
    expect((await t.call('GET', '/v1/driver/me', tok.thabo)).body.launchOffer.used).toBe(2);
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reason: 'changed_plans' });
    expect((await t.db.query('SELECT status FROM trips WHERE id = $1', [id])).rows[0].status).toBe('cancelled');
    expect((await t.call('GET', '/v1/driver/me', tok.thabo)).body.launchOffer).toMatchObject({ used: 1, left: 19 });
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  });

  it('after the 20th launch ride the driver pays the standard 20%', async () => {
    // Same rule at a smaller size: an admin sets the offer to 2 rides; the driver has used 1, so 1 is left.
    await t.call('PUT', '/v1/admin/settings/launch-offer', tok.admin, { active: true, feeBps: 1000, rides: 2, reason: 'Test the ride limit' }, await t.stepUp(tok.admin, 'commission'));
    expect((await t.call('GET', '/v1/driver/me', tok.thabo)).body.launchOffer).toMatchObject({ used: 1, left: 1, active: true });
    const a = await book(); const oa = await acceptAndComplete(a.id);
    expect(oa.platform_fee_bps).toBe(1000);
    const me = (await t.call('GET', '/v1/driver/me', tok.thabo)).body.launchOffer;
    expect(me).toMatchObject({ used: 2, left: 0, active: false });
    const b = await book(); const ob = await acceptAndComplete(b.id);
    expect(ob.platform_fee_bps).toBe(2000);
    expect(ob.launchOffer).toBeNull();
    expect((await t.db.query('SELECT platform_fee_bps, launch_offer FROM trips WHERE id = $1', [b.id])).rows[0]).toMatchObject({ platform_fee_bps: 2000, launch_offer: false });
  });

  it('admins can see and stop the offer (verified with a code, audited); only admins', async () => {
    await t.call('PUT', '/v1/admin/settings/launch-offer', tok.admin, { active: true, feeBps: 1000, rides: 20, reason: 'Back to 20 rides' }, await t.stepUp(tok.admin, 'commission'));
    expect((await t.call('GET', '/v1/admin/settings/launch-offer', tok.admin)).body).toMatchObject({ active: true, feeBps: 1000, rides: 20 });
    const noCode = await t.call('PUT', '/v1/admin/settings/launch-offer', tok.admin, { active: false, feeBps: 1000, rides: 20, reason: 'Launch period over' });
    expect(noCode.status).toBeGreaterThanOrEqual(400);
    const r = await t.call('PUT', '/v1/admin/settings/launch-offer', tok.admin, { active: false, feeBps: 1000, rides: 20, reason: 'Launch period over' }, await t.stepUp(tok.admin, 'commission'));
    expect(r.body).toMatchObject({ active: false, previous: { active: true } });
    expect((await t.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'settings.launch_offer_changed'`)).rows[0].n).toBe(3);
    expect((await t.call('GET', '/v1/driver/me', tok.thabo)).body.launchOffer.active).toBe(false);
    expect((await t.call('GET', '/v1/admin/settings/launch-offer', tok.rider)).status).toBe(403);
  });
});
