/**
 * AUDIT (payments reviewer) - duplicate requests and wallet races. Each test states the CORRECT behaviour;
 * a failing assertion is the evidence of the defect. The mock gateway is given 40 ms of latency (a real gateway takes 0.5-3 s).
 *   D1  two identical tip requests -> the card is charged twice, the driver is credited once
 *   D2  two identical pay-balance requests -> the card is charged twice for one balance
 *   D3  two identical wallet top-ups (same idempotency key) -> the card is charged twice, the wallet credited once
 *   D4  wallet tips on two trips at the same moment -> the wallet goes negative (money created)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';
import { MockGateway } from '../src/providers/payments.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const gw = () => t.ctx.gateway as MockGateway;
const RIDERS = { r1: '+27715550811', r2: '+27715550812', r3: '+27715550813', r4: '+27715550814' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function book(who: string, extra: Record<string, unknown> = {}) {
  await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  expect(q.status).toBe(200);
  const r = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId, ...extra });
  expect(r.status).toBe(200);
  return { q: q.body, id: r.body.id as string };
}
async function ride(who: string, extra: Record<string, unknown> = {}, beforeComplete?: (id: string) => Promise<void>) {
  const b = await book(who, extra);
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  expect(o.body?.trip_id).toBe(b.id);
  expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo)).status).toBe(200);
  const pin = (await t.call('GET', `/v1/trips/${b.id}`, tok[who])).body.pin;
  await t.call('POST', '/v1/driver/location', tok.thabo, place('sandton'));   // the driver is at the pickup (FUO checks this GPS fix)
  await t.call('POST', `/v1/trips/${b.id}/arrived`, tok.thabo);
  expect((await t.call('POST', `/v1/trips/${b.id}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
  if (beforeComplete) await beforeComplete(b.id);
  await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver is at the drop-off (FUO checks this GPS fix)
  const done = await t.call('POST', `/v1/trips/${b.id}/complete`, tok.thabo, { waitedUntilInside: true });
  expect(done.status).toBe(200);
  return { ...b, done: done.body };
}
const driverOwed = () => owed(t.db, `driver_payable:${ids.thabo}`);
const charges = (from: number, prefix: string) => gw().calls.slice(from).filter((c) => c.op === 'charge' && c.ref.startsWith(prefix));
const balanced = async () => (await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced;

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ ...RIDERS, thabo: '+27795550111' })) { const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  for (const k of Object.keys(RIDERS)) expect((await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2030 })).status).toBe(200);
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  // Real gateways answer in 0.5-3 s; give the mock 40 ms so two taps overlap the way they do in production.
  const g = gw(); const real = g.charge.bind(g);
  (g as any).charge = async (r: any) => { const out = await real(r); await sleep(40); return out; };
}, 60000);
afterAll(async () => { await t?.close(); });

describe('AUDIT payments: duplicate requests', () => {
  it('D1 a double tap on "Tip R20" charges the card once', async () => {
    const { id } = await ride('r1');
    const before = await driverOwed(), from = gw().calls.length;
    const res = await Promise.all([1, 2].map(() => t.call('POST', `/v1/trips/${id}/tip`, tok.r1, { cents: 2000 })));
    const c = charges(from, `tip:${id}`);
    const tips = (await t.db.query('SELECT count(*)::int AS n FROM tips WHERE trip_id = $1', [id])).rows[0].n;
    console.log('D1', { http: res.map((r) => r.status), cardCharges: c, driverCredited: (await driverOwed()) - before, tipsRows: tips, ledgerBalanced: await balanced() });
    expect((await driverOwed()) - before).toBe(2000);
    expect(c.length).toBe(1);
  });

  it('D2 a double tap on "Pay now" for an owed balance charges the card once', async () => {
    // The hold lapsed and the card was declined at the end of the trip: the whole fare is owed.
    const card = (await t.call('GET', '/v1/me/payment-methods', tok.r2)).body.methods[0];
    const { id, q } = await ride('r2', {}, async (tripId) => {
      await t.db.query(`UPDATE payment_holds SET expires_at = now() - interval '1 day' WHERE trip_id = $1`, [tripId]);
      await t.db.query(`UPDATE payment_methods SET token = 'tok_fail' WHERE id = $1`, [card.id]);
    });
    await t.db.query(`UPDATE payment_methods SET token = 'tok_visa_4242' WHERE id = $1`, [card.id]);   // the bank unblocks the card
    const bal = (await t.db.query(`SELECT cents, status FROM payment_balances WHERE trip_id = $1`, [id])).rows[0];
    expect([Number(bal.cents), bal.status]).toEqual([q.totalCents, 'open']);
    const from = gw().calls.length;
    const res = await Promise.all([1, 2].map(() => t.call('POST', `/v1/trips/${id}/pay-balance`, tok.r2, { paymentMethodId: card.id })));
    const c = charges(from, `balance:${id}`);
    const j = (await t.db.query(`SELECT count(*)::int AS n FROM ledger_journals WHERE kind = 'balance_payment' AND ref_id = $1`, [id])).rows[0].n;
    console.log('D2', { http: res.map((r) => [r.status, r.body?.error?.code ?? r.body?.status, r.body?.alreadyPaid ?? null]), cardCharges: c, balanceJournals: j, owedCents: q.totalCents, ledgerBalanced: await balanced() });
    expect(j).toBe(1);
    expect(c.reduce((s, x) => s + (x.cents ?? 0), 0)).toBe(q.totalCents);
  });

  it('D3 a retried wallet top-up with the same idempotency key charges the card once', async () => {
    const from = gw().calls.length;
    const res = await Promise.all([1, 2].map(() => t.call('POST', '/v1/me/wallet/top-up', tok.r3, { cents: 50000, idempotencyKey: 'audit-topup-0001' })));
    const c = charges(from, `topup:${ids.r3}`);
    const wallet = await owed(t.db, `rider_wallet:${ids.r3}`);
    console.log('D3', { http: res.map((r) => [r.status, r.body?.error?.code ?? r.body?.status]), cardCharges: c, walletCents: wallet, ledgerBalanced: await balanced() });
    expect(wallet).toBe(50000);
    expect(c.length).toBe(1);
  });

  it('D4 the FUO Wallet can never go below zero', async () => {
    // R300 in the wallet, then the card is removed: every payment below comes from the wallet.
    expect((await t.call('POST', '/v1/me/wallet/top-up', tok.r4, { cents: 30000, idempotencyKey: 'audit-topup-0004' })).body.status).toBe('succeeded');
    const card = (await t.call('GET', '/v1/me/payment-methods', tok.r4)).body.methods[0];
    expect((await t.call('DELETE', `/v1/me/payment-methods/${card.id}`, tok.r4)).status).toBeLessThan(300);
    const a = await ride('r4', { useWallet: true });
    const b = await ride('r4', { useWallet: true });
    const wallet0 = await owed(t.db, `rider_wallet:${ids.r4}`);
    const before = await driverOwed();
    const tip = Math.floor(wallet0 / 100) * 100 - 1000;                     // one tip fits, two do not
    // A busy server has many open database connections; open a few so the two requests really run side by side.
    await Promise.all(Array.from({ length: 8 }, () => t.db.query('SELECT pg_sleep(0.05)')));
    const res = await Promise.all([a.id, b.id].map((id) => t.call('POST', `/v1/trips/${id}/tip`, tok.r4, { cents: tip })));
    const wallet = await owed(t.db, `rider_wallet:${ids.r4}`);
    console.log('D4', { walletBefore: wallet0, tipEach: tip, http: res.map((r) => [r.status, r.body?.error?.code ?? null]), walletAfter: wallet, driverCredited: (await driverOwed()) - before, ledgerBalanced: await balanced() });
    expect(wallet).toBeGreaterThanOrEqual(0);
  });
});
