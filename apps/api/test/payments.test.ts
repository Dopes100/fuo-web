/**
 * Payment authorisation, capture and settlement (sandbox / mock gateway, no real money):
 *   hold before dispatch · capture scenarios A (lower), B (same), C (higher: incremental, or a separate payment)
 *   decline · 3-D Secure · retry limits · raw card numbers refused · free cancellation releases the hold
 *   capture retry · signed webhooks and duplicates · disputes · refunds with step-up · receipts · cash
 *   admin payments section (overview, search, CSV, reports, reconciliation, flags)
 */
import { looksLikeCardData } from '../src/modules/payments/methods';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';
import { paymentJobs, MSG } from '../src/modules/payments/holds.js';
import { sweep } from '../src/modules/dispatch/service.js';
import { MockGateway } from '../src/providers/payments.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const gw = () => t.ctx.gateway as MockGateway;
const setSetting = (k: string, v: unknown) => t.db.query(`INSERT INTO platform_settings (key, value, description) VALUES ($1, $2, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, JSON.stringify(v)]);

const RIDERS = { visa: '+27715550301', noinc: '+27715550302', tds: '+27715550303', bad: '+27715550304', cash: '+27715550305' };
const CARDS: Record<string, string> = { visa: 'tok_visa_4242', noinc: 'tok_noinc', tds: 'tok_3ds', bad: 'tok_fail', cash: 'tok_visa_1111' };

async function quote(who: string) {
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  expect(q.status).toBe(200);
  return q.body;
}
async function book(who: string, extra: Record<string, unknown> = {}) {
  await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
  const q = await quote(who);
  const r = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.quoteId, ...extra });
  return { q, r };
}
async function acceptAndRide(tripId: string, rider: string) {
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  expect(o.body?.trip_id).toBe(tripId);
  expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo)).status).toBe(200);
  const pin = (await t.call('GET', `/v1/trips/${tripId}`, tok[rider])).body.pin;
  await t.call('POST', `/v1/trips/${tripId}/arrived`, tok.thabo);
  expect((await t.call('POST', `/v1/trips/${tripId}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
}
const complete = async (tripId: string) => (await t.call('POST', `/v1/trips/${tripId}/complete`, tok.thabo, { waitedUntilInside: true })).body;
const hold = async (tripId: string) => (await t.db.query(`SELECT * FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL ORDER BY created_at DESC LIMIT 1`, [tripId])).rows[0];
const trip = async (tripId: string) => (await t.db.query('SELECT * FROM trips WHERE id = $1', [tripId])).rows[0];
const balanced = async () => (await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced;

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ ...RIDERS, thabo: '+27795550111' })) { const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/devices', tok.visa, { platform: 'android', pushToken: 'ExponentPushToken[rider-301]' });   // so push notices are recorded
  for (const [k, token] of Object.entries(CARDS)) {
    const r = await t.call('POST', '/v1/me/payment-methods', tok[k], { token, brand: 'Visa', last4: token === 'tok_fail' ? '0002' : '4242', expMonth: 8, expYear: 2030 });
    expect(r.status).toBe(200);
  }
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
});
afterAll(async () => { await t?.close(); });

