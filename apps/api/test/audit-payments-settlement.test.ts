/**
 * AUDIT (payments reviewer) - settlement of completed trips. Each test states the CORRECT behaviour;
 * a failing assertion is the evidence of the defect. Nothing here changes product code.
 *   S1  a capture call that throws (gateway timeout) leaves a completed trip unsettled for ever
 *   S2  hold expired + replacement charge succeeds -> rider charged, settlement transaction fails
 *   S3  "Pay now" while the capture is only pending charges the rider again; the retry then captures the hold too
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';
import { paymentJobs } from '../src/modules/payments/holds.js';
import { MockGateway } from '../src/providers/payments.js';
import { splitFare } from '../src/lib/money.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const gw = () => t.ctx.gateway as MockGateway;
const RIDERS = { r1: '+27715550801', r2: '+27715550802', r3: '+27715550803' };

async function book(who: string, extra: Record<string, unknown> = {}) {
  await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  expect(q.status).toBe(200);
  const r = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId, ...extra });
  expect(r.status).toBe(200);
  return { q: q.body, id: r.body.id as string };
}
async function acceptAndRide(tripId: string, rider: string) {
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  expect(o.body?.trip_id).toBe(tripId);
  expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo)).status).toBe(200);
  const pin = (await t.call('GET', `/v1/trips/${tripId}`, tok[rider])).body.pin;
  await t.call('POST', '/v1/driver/location', tok.thabo, place('sandton'));   // the driver is at the pickup (FUO checks this GPS fix)
  await t.call('POST', `/v1/trips/${tripId}/arrived`, tok.thabo);
  expect((await t.call('POST', `/v1/trips/${tripId}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
}
const trip = async (id: string) => (await t.db.query('SELECT * FROM trips WHERE id = $1', [id])).rows[0];
const driverOwed = () => owed(t.db, `driver_payable:${ids.thabo}`);
const journals = async (id: string) => (await t.db.query(`SELECT kind, idempotency_key FROM ledger_journals WHERE ref_id = $1 ORDER BY created_at`, [id])).rows;
const balanced = async () => (await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced;

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ ...RIDERS, thabo: '+27795550111' })) { const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  for (const k of Object.keys(RIDERS)) expect((await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2030 })).status).toBe(200);
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
}, 60000);
afterAll(async () => { await t?.close(); });

describe('AUDIT payments: settlement', () => {
  it('S1 a capture that throws (gateway timeout) must still end with the trip settled and the driver credited', async () => {
    const { id } = await book('r1');
    await acceptAndRide(id, 'r1');
    const before = await driverOwed();
    const g = gw(); const real = g.capture.bind(g);
    let n = 0;
    (g as any).capture = async (ref: string, cents: number, key: string) => { if (n++ === 0) throw new Error('fetch failed: ETIMEDOUT'); return real(ref, cents, key); };
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver is at the drop-off (FUO checks this GPS fix)
    const done = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, { waitedUntilInside: true });
    // The gateway is healthy again. A whole day passes; the background payment job runs many times.
    const saved = t.clock.t;
    let retried = 0;
    for (let i = 0; i < 6; i++) { t.clock.t += 4 * 3600_000; retried += (await paymentJobs(t.ctx)).retried; }
    t.clock.t = saved;
    (g as any).capture = real;
    const tr = await trip(id);
    const h = (await t.db.query('SELECT status, capture_attempts FROM payment_holds WHERE trip_id = $1', [id])).rows[0];
    console.log('S1', { completeHttp: done.status, tripStatus: tr.status, paymentStatus: tr.payment_status, hold: h, jobRetries: retried, driverCredited: (await driverOwed()) - before, journals: await journals(id) });
    expect(tr.status).toBe('completed');
    expect(tr.payment_status).toBe('payment_successful');
    expect((await driverOwed()) - before).toBeGreaterThan(0);
  });

  it('S2 hold expired, the same card is charged the fare instead: the trip must end paid, with the ledger and receipt written', async () => {
    const { id, q } = await book('r2');
    await acceptAndRide(id, 'r2');
    const before = await driverOwed();
    await t.db.query(`UPDATE payment_holds SET expires_at = now() - interval '1 day' WHERE trip_id = $1`, [id]);   // a long trip: the bank's hold lapsed
    const callsBefore = gw().calls.length;
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver is at the drop-off (FUO checks this GPS fix)
    const done = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, { waitedUntilInside: true });
    const charged = gw().calls.slice(callsBefore).filter((c) => c.op === 'charge');
    const tr = await trip(id);
    console.log('S2', { completeHttp: done.status, error: done.body?.error ?? null, cardCharges: charged, paymentStatus: tr.payment_status, driverCredited: (await driverOwed()) - before,
      journals: await journals(id), intents: (await t.db.query('SELECT purpose, amount_cents, status, idempotency_key FROM payment_intents WHERE trip_id = $1', [id])).rows });
    expect(charged.map((c) => c.cents)).toEqual([q.totalCents]);             // the rider's card WAS charged the fare
    expect(done.status).toBe(200);
    expect(tr.payment_status).toBe('payment_successful');
    expect((await driverOwed()) - before).toBe(splitFare(q.fareCents, 2000, q.totalCents - q.fareCents).driverTotal);
  });

  it('S3 "Pay now" while a capture is only being retried must not take the fare a second time', async () => {
    const { id, q } = await book('r3');
    await acceptAndRide(id, 'r3');
    const before = await driverOwed();
    gw().failCaptures = 1;                                                    // gateway unreachable for a moment
    const callsBefore = gw().calls.length;
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver is at the drop-off (FUO checks this GPS fix)
    const done = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, { waitedUntilInside: true });
    expect(done.body.payment.paymentStatus).toBe('capture_pending');
    const card = (await t.call('GET', '/v1/me/payment-methods', tok.r3)).body.methods[0];
    const pay = await t.call('POST', `/v1/trips/${id}/pay`, tok.r3, { paymentMethodId: card.id });   // the rider taps Pay now
    const saved = t.clock.t; t.clock.t += 2 * 60_000;
    const job = await paymentJobs(t.ctx);                                      // one minute later the retry captures the hold
    t.clock.t = saved;
    const money = gw().calls.slice(callsBefore).filter((c) => c.op === 'charge' || c.op === 'capture');
    const share = splitFare(q.fareCents, 2000, q.totalCents - q.fareCents).driverTotal;
    const tr = await trip(id);
    console.log('S3', { payHttp: pay.status, payBody: pay.body, job, gatewayCalls: money, paymentStatus: tr.payment_status, driverCredited: (await driverOwed()) - before, oneShare: share,
      journals: await journals(id), intents: (await t.db.query(`SELECT purpose, amount_cents, status, idempotency_key FROM payment_intents WHERE trip_id = $1 ORDER BY created_at`, [id])).rows });
    expect(await balanced()).toBe(true);
    expect((await driverOwed()) - before).toBe(share);                         // the driver is paid for ONE trip
    const taken = (await t.db.query(`SELECT coalesce(sum(amount_cents),0)::int AS s FROM payment_intents WHERE trip_id = $1 AND status = 'succeeded'`, [id])).rows[0].s;
    expect(taken).toBe(q.totalCents);                                          // the rider pays the fare ONCE
  });
});
