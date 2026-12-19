/**
 * AUDIT (payments reviewer) - fares, cancellation fees, company trips. Each test states the CORRECT behaviour;
 * a failing assertion is the evidence of the defect.
 *   F1  the rider changes the destination to a point next to the pickup when the car is already at the airport: the fare drops to the minimum
 *   F2  a cancellation fee is taken from the booker: the friend's split hold is never released
 *   F3  the cancellation-fee capture fails once: the hold is left "capture_pending" for ever (never released, never retried)
 *   F4  company-account trip: the toll the driver paid is neither billed to the company nor paid to the driver
 *   F5  company credit limit is not enforced
 *   F6  the R2,000 toll cap can be passed with parallel requests
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed, balance } from '../src/modules/payments/ledger.js';
import { paymentJobs } from '../src/modules/payments/holds.js';
import { MockGateway } from '../src/providers/payments.js';
import { splitFare } from '../src/lib/money.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const gw = () => t.ctx.gateway as MockGateway;
const RIDERS = { r1: '+27715550821', r2: '+27715550822', friend: '+27715550823', r3: '+27715550824', emp: '+27715550825', r6: '+27715550826' };

async function book(who: string, stops: any[], extra: Record<string, unknown> = {}) {
  await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops });
  expect(q.status).toBe(200);
  const r = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId, ...extra });
  if (r.status !== 200) console.log('booking refused', r.status, r.body);
  expect(r.status).toBe(200);
  return { q: q.body, id: r.body.id as string };
}
async function accept(tripId: string) {
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  expect(o.body?.trip_id).toBe(tripId);
  expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo)).status).toBe(200);
}
async function start(tripId: string, rider: string) {
  const pin = (await t.call('GET', `/v1/trips/${tripId}`, tok[rider])).body.pin;
  await t.call('POST', '/v1/driver/location', tok.thabo, place('sandton'));   // the driver is at the pickup (FUO checks this GPS fix)
  await t.call('POST', `/v1/trips/${tripId}/arrived`, tok.thabo);
  expect((await t.call('POST', `/v1/trips/${tripId}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
}
const trip = async (id: string) => (await t.db.query('SELECT * FROM trips WHERE id = $1', [id])).rows[0];
const driverOwed = () => owed(t.db, `driver_payable:${ids.thabo}`);
const SHORT = [place('sandton'), place('rosebank')];

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ ...RIDERS, thabo: '+27795550111' })) { const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  for (const k of Object.keys(RIDERS)) expect((await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2030 })).status).toBe(200);
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
}, 60000);
afterAll(async () => { await t?.close(); });

describe('AUDIT payments: fares and fees', () => {
  it('F1 a new destination chosen at the end of the ride cannot wipe out the fare for the road already driven', async () => {
    const { id, q } = await book('r1', [place('sandton'), place('airport')]);
    await accept(id); await start(id, 'r1');
    const before = await driverOwed();
    await t.call('POST', '/v1/driver/location', tok.thabo, { lat: place('airport').lat, lng: place('airport').lng });   // the car has reached the airport
    const ch = await t.call('POST', `/v1/trips/${id}/destination`, tok.r1, { lat: place('sandton').lat + 0.001, lng: place('sandton').lng + 0.001, address: '100 m from the pickup' });
    await t.call('POST', '/v1/driver/location', tok.thabo, { lat: place('sandton').lat + 0.001, lng: place('sandton').lng + 0.001 });   // the driver takes the rider to the new drop-off
    const done = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, { waitedUntilInside: false });
    const tr = await trip(id);
    console.log('F1', { quotedCents: q.totalCents, quotedKm: +(q.distanceM / 1000).toFixed(1), changeHttp: ch.status, newFareCents: ch.body?.fareCents, finalCents: Number(tr.final_cents),
      paid: done.body?.payment?.paidCents, driverCredited: (await driverOwed()) - before, driverShouldGet: splitFare(q.fareCents, 2000, 0).driverTotal });
    expect(Number(tr.final_cents)).toBeGreaterThanOrEqual(q.fareCents);
  });

  it('F2 when the booker pays a cancellation fee, the hold on the friend who agreed to split is released', async () => {
    const { id } = await book('r2', SHORT, { splitWith: [RIDERS.friend] });
    const sid = (await t.call('GET', '/v1/me/splits', tok.friend)).body.requests.find((r: any) => r.status === 'pending').id;
    expect((await t.call('POST', `/v1/splits/${sid}/accept`, tok.friend, {})).body.status).toBe('accepted');
    await accept(id);
    t.clock.t += 3 * 60_000;                                                     // past the free 2 minutes
    const c = await t.call('POST', `/v1/trips/${id}/cancel`, tok.r2, { reasonCode: 'plans_changed' });
    t.clock.t -= 3 * 60_000;
    expect(c.body.cancellationFee).toMatchObject({ status: 'succeeded' });
    const fh = (await t.db.query(`SELECT status, amount_cents, gateway_ref FROM payment_holds WHERE split_id = $1`, [sid])).rows[0];
    const released = gw().calls.filter((x) => x.op === 'release' && x.ref === fh.gateway_ref).length;
    const card = (await t.call('GET', '/v1/me/payment-methods', tok.friend)).body.methods[0];
    const del = await t.call('DELETE', `/v1/me/payment-methods/${card.id}`, tok.friend);
    console.log('F2', { tripStatus: (await trip(id)).status, fee: c.body.cancellationFee, friendHold: { status: fh.status, cents: Number(fh.amount_cents) }, gatewayReleaseCalls: released, removeCardHttp: del.status, removeCardError: del.body?.error?.code ?? null });
    expect(fh.status).toBe('authorisation_released');
  });

  it('F3 a cancellation-fee capture that fails once does not leave the hold frozen', async () => {
    const { id } = await book('r3', SHORT);
    await accept(id);
    const before = await driverOwed();
    t.clock.t += 3 * 60_000;
    gw().failCaptures = 1;                                                       // the gateway is unreachable for one call
    const c = await t.call('POST', `/v1/trips/${id}/cancel`, tok.r3, { reasonCode: 'plans_changed' });
    let retried = 0;
    for (let i = 0; i < 6; i++) { t.clock.t += 4 * 3600_000; retried += (await paymentJobs(t.ctx)).retried; }
    t.clock.t -= 3 * 60_000 + 24 * 3600_000;
    const h = (await t.db.query(`SELECT status, amount_cents, gateway_ref, capture_attempts FROM payment_holds WHERE trip_id = $1`, [id])).rows[0];
    const released = gw().calls.filter((x) => x.op === 'release' && x.ref === h.gateway_ref).length;
    console.log('F3', { fee: c.body.cancellationFee, tripStatus: (await trip(id)).status, paymentStatus: (await trip(id)).payment_status, hold: { status: h.status, cents: Number(h.amount_cents), attempts: h.capture_attempts },
      gatewayReleaseCalls: released, jobRetriesIn24h: retried, driverCredited: (await driverOwed()) - before });
    expect(['authorisation_released', 'captured']).toContain(h.status);
  });

  it('F4 a toll on a company-account trip is billed to the company and paid to the driver', async () => {
    const org = (await t.call('POST', '/v1/corporate/orgs', tok.admin, { name: 'Audit Co', billingEmail: 'billing@audit.example.com', creditLimitCents: 20000 })).body;
    expect((await t.call('POST', `/v1/corporate/orgs/${org.id}/members`, tok.admin, { phone: RIDERS.emp })).body).toEqual({ ok: true });
    ids.org = org.id;
    expect((await t.call('PUT', `/v1/corporate/orgs/${org.id}/policy`, tok.admin, { allowedClasses: ['saver'], maxFareCents: null, earliestHour: null, latestHour: null })).status).toBe(200);
    const { id, q } = await book('emp', SHORT, { orgId: org.id });
    await accept(id); await start(id, 'emp');
    const before = await driverOwed();
    expect((await t.call('POST', `/v1/driver/trips/${id}/tolls`, tok.thabo, { cents: 4300, plaza: 'Grasmere' })).status).toBe(200);
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver is at the drop-off (FUO checks this GPS fix)
    const done = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, { waitedUntilInside: false });
    const credited = (await driverOwed()) - before, fareShare = splitFare(q.fareCents, 2000, 0).driverTotal;
    console.log('F4', { completeHttp: done.status, payment: done.body?.payment, fareCents: q.fareCents, tollCents: 4300, driverCredited: credited, driverShouldGet: fareShare + 4300,
      companyOwes: await balance(t.db, `corporate_receivable:${org.id}`) });
    expect(credited).toBe(fareShare + 4300);
  });

  it('F5 a company account cannot ride past its credit limit', async () => {
    // Audit Co has a R200 credit limit and already owes one trip (fare and toll from F4): one more trip fits, a third does not.
    const owes = await balance(t.db, `corporate_receivable:${ids.org}`);
    const a = await book('emp', SHORT, { orgId: ids.org });
    await accept(a.id); await start(a.id, 'emp');
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver is at the drop-off (FUO checks this GPS fix)
    await t.call('POST', `/v1/trips/${a.id}/complete`, tok.thabo, { waitedUntilInside: false });
    await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
    const q = await t.call('POST', '/v1/quotes', tok.emp, { rideClass: 'saver', stops: SHORT });
    const third = await t.call('POST', '/v1/trips', tok.emp, { quoteId: q.body.quoteId, orgId: ids.org });
    const now = await balance(t.db, `corporate_receivable:${ids.org}`);
    console.log('F5', { creditLimitCents: 20000, owedBefore: owes, owedNow: now, thirdBookingHttp: third.status, thirdBookingError: third.body?.error?.code ?? null });
    if (third.status === 200) await t.call('POST', `/v1/trips/${third.body.id}/cancel`, tok.emp, { reasonCode: 'mistake' });
    expect(third.status).not.toBe(200);
  });

  it('F6 tolls on one trip stay within the R2,000 cap', async () => {
    const { id } = await book('r6', SHORT);
    await accept(id); await start(id, 'r6');
    await Promise.all(Array.from({ length: 8 }, () => t.db.query('SELECT pg_sleep(0.05)')));
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => t.call('POST', `/v1/driver/trips/${id}/tolls`, tok.thabo, { cents: 50000, plaza: `Plaza ${i}` })));
    const tr = await trip(id);
    console.log('F6', { http: res.map((r) => r.status), tollCents: Number(tr.toll_cents), capCents: 200000 });
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver is at the drop-off (FUO checks this GPS fix)
    await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, { waitedUntilInside: false });
    expect(Number(tr.toll_cents)).toBeLessThanOrEqual(200000);
  });
});