describe('hold before dispatch', () => {
  it('confirm sheet: drivers near the pickup (counts and minutes only, no driver details)', async () => {
    await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
    const p = place('sandton');
    const r = await t.call('GET', `/v1/drivers/near?lat=${p.lat}&lng=${p.lng}&rideClass=saver`, tok.visa);
    expect(r.status).toBe(200);
    expect(r.body.count).toBeGreaterThanOrEqual(1);
    expect(r.body.nearestMin).toBeGreaterThanOrEqual(1);
    expect(Object.keys(r.body).sort()).toEqual(['count', 'nearestMin']);   // nothing that identifies or locates a driver
    const none = await t.call('GET', `/v1/drivers/near?lat=${p.lat}&lng=${p.lng}&rideClass=shuttle`, tok.visa);
    expect(none.body).toEqual({ count: 0, nearestMin: null });
  });

  it('the quote shows the hold amount and FUO’s exact hold wording', async () => {
    const q = await quote('visa');
    expect(q.holdCents).toBe(q.totalCents);
    expect(q.holdNotice).toBe(MSG.hold(q.holdCents));
    expect(q.holdNotice).toMatch(/^A temporary hold of R[\d ,.]+ will be placed on your selected payment method\. You will only be charged the applicable final fare upon completion of your trip\.$/);
  });

  it('Scenario B (final = hold): authorised before any driver sees it, captured in full, receipt issued', async () => {
    const { q, r } = await book('visa');
    expect(r.status).toBe(200);
    const h = await hold(r.body.id);
    expect([h.status, Number(h.amount_cents)]).toEqual(['authorised', q.holdCents]);
    const ev = (await t.db.query('SELECT status FROM payment_events WHERE trip_id = $1 ORDER BY id', [r.body.id])).rows.map((x) => x.status);
    expect(ev.slice(0, 2)).toEqual(['awaiting_authorisation', 'authorised']);
    expect((await t.db.query(`SELECT body FROM notifications WHERE user_id = $1 AND template = 'payment_authorised' ORDER BY id DESC LIMIT 1`, [ids.visa])).rows[0].body).toContain(MSG.authorised);
    await acceptAndRide(r.body.id, 'visa');
    const done = await complete(r.body.id);
    expect(done.payment).toMatchObject({ status: 'succeeded', paymentStatus: 'payment_successful' });
    const h2 = await hold(r.body.id);
    expect([h2.status, Number(h2.captured_cents), Number(h2.released_cents)]).toEqual(['captured', q.totalCents, 0]);
    const rc = (await t.call('GET', `/v1/trips/${r.body.id}/receipts`, tok.visa)).body;
    expect(rc).toHaveLength(1);
    expect(rc[0].number).toMatch(/^FUO-R-\d{4}-\d{6}$/);
    expect(rc[0].data).toMatchObject({ totalCents: q.totalCents, paymentStatus: expect.any(String), pickup: expect.any(String), destination: expect.any(String) });
    expect((await t.db.query(`SELECT body FROM notifications WHERE user_id = $1 AND template = 'trip_paid' ORDER BY id DESC LIMIT 1`, [ids.visa])).rows[0]?.body ?? '').toContain('Thank you for riding with FUO');
    expect(await balanced()).toBe(true);
  });

  it('Scenario A (final < hold): only the final fare is captured; the rest of the hold is released', async () => {
    await setSetting('hold_buffer_bps', 2000);   // hold 20% above the estimate
    const { q, r } = await book('visa');
    await setSetting('hold_buffer_bps', 0);
    const h = await hold(r.body.id);
    expect(Number(h.amount_cents)).toBe(q.totalCents + Math.ceil(q.totalCents * 0.2));
    await acceptAndRide(r.body.id, 'visa');
    await complete(r.body.id);
    const h2 = await hold(r.body.id);
    expect(Number(h2.captured_cents)).toBe(q.totalCents);
    expect(Number(h2.released_cents)).toBe(Number(h.amount_cents) - q.totalCents);
    expect(gw().calls.filter((c) => c.op === 'capture' && c.ref === h.gateway_ref).map((c) => c.cents)).toEqual([q.totalCents]);
  });

  it('Scenario C with incremental holds: a toll raises the hold and the full final fare is captured on it', async () => {
    const { q, r } = await book('visa');
    await acceptAndRide(r.body.id, 'visa');
    const toll = await t.call('POST', `/v1/driver/trips/${r.body.id}/tolls`, tok.thabo, { cents: 4300, plaza: 'Grasmere' });
    expect(toll.body.tollCents).toBe(4300);
    expect(toll.body.fareIncrease?.estimateCents).toBe(q.totalCents + 4300);
    expect(Number((await hold(r.body.id)).amount_cents)).toBe(q.totalCents + 4300);   // raised during the trip
    const done = await complete(r.body.id);
    expect(done.payment.paymentStatus).toBe('payment_successful');
    expect(Number((await hold(r.body.id)).captured_cents)).toBe(q.totalCents + 4300);
    const rc = (await t.call('GET', `/v1/trips/${r.body.id}/receipts`, tok.visa)).body[0].data;
    expect(rc.items.some((i: any) => i.label === 'Toll fees' && i.cents === 4300)).toBe(true);
    expect(await balanced()).toBe(true);
  });

  it('Scenario C without incremental holds: the hold is captured and the difference is a separate payment with its own receipt', async () => {
    const { q, r } = await book('noinc');
    await acceptAndRide(r.body.id, 'noinc');
    await t.call('POST', `/v1/driver/trips/${r.body.id}/tolls`, tok.thabo, { cents: 2500, plaza: 'Midrand' });
    const done = await complete(r.body.id);
    expect(done.payment.paymentStatus).toBe('payment_successful');
    expect(Number((await hold(r.body.id)).captured_cents)).toBe(q.totalCents);
    const extra = (await t.db.query(`SELECT amount_cents, status FROM payment_intents WHERE trip_id = $1 AND idempotency_key = $2`, [r.body.id, `extra:${r.body.id}`])).rows[0];
    expect([Number(extra.amount_cents), extra.status]).toEqual([2500, 'succeeded']);
    expect((await t.call('GET', `/v1/trips/${r.body.id}/receipts`, tok.noinc)).body.map((x: any) => x.kind).sort()).toEqual(['additional_payment', 'trip']);
    expect(await balanced()).toBe(true);
  });
});

