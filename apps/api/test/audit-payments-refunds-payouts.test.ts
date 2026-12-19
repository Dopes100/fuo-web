/**
 * AUDIT (payments reviewer) - refunds, payouts and staff controls. Each test states the CORRECT behaviour;
 * a failing assertion is the evidence of the defect.
 *   R1  refunding a wallet top-up gives the card its money back AND leaves the money in the wallet
 *   R2  two refunds of the same payment at the same moment refund more than was paid
 *   R3  a trip paid later with "Pay now" (balance) and then refunded: FUO pays the whole refund, the driver keeps 80%
 *   R4  a trip with an extra payment, fully refunded: FUO's commission is taken back twice
 *   R5  the refund step-up limit is per request, so a large refund can be split into small ones without a code
 *   R6  driver adjustments: same, and each is paid again if the request is sent twice
 *   R7  two payout runs at the same moment pay a driver twice
 *   R8  (sound) earnings inside the 48-hour clearing period are not paid out
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed, balance } from '../src/modules/payments/ledger.js';
import { MockGateway } from '../src/providers/payments.js';
import { splitFare } from '../src/lib/money.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const gw = () => t.ctx.gateway as MockGateway;
const RIDERS = { r1: '+27715550831', r2: '+27715550832', r3: '+27715550833', r4: '+27715550834', r5: '+27715550835' };
const CARDS: Record<string, string> = { r1: 'tok_visa_4242', r2: 'tok_visa_4242', r3: 'tok_visa_4242', r4: 'tok_noinc', r5: 'tok_visa_4242' };
const setSetting = (k: string, v: unknown) => t.db.query(`INSERT INTO platform_settings (key, value, description) VALUES ($1, $2, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, JSON.stringify(v)]);
const warm = () => Promise.all(Array.from({ length: 8 }, () => t.db.query('SELECT pg_sleep(0.05)')));

async function ride(who: string, extra: Record<string, unknown> = {}, during?: (id: string) => Promise<void>) {
  await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  const r = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId, ...extra });
  if (r.status !== 200) console.log('booking refused', r.status, r.body);
  expect(r.status).toBe(200);
  const id = r.body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  expect(o.body?.trip_id).toBe(id);
  expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo)).status).toBe(200);
  const pin = (await t.call('GET', `/v1/trips/${id}`, tok[who])).body.pin;
  await t.call('POST', '/v1/driver/location', tok.thabo, place('sandton'));   // the driver is at the pickup (FUO checks this GPS fix)
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  expect((await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
  if (during) await during(id);
  await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver is at the drop-off (FUO checks this GPS fix)
  const done = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, { waitedUntilInside: false });
  expect(done.status).toBe(200);
  return { id, q: q.body, done: done.body };
}
const driverOwed = () => owed(t.db, `driver_payable:${ids.thabo}`);
const revenue = async () => -(await balance(t.db, 'platform_revenue'));
const intents = async (tripId: string) => (await t.db.query(`SELECT id, purpose, amount_cents, status, idempotency_key FROM payment_intents WHERE trip_id = $1 AND status = 'succeeded' ORDER BY created_at`, [tripId])).rows;
const refund = (intentId: string, cents: number, hdr: Record<string, string> = {}) => t.call('POST', `/v1/admin/payments/${intentId}/refund`, tok.admin, { cents, reason: 'Audit refund' }, hdr);
const balanced = async () => (await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced;

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ ...RIDERS, thabo: '+27795550111' })) { const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  for (const k of Object.keys(RIDERS)) expect((await t.call('POST', '/v1/me/payment-methods', tok[k], { token: CARDS[k], brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2030 })).status).toBe(200);
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
}, 60000);
afterAll(async () => { await t?.close(); });

describe('AUDIT payments: refunds', () => {
  it('R1 refunding a wallet top-up takes the money back out of the wallet', async () => {
    expect((await t.call('POST', '/v1/me/wallet/top-up', tok.r1, { cents: 50000, idempotencyKey: 'audit-topup-r1' })).body.status).toBe('succeeded');
    const pi = (await t.db.query(`SELECT id FROM payment_intents WHERE user_id = $1 AND purpose = 'wallet_topup'`, [ids.r1])).rows[0];
    const rev0 = await revenue();
    const r = await refund(pi.id, 50000);
    const wallet = await owed(t.db, `rider_wallet:${ids.r1}`);
    console.log('R1', { refundHttp: r.status, refund: r.body, cardRefunds: gw().calls.filter((c) => c.op === 'refund').map((c) => c.cents), walletAfterCents: wallet, fuoRevenueChange: (await revenue()) - rev0, ledgerBalanced: await balanced() });
    expect(wallet).toBe(0);
  });

  it('R2 two refunds of one payment at the same moment never return more than was paid', async () => {
    expect((await t.call('POST', '/v1/me/wallet/top-up', tok.r2, { cents: 20000, idempotencyKey: 'audit-topup-r2' })).body.status).toBe('succeeded');
    const { id, q } = await ride('r2', { useWallet: true });
    const [pi] = await intents(id);
    const w0 = await owed(t.db, `rider_wallet:${ids.r2}`);
    await warm();
    const res = await Promise.all([1, 2].map(() => refund(pi.id, q.totalCents)));
    const refunded = Number((await t.db.query(`SELECT coalesce(sum(amount_cents),0) AS s FROM refunds WHERE payment_intent_id = $1 AND status = 'succeeded'`, [pi.id])).rows[0].s);
    console.log('R2', { paidCents: Number(pi.amount_cents), http: res.map((r) => [r.status, r.body?.status ?? r.body?.error?.code]), refundedCents: refunded, walletGained: (await owed(t.db, `rider_wallet:${ids.r2}`)) - w0, ledgerBalanced: await balanced() });
    expect(refunded).toBeLessThanOrEqual(Number(pi.amount_cents));
  });

  it('R3 a trip paid afterwards with "Pay now" and then refunded in full is shared 20/80 like any other refund', async () => {
    const card = (await t.call('GET', '/v1/me/payment-methods', tok.r3)).body.methods[0];
    const rev0 = await revenue(), drv0 = await driverOwed();
    const { id, q } = await ride('r3', {}, async (tripId) => {
      await t.db.query(`UPDATE payment_holds SET expires_at = now() - interval '1 day' WHERE trip_id = $1`, [tripId]);
      await t.db.query(`UPDATE payment_methods SET token = 'tok_fail' WHERE id = $1`, [card.id]);
    });
    await t.db.query(`UPDATE payment_methods SET token = 'tok_visa_4242' WHERE id = $1`, [card.id]);
    expect((await t.call('POST', `/v1/trips/${id}/pay-balance`, tok.r3, { paymentMethodId: card.id })).body.status).toBe('payment_successful');
    const earned = { fuo: (await revenue()) - rev0, driver: (await driverOwed()) - drv0 };
    const [pi] = await intents(id);
    const r = await refund(pi.id, Number(pi.amount_cents));
    const after = { fuo: (await revenue()) - rev0, driver: (await driverOwed()) - drv0 };
    console.log('R3', { fareCents: q.fareCents, intent: [pi.purpose, Number(pi.amount_cents)], earnedBeforeRefund: earned, refund: r.body, afterFullRefund: after });
    expect(after).toEqual({ fuo: 0, driver: 0 });
  });

  it('R4 a trip with an extra payment, refunded in full, leaves nobody better or worse off', async () => {
    const rev0 = await revenue(), drv0 = await driverOwed();
    const { id, q } = await ride('r4', {}, async (tripId) => {
      expect((await t.call('POST', `/v1/driver/trips/${tripId}/tolls`, tok.thabo, { cents: 4300, plaza: 'Grasmere' })).status).toBe(200);
    });
    const earned = { fuo: (await revenue()) - rev0, driver: (await driverOwed()) - drv0 };
    const pis = await intents(id);
    const out = [];
    for (const pi of pis) out.push((await refund(pi.id, Number(pi.amount_cents))).body);
    const after = { fuo: (await revenue()) - rev0, driver: (await driverOwed()) - drv0 };
    console.log('R4', { fareCents: q.fareCents, tollCents: 4300, intents: pis.map((p: any) => [p.idempotency_key.split(':')[0], Number(p.amount_cents)]), earnedBeforeRefund: earned,
      refunds: out.map((o: any) => ({ platformPartCents: o.platformPartCents, driverPartCents: o.driverPartCents })), afterFullRefund: after });
    expect(after).toEqual({ fuo: 0, driver: 0 });
  });

  it('R5 refunds that add up to more than the step-up limit need the verification code', async () => {
    await setSetting('refund_step_up_cents', 2000);                              // R20 limit for this test (default R1,000)
    const { id } = await ride('r5');
    const [pi] = await intents(id);
    const res = [];
    for (let i = 0; i < 3; i++) res.push(await refund(pi.id, 2000));            // 3 x R20 = R60, no x-fuo-step-up header
    const total = Number((await t.db.query(`SELECT coalesce(sum(amount_cents),0) AS s FROM refunds WHERE payment_intent_id = $1 AND status = 'succeeded'`, [pi.id])).rows[0].s);
    console.log('R5', { limitCents: 2000, http: res.map((r) => [r.status, r.body?.status ?? r.body?.error?.code]), refundedWithoutCodeCents: total });
    await setSetting('refund_step_up_cents', 100000);
    expect(total).toBeLessThanOrEqual(2000);
  });

  it('R6 driver bonuses that add up to more than the step-up limit need the verification code', async () => {
    const drv0 = await driverOwed();
    const res = [];
    for (let i = 0; i < 3; i++) res.push(await t.call('POST', `/v1/admin/drivers/${ids.thabo}/adjustments`, tok.admin, { cents: 500000, reason: 'Audit bonus test' }));
    console.log('R6', { limitCents: 500000, http: res.map((r) => [r.status, r.body?.error?.code ?? 'ok']), creditedWithoutCodeCents: (await driverOwed()) - drv0 });
    for (const r of res) if (r.status === 200) await t.call('POST', `/v1/admin/drivers/${ids.thabo}/adjustments`, tok.admin, { cents: -500000, reason: 'Audit bonus test undo' });
    expect(res.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
  });
});

describe('AUDIT payments: payouts', () => {
  it('R8 (sound) earnings inside the clearing period are not paid out', async () => {
    await t.call('PUT', '/v1/driver/bank-account', tok.thabo, { accountHolder: 'T Mokoena', bankName: 'Capitec', branchCode: '470010', accountType: 'savings', accountNumber: '1234567890' });
    await t.call('POST', `/v1/admin/drivers/${ids.thabo}/bank-account/verify`, tok.admin, { verifyRef: 'AVS-OK-1' }, await t.stepUp(tok.admin, 'bank_account'));
    await ride('r5');                                                            // earned a minute ago: still inside the 48 hours
    expect(await driverOwed()).toBeGreaterThan(4000);
    const run = await t.call('POST', '/v1/admin/payouts/batches', tok.admin, { minCents: 100 });
    expect(run.status).toBe(200);
    expect((await t.db.query(`SELECT count(*)::int AS n FROM payouts WHERE driver_id = $1`, [ids.thabo])).rows[0].n).toBe(0);
  });

  it('R7 two payout runs started at the same moment pay each driver once', async () => {
    await setSetting('earnings_clear_hours', 0);
    const owedNow = await driverOwed();
    await warm();
    const runs = await Promise.all([1, 2].map(() => t.call('POST', '/v1/admin/payouts/batches', tok.admin, { minCents: 100 })));
    const rows = (await t.db.query(`SELECT amount_cents, status, batch_ref FROM payouts WHERE driver_id = $1 ORDER BY created_at`, [ids.thabo])).rows;
    for (const r of runs) if (r.status === 200) await t.call('POST', `/v1/admin/payouts/batches/${r.body.batch}/paid`, tok.admin, { bankRef: 'BANK-OK' });
    const after = await driverOwed();
    console.log('R7', { owedToDriverCents: owedNow, http: runs.map((r) => r.status), payouts: rows.map((p: any) => [Number(p.amount_cents), p.status, p.batch_ref]), owedAfterBothBatchesPaid: after, ledgerBalanced: await balanced() });
    expect(rows.reduce((s: number, p: any) => s + Number(p.amount_cents), 0)).toBeLessThanOrEqual(owedNow);
  });
});