describe('declines, 3-D Secure and fraud controls', () => {
  it('3-D Secure: no driver until the bank confirms; FUO asks the gateway, not the app', async () => {
    const { r } = await book('tds');
    expect(r.status).toBe(200);
    expect(r.body.paymentAction.url).toContain('3ds');
    expect((await trip(r.body.id)).payment_status).toBe('awaiting_authorisation');
    expect((await t.call('GET', '/v1/driver/offer', tok.thabo)).body?.trip_id ?? null).toBeNull();
    expect((await t.call('POST', `/v1/payments/holds/${r.body.paymentAction.holdId}/complete-action`, tok.visa)).status).toBe(404);   // not their hold
    const c = await t.call('POST', `/v1/payments/holds/${r.body.paymentAction.holdId}/complete-action`, tok.tds);
    expect(c.body.state).toBe('authorised');
    await sweep(t.ctx);
    expect((await t.call('GET', '/v1/driver/offer', tok.thabo)).body?.trip_id).toBe(r.body.id);
    await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.tds, { reason: 'test' });
  });

  it('three declines in 15 minutes stop further attempts; the same card is never retried for a trip', async () => {
    for (let i = 0; i < 3; i++) expect((await book('bad')).r.body.error.code).toBe('payment_not_authorised');
    const fourth = await book('bad');
    expect(fourth.r.status).toBe(429);
    expect((await t.db.query(`SELECT count(*)::int n FROM trips WHERE rider_id = $1 AND status NOT IN ('cancelled')`, [ids.bad])).rows[0].n).toBe(0);   // nothing left waiting
    const perTrip = (await t.db.query(`SELECT count(*)::int n FROM payment_holds WHERE user_id = $1 GROUP BY trip_id`, [ids.bad])).rows.map((x) => x.n);
    expect(perTrip).toEqual([1, 1, 1]);   // one authorisation per trip: the declined card is never retried for the same trip
  });

  it('raw card numbers are refused and never stored; a card with a payment in progress cannot be removed', async () => {
    const r = await t.call('POST', '/v1/me/payment-methods', tok.visa, { token: '4111 1111 1111 1111', brand: 'Visa', last4: '1111', expMonth: 8, expYear: 2030 });
    expect(r.body.error.code).toBe('raw_card_refused');
    expect((await t.db.query(`SELECT count(*)::int n FROM payment_methods WHERE token LIKE '4111%'`)).rows[0].n).toBe(0);
    expect(looksLikeCardData('tok_5555555555554444')).toBe(true);     // a card number tucked inside a "token"
    expect(looksLikeCardData('4111-1111-1111-1111')).toBe(true);
    expect(looksLikeCardData('tok_test_1797378000123')).toBe(false);  // a timestamp in a token is not a card number
    expect(looksLikeCardData('tok_test_lq3x9a')).toBe(false);
    const { r: b } = await book('visa');
    const pm = (await hold(b.body.id)).payment_method_id;
    expect((await t.call('DELETE', `/v1/me/payment-methods/${pm}`, tok.visa)).body.error.code).toBe('method_in_use');
    await t.call('POST', `/v1/trips/${b.body.id}/cancel`, tok.visa, { reason: 'test' });
  });

  it('a free cancellation releases the whole hold', async () => {
    const { r } = await book('visa');
    const h = await hold(r.body.id);
    expect((await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.visa, { reason: 'changed plans' })).status).toBe(200);
    const h2 = await hold(r.body.id);
    expect([h2.status, Number(h2.released_cents)]).toEqual(['authorisation_released', Number(h.amount_cents)]);
    expect((await trip(r.body.id)).payment_status).toBe('authorisation_released');
    expect(gw().calls.some((c) => c.op === 'release' && c.ref === h.gateway_ref)).toBe(true);
  });
});

describe('capture retries, webhooks, disputes and refunds', () => {
  let tripId = '', intentId = '', gatewayRef = '';
  it('a capture that fails on the network is retried by the job with the same key, never charged twice', async () => {
    const { r } = await book('visa');
    tripId = r.body.id;
    await acceptAndRide(tripId, 'visa');
    gw().failCaptures = 1;
    const done = await complete(tripId);
    expect(done.payment).toMatchObject({ status: 'pending', paymentStatus: 'capture_pending' });
    expect((await t.call('GET', `/v1/trips/${tripId}/payment`, tok.visa)).body.status).toBe('capture_pending');
    await t.db.query(`UPDATE payment_holds SET next_attempt_at = '2000-01-01' WHERE trip_id = $1`, [tripId]);
    expect((await paymentJobs(t.ctx)).retried).toBe(1);
    expect((await trip(tripId)).payment_status).toBe('payment_successful');
    const pi = (await t.db.query(`SELECT id, gateway_ref FROM payment_intents WHERE trip_id = $1 AND purpose = 'trip'`, [tripId])).rows;
    expect(pi).toHaveLength(1);
    intentId = pi[0].id; gatewayRef = pi[0].gateway_ref;
    expect(await balanced()).toBe(true);
  });

  it('webhooks: a bad signature is rejected; a good one is applied once; a resend is a duplicate', async () => {
    const body = JSON.stringify({ id: 'evt_dispute_1', kind: 'dispute', gatewayRef, cents: 1500 });
    const bad = await t.app.inject({ method: 'POST', url: '/v1/payments/webhooks/mock', headers: { 'content-type': 'application/json', 'x-fuo-mock-signature': 'nope' }, payload: body });
    expect(bad.statusCode).toBe(401);
    const send = () => t.app.inject({ method: 'POST', url: '/v1/payments/webhooks/mock', headers: { 'content-type': 'application/json', 'x-fuo-mock-signature': gw().sign(body) }, payload: body });
    const ok = await send();
    expect([ok.statusCode, JSON.parse(ok.body).results[0].result]).toEqual([200, 'dispute']);
    expect(JSON.parse((await send()).body).results[0].result).toBe('duplicate');
    expect((await trip(tripId)).payment_status).toBe('disputed');
    expect((await t.call('GET', '/v1/admin/payments/disputes?status=open', tok.admin)).body.map((d: any) => d.trip_id)).toContain(tripId);
    expect((await t.call('GET', '/v1/admin/payments/flags', tok.admin)).body.some((f: any) => f.kind === 'dispute' && f.trip_id === tripId)).toBe(true);
  });

  it('closing a dispute needs a step-up code; won puts the payment back to successful', async () => {
    const d = (await t.call('GET', '/v1/admin/payments/disputes?status=open', tok.admin)).body.find((x: any) => x.trip_id === tripId);
    expect((await t.call('POST', `/v1/admin/payments/disputes/${d.id}`, tok.admin, { outcome: 'won', note: 'Evidence accepted' })).body.error.code).toBe('step_up_required');
    const r = await t.call('POST', `/v1/admin/payments/disputes/${d.id}`, tok.admin, { outcome: 'won', note: 'Evidence accepted' }, await t.stepUp(tok.admin, 'dispute'));
    expect(r.body.status).toBe('won');
    expect((await trip(tripId)).payment_status).toBe('payment_successful');
    expect(await balanced()).toBe(true);
  });

  it('refunds: partial then full; large refunds need step-up; refund receipt and bank-times notice', async () => {
    const amt = Number((await t.db.query('SELECT amount_cents FROM payment_intents WHERE id = $1', [intentId])).rows[0].amount_cents);
    const p = await t.call('POST', `/v1/admin/payments/${intentId}/refund`, tok.admin, { cents: 500, reason: 'Longer route' });
    expect(p.body.status).toBe('succeeded');
    expect((await trip(tripId)).payment_status).toBe('partially_refunded');
    await setSetting('refund_step_up_cents', 1000);
    const big = await t.call('POST', `/v1/admin/payments/${intentId}/refund`, tok.admin, { cents: amt - 500, reason: 'Trip complaint upheld' });
    expect(big.body.error.code).toBe('step_up_required');
    const f = await t.call('POST', `/v1/admin/payments/${intentId}/refund`, tok.admin, { cents: amt - 500, reason: 'Trip complaint upheld' }, await t.stepUp(tok.admin, 'refund'));
    expect(f.body.status).toBe('succeeded');
    await setSetting('refund_step_up_cents', 100000);
    expect((await trip(tripId)).payment_status).toBe('fully_refunded');
    expect((await t.call('POST', `/v1/admin/payments/${intentId}/refund`, tok.admin, { cents: 1, reason: 'too much' })).body.error.code).toBe('not_refundable');
    const kinds = (await t.call('GET', `/v1/trips/${tripId}/receipts`, tok.visa)).body.map((x: any) => x.kind);
    expect(kinds.filter((k: string) => k === 'refund')).toHaveLength(2);
    const note = (await t.db.query(`SELECT body FROM notifications WHERE user_id = $1 AND template = 'payment.refunded' ORDER BY id DESC LIMIT 1`, [ids.visa])).rows[0].body;
    expect(note).toContain(MSG.bankTimes);
    expect(await balanced()).toBe(true);
  });
});

describe('receipts', () => {
  it('view, download as PDF and email (to the profile address only); nobody else can open them', async () => {
    const { r } = await book('visa');
    await acceptAndRide(r.body.id, 'visa');
    await complete(r.body.id);
    const number = (await t.call('GET', `/v1/trips/${r.body.id}/receipts`, tok.visa)).body[0].number;
    const one = (await t.call('GET', `/v1/receipts/${number}`, tok.visa)).body;
    for (const k of ['number', 'tripRef', 'customer', 'driver', 'vehicle', 'pickup', 'destination', 'tripDate', 'items', 'taxes', 'totalCents', 'paymentMethod', 'paymentReference', 'paymentStatus', 'support', 'company'])
      expect(one).toHaveProperty(k);
    const pdf = await t.app.inject({ method: 'GET', url: `/v1/receipts/${number}/pdf`, headers: { authorization: `Bearer ${tok.visa}` } });
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    const link = (await t.call('POST', `/v1/receipts/${number}/link`, tok.visa)).body.url as string;
    const viaLink = await t.app.inject({ method: 'GET', url: link.replace(/^https?:\/\/[^/]+/, '') });
    expect(viaLink.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    expect((await t.app.inject({ method: 'GET', url: link.replace(/^https?:\/\/[^/]+/, '').replace(/sig=[0-9a-f]+/, 'sig=' + 'ab'.repeat(32)) })).statusCode).toBe(403);
    expect((await t.call('POST', `/v1/receipts/${number}/email`, tok.visa)).body.error.code).toBe('no_email');
    await t.db.query(`UPDATE users SET email = 'rider301@example.test' WHERE id = $1`, [ids.visa]);
    expect((await t.call('POST', `/v1/receipts/${number}/email`, tok.visa)).body).toMatchObject({ queued: true, to: 'r•••@example.test' });
    expect((await t.call('GET', `/v1/receipts/${number}`, tok.noinc)).status).toBe(404);
  });
});

describe('cash (only when an admin enables it)', () => {
  it('is refused while off; when on, no hold is placed and FUO’s commission is taken from the driver’s earnings', async () => {
    expect((await book('cash', { payCash: true })).r.body.error.code).toBe('cash_off');
    await setSetting('cash_enabled', true);
    const before = await owed(t.db, `driver_payable:${ids.thabo}`);
    const { q, r } = await book('cash', { payCash: true });
    expect(r.status).toBe(200);
    expect(await hold(r.body.id)).toBeUndefined();
    await acceptAndRide(r.body.id, 'cash');
    const done = await complete(r.body.id);
    expect(done.payment.paymentStatus ?? done.payment.status).toMatch(/payment_successful|succeeded/);
    const commission = Math.round((q.fareCents * 2000) / 10000);
    expect(await owed(t.db, `driver_payable:${ids.thabo}`)).toBe(before - commission);
    await setSetting('cash_enabled', false);
    expect(await balanced()).toBe(true);
  });
});

describe('admin payments section', () => {
  it('overview, search, CSV export, reports and reconciliation', async () => {
    const o = (await t.call('GET', '/v1/admin/payments/overview', tok.admin)).body;
    expect(o.collectedCents).toBeGreaterThan(0);
    expect(o.commissionCents).toBeGreaterThan(0);
    expect(o.mode).toBe('sandbox');
    expect((await t.call('GET', '/v1/admin/payments/overview', tok.visa)).status).toBe(403);
    const all = (await t.call('GET', '/v1/admin/payments/transactions?limit=100', tok.admin)).body;
    expect(all.length).toBeGreaterThan(3);
    const ref = all.find((x: any) => x.trip_ref).trip_ref;
    expect((await t.call('GET', `/v1/admin/payments/transactions?q=${ref}`, tok.admin)).body.every((x: any) => x.trip_ref === ref)).toBe(true);
    expect((await t.call('GET', '/v1/admin/payments/transactions?status=failed', tok.admin)).body.every((x: any) => x.status === 'failed')).toBe(true);
    const csv = await t.app.inject({ method: 'GET', url: '/v1/admin/payments/transactions.csv', headers: { authorization: `Bearer ${tok.admin}` } });
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.split('\n')[0]).toBe('date,transaction_id,trip_ref,purpose,gateway,gateway_reference,amount_rand,refunded_rand,gateway_fee_rand,status,trip_payment_status,customer,card');
    const rep = (await t.call('GET', '/v1/admin/payments/reports?period=month', tok.admin)).body;
    expect(rep.rows[0].collectedCents).toBeGreaterThan(0);
    // Reconciliation: the statement has every card payment, one with a different amount, plus one FUO never saw.
    const cards = all.filter((x: any) => x.gateway === 'mock' && x.gateway_ref && x.status !== 'failed');
    const lines = ['Reference,Amount,Status', ...cards.map((x: any, i: number) => `${x.gateway_ref},${((x.amount_cents + (i === 0 ? 100 : 0)) / 100).toFixed(2)},settled`), 'unknown_ref_1,10.00,settled'];
    const rec = (await t.call('POST', '/v1/admin/payments/reconciliation', tok.admin, { csv: lines.join('\n'), from: '2000-01-01', to: '2999-01-01' })).body;
    expect(rec.summary).toMatchObject({ mismatched: 1, missingInFuo: 1, missingInStatement: 0 });
    expect(rec.balanced).toBe(false);
  });

  it('suspicious activity: many new cards are flagged; an admin can block and unblock', async () => {
    for (const n of ['5100', '5101', '5102']) await t.call('POST', '/v1/me/payment-methods', tok.cash, { token: `tok_mc_${n}`, brand: 'Mastercard', last4: n, expMonth: 1, expYear: 2031 });
    const f = (await t.call('GET', '/v1/admin/payments/flags', tok.admin)).body.find((x: any) => x.kind === 'many_new_cards' && x.user_id === ids.cash);
    expect(f).toBeTruthy();
    expect((await t.call('POST', `/v1/admin/payments/flags/${f.id}`, tok.admin, { action: 'block', note: 'Card testing pattern' })).body.status).toBe('blocked');
    expect((await book('cash')).r.status).toBe(403);
    expect((await t.call('POST', `/v1/admin/payments/users/${ids.cash}/unblock`, tok.admin, { note: 'Customer verified by phone' })).body.cleared).toBe(1);
    const again = await book('cash');
    expect(again.r.status).toBe(200);
    await t.call('POST', `/v1/trips/${again.r.body.id}/cancel`, tok.cash, { reason: 'test over' });
  });
});
