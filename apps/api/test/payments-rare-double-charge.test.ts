/**
 * The four rarer payments: delivering a lost item, a cancellation fee on a trip without a card hold, holiday (Getaway)
 * shares and split fares. A double tap, a retry, or two payers at the same moment take the money once, and every payment
 * is written down before the bank is called. The mock gateway is given 40 ms of latency so two taps overlap the way they
 * do in production (a real gateway takes 0.5-3 s).
 *   R1  double tap on "Deliver it to me" -> one R40 charge, the driver credited once and told once
 *   R2  the same cancellation fee sent twice at once -> one charge, recorded as a payment of the trip; after a decline the
 *       next attempt gets its own key, so the bank never answers it with the decline
 *   R3  late cancellation of a trip without a card hold, end to end
 *   G1  double tap on the holiday payment link -> one charge
 *   G2  double tap on "Pay my share" (signed in) -> one charge
 *   G3  a person pays by link while the organiser covers the balance -> that share is taken once, everything recorded
 *   G4  the driver double-taps Accept on a priced change -> one expense, the organiser charged once
 *   S1  double tap on "Pay" for a split-fare share -> one charge
 *   S2  the friend pays while the job charges the booker -> the share is taken once
 *   S3  the friend declines while their payment is with the bank -> the share is still taken once
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';
import { MockGateway } from '../src/providers/payments.js';
import { chargeRiderForDriver } from '../src/modules/payments/service.js';
import { expireSplits } from '../src/modules/payments/splits.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const DAY = 86400000;
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const gw = () => t.ctx.gateway as MockGateway;
const RIDERS = { r1: '+27715550831', r2: '+27715550832', r3: '+27715550833', r4: '+27715550834' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const charges = (from: number, prefix: string) => gw().calls.slice(from).filter((c) => c.op === 'charge' && c.ref.startsWith(prefix));
const balanced = async () => (await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced;
const intents = async (prefix: string) => (await t.db.query(`SELECT * FROM payment_intents WHERE idempotency_key LIKE $1 || '%' ORDER BY created_at`, [prefix])).rows;
/** Notices sent to a person (by SMS here: the test users have no phone signed in for push). */
const told = async (userId: string, template: string) =>
  (await t.db.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND template = $2`, [userId, template])).rows[0].n;

async function book(who: string) {
  await t.call('POST', '/v1/driver/location', tok.thabo, at('d1'));
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  expect(q.status).toBe(200);
  const r = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId });
  expect(r.status).toBe(200);
  return r.body.id as string;
}
async function accept(id: string) {
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  expect(o.body?.trip_id).toBe(id);
  expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo)).status).toBe(200);
}
async function ride(who: string) {
  const id = await book(who);
  await accept(id);
  const pin = (await t.call('GET', `/v1/trips/${id}`, tok[who])).body.pin;
  await t.call('POST', '/v1/driver/location', tok.thabo, place('sandton'));
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  expect((await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
  await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));
  expect((await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, { waitedUntilInside: true })).status).toBe(200);
  return id;
}

beforeAll(async () => {
  t = await setup();
  const people = { ...RIDERS, thabo: '+27795550111', amahle: '+27825550101', priya: '+27835550177', bongani: '+27725550213' };
  for (const [k, phone] of Object.entries(people)) { const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  for (const k of [...Object.keys(RIDERS), 'amahle', 'priya'])
    expect((await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2030 })).status).toBe(200);
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const g = gw(); const real = g.charge.bind(g);
  (g as any).charge = async (r: any) => { const out = await real(r); await sleep(40); return out; };
}, 60000);
afterAll(async () => { await t?.close(); });

describe('lost items and cancellation fees', () => {
  it('R1 a double tap on "Deliver it to me" charges R40 once; the driver is credited and told once', async () => {
    ids.trip1 = await ride('r1');
    const lost = await t.call('POST', '/v1/support/tickets', tok.r1, { category: 'lost', tripId: ids.trip1, item: 'Black wallet', message: 'On the back seat' });
    const lostId = lost.body.lostItemId;
    expect((await t.call('POST', `/v1/lost-items/${lostId}/answer`, tok.thabo, { found: true })).status).toBe(200);
    const owedBefore = await owed(t.db, `driver_payable:${ids.thabo}`), toldBefore = await told(ids.thabo, 'lost_return'), from = gw().calls.length;
    const res = await Promise.all([1, 2].map(() => t.call('POST', `/v1/lost-items/${lostId}/return`, tok.r1, { method: 'delivery' })));
    expect(res.some((r) => r.status === 200)).toBe(true);
    expect(charges(from, `lost:${lostId}`)).toHaveLength(1);
    expect((await owed(t.db, `driver_payable:${ids.thabo}`)) - owedBefore).toBe(4000);
    expect((await told(ids.thabo, 'lost_return')) - toldBefore).toBe(1);
    const pi = await intents(`lost:${lostId}`);
    expect(pi.map((p) => [p.purpose, p.status, Number(p.amount_cents)])).toEqual([['lost_item', 'succeeded', 4000]]);
    expect((await t.call('GET', `/v1/lost-items/${lostId}`, tok.r1)).body.status).toBe('return_arranged');
    // Tapping again later is refused and charges nothing.
    expect((await t.call('POST', `/v1/lost-items/${lostId}/return`, tok.r1, { method: 'delivery' })).status).toBe(400);
    expect(charges(from, `lost:${lostId}`)).toHaveLength(1);
    expect(await balanced()).toBe(true);
  });

  it('R2 the same cancellation fee sent twice at once charges once; a new attempt after a decline gets its own key', async () => {
    const trip = ids.trip1, key = `late_cancellation_fee:${trip}`;
    const owedBefore = await owed(t.db, `driver_payable:${ids.thabo}`), from = gw().calls.length;
    const send = () => chargeRiderForDriver(t.ctx, ids.r1, ids.thabo, 3000, key, 'T-cancel', 'late_cancellation_fee', 2000, trip);
    const res = await Promise.allSettled([send(), send()]);
    expect(res.filter((r) => r.status === 'fulfilled')).not.toHaveLength(0);
    for (const r of res) if (r.status === 'rejected') expect((r.reason as any).code).toBe('payment_in_progress');
    expect(charges(from, key)).toHaveLength(1);
    expect((await owed(t.db, `driver_payable:${ids.thabo}`)) - owedBefore).toBe(2400);   // 80% of R30
    expect((await intents(key)).map((p) => [p.purpose, p.status, p.trip_id])).toEqual([['cancellation_fee', 'succeeded', trip]]);
    expect(await send()).toMatchObject({ status: 'succeeded', duplicate: true });          // sent again later: nothing more taken
    expect(charges(from, key)).toHaveLength(1);

    // The card is declined; the rider fixes it; the next attempt is sent under a new key.
    const card = (await t.call('GET', '/v1/me/payment-methods', tok.r1)).body.methods[0];
    await t.db.query(`UPDATE payment_methods SET token = 'tok_fail' WHERE id = $1`, [card.id]);
    const k2 = `no_show_fee:${trip}`;
    const fee2 = () => chargeRiderForDriver(t.ctx, ids.r1, ids.thabo, 3000, k2, 'T-noshow', 'no_show_fee', 2000, trip);
    await expect(fee2()).rejects.toMatchObject({ code: 'payment_failed' });
    await t.db.query(`UPDATE payment_methods SET token = 'tok_visa_4242' WHERE id = $1`, [card.id]);
    expect(await fee2()).toMatchObject({ status: 'succeeded', source: 'card' });
    expect(charges(from, k2).map((c) => c.ref)).toEqual([k2, `${k2}:2`]);
    expect((await intents(k2)).map((p) => p.status)).toEqual(['failed', 'succeeded']);
    expect(await balanced()).toBe(true);
  });

  it('R3 a late cancellation of a trip without a card hold charges the fee once and records it', async () => {
    const id = await book('r3');
    await accept(id);
    await t.db.query(`UPDATE payment_holds SET status = 'authorisation_released' WHERE trip_id = $1`, [id]);   // as for a trip booked before holds
    const owedBefore = await owed(t.db, `driver_payable:${ids.thabo}`), from = gw().calls.length;
    t.clock.t += 3 * 60_000;
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok.r3, { reason: 'changed plans' });
    t.clock.t -= 3 * 60_000;
    expect(r.body.cancellationFee).toMatchObject({ cents: 3000, kind: 'late_cancellation_fee', status: 'succeeded' });
    expect(charges(from, `late_cancellation_fee:${id}`)).toHaveLength(1);
    expect((await intents(`late_cancellation_fee:${id}`)).map((p) => [p.purpose, p.status])).toEqual([['cancellation_fee', 'succeeded']]);
    expect((await owed(t.db, `driver_payable:${ids.thabo}`)) - owedBefore).toBe(2400);
    expect(await balanced()).toBe(true);
  });
});

describe('Getaway shares', () => {
  const JHB = { lat: -26.1076, lng: 28.0567, address: 'Sandton City, Johannesburg' };
  const DBN = { lat: -29.7232, lng: 31.0846, address: 'Umhlanga Rocks, Durban' };
  const iso = (ms: number) => new Date(ms).toISOString();
  let id = '';
  const who: Record<string, any> = {};
  const linkOf = async (cid: string) => (await t.db.query('SELECT pay_token FROM getaway_contributors WHERE id = $1', [cid])).rows[0].pay_token;
  const held = () => owed(t.db, `getaway_held:${id}`);

  it('sets up a holiday shared by four people', async () => {
    const r = await t.call('POST', '/v1/getaway/bookings', tok.amahle, { pickup: JHB, destination: DBN, stops: [], departAt: iso(t.clock.t + 10 * DAY), returnAt: iso(t.clock.t + 14 * DAY),
      adults: 6, children: 0, bags: 6, childSeats: 0, category: 'exec_shuttle', arrangement: 'stay_park' });
    expect(r.status).toBe(200);
    id = r.body.id;
    const s = await t.call('PUT', `/v1/getaway/bookings/${id}/split`, tok.amahle, { mode: 'equal', others: [
      { name: 'Priya Naidoo', phone: '+27835550177' }, { name: 'Lerato', phone: '0825559999' }, { name: 'Sizwe', phone: '0825558888' }] });
    expect(s.status).toBe(200);
    const [o, p, l, z] = s.body.people;
    Object.assign(who, { organiser: o, priya: p, lerato: l, sizwe: z });
    expect(p.name).toBe('Priya Naidoo');
  });

  it('G1 a double tap on the payment link charges the share once', async () => {
    const link = await linkOf(who.lerato.id), from = gw().calls.length;
    const res = await Promise.all([1, 2].map(() => t.call('POST', `/v1/getaway/pay/${link}`, null, { cardToken: 'tok_from_hosted_form' })));
    expect(res.some((r) => r.status === 200)).toBe(true);
    expect(res.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect(charges(from, `getaway:${who.lerato.id}`)).toHaveLength(1);
    expect(await held()).toBe(Number(who.lerato.share_cents));
    expect((await intents(`getaway:${who.lerato.id}`)).map((p) => p.status)).toEqual(['succeeded']);
  });

  it('G2 a double tap on "Pay my share" (signed in) charges once', async () => {
    const from = gw().calls.length;
    const res = await Promise.all([1, 2].map(() => t.call('POST', `/v1/getaway/bookings/${id}/pay`, tok.priya)));
    expect(res.some((r) => r.status === 200)).toBe(true);
    expect(charges(from, `getaway:${who.priya.id}`)).toHaveLength(1);
    expect(await held()).toBe(Number(who.lerato.share_cents) + Number(who.priya.share_cents));
  });

  it('G3 a person pays by link while the organiser covers the balance: each share is taken once, all recorded', async () => {
    const link = await linkOf(who.sizwe.id), from = gw().calls.length;
    const [pay, cover] = await Promise.all([
      t.call('POST', `/v1/getaway/pay/${link}`, null, { cardToken: 'tok_from_hosted_form' }),
      t.call('POST', `/v1/getaway/bookings/${id}/cover`, tok.amahle),
    ]);
    expect(cover.status).toBe(200);
    expect([200, 409]).toContain(pay.status);
    expect(charges(from, `getaway:${who.sizwe.id}`)).toHaveLength(1);
    expect(charges(from, `getaway:${who.organiser.id}`)).toHaveLength(1);
    const rows = (await t.db.query('SELECT id, status, paid_cents, share_cents FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL', [id])).rows;
    expect(rows.every((r) => ['paid', 'covered'].includes(r.status) && Number(r.paid_cents) === Number(r.share_cents))).toBe(true);
    const total = rows.reduce((s, r) => s + Number(r.share_cents), 0);
    expect(await held()).toBe(total);
    // Sizwe is told the organiser covered him only if that is what happened.
    const sizwe = rows.find((r) => r.id === who.sizwe.id);
    const sms = (await t.db.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient = '+27825558888' AND template = 'getaway_covered'`)).rows[0].n;
    expect(sms).toBe(sizwe.status === 'covered' ? 1 : 0);
    expect(await balanced()).toBe(true);
  });

  it('G4 the driver double-taps Accept on a priced change: one expense, the organiser charged once', async () => {
    expect((await t.call('POST', `/v1/driver/getaway/offers/${id}/accept`, tok.bongani)).status).toBe(200);
    const b = (await t.db.query('SELECT return_at FROM getaway_bookings WHERE id = $1', [id])).rows[0];
    const ch = await t.call('POST', `/v1/getaway/bookings/${id}/changes`, tok.amahle, { kind: 'extend', newReturnAt: iso(new Date(b.return_at).getTime() + DAY) });
    expect(ch.status).toBe(200);
    expect((await t.call('POST', `/v1/getaway/bookings/${id}/changes/${ch.body.id}/approve`, tok.amahle)).status).toBe(200);
    const toldBefore = await told(ids.amahle, 'getaway_change'), heldBefore = await held(), from = gw().calls.length;
    const res = await Promise.all([1, 2].map(() => t.call('POST', `/v1/driver/getaway/changes/${ch.body.id}/accept`, tok.bongani)));
    expect(res.some((r) => r.status === 200 && r.body.status === 'accepted')).toBe(true);
    const shares = (await t.db.query(`SELECT p.id FROM getaway_contributors p JOIN getaway_expenses e ON e.id = p.expense_id WHERE e.change_id = $1`, [ch.body.id])).rows;
    expect(shares).toHaveLength(1);
    expect(charges(from, 'getaway:').map((c) => c.cents)).toEqual([Number(ch.body.extra_cents)]);
    expect((await held()) - heldBefore).toBe(Number(ch.body.extra_cents));
    expect((await told(ids.amahle, 'getaway_change')) - toldBefore).toBe(1);
    const after = (await t.db.query('SELECT return_at FROM getaway_bookings WHERE id = $1', [id])).rows[0];
    expect(new Date(after.return_at).getTime() - new Date(b.return_at).getTime()).toBe(DAY);
    expect(await balanced()).toBe(true);
  });
});

describe('split fares', () => {
  // A share requested after the trip (trips without a card hold): r1 booked trip1, r4 owes a share.
  const share = async (requestedAt: number) => (await t.db.query(`INSERT INTO fare_splits (trip_id, payer_phone, share_cents, status, requested_at)
    VALUES ($1,$2,1500,'pending',$3) RETURNING id`, [ids.trip1, RIDERS.r4, new Date(requestedAt)])).rows[0].id as string;
  const statusOf = async (sid: string) => (await t.db.query('SELECT status FROM fare_splits WHERE id = $1', [sid])).rows[0].status;
  const paidBy = async (sid: string) => (await intents(`split:${sid}`)).filter((p) => p.status === 'succeeded').map((p) => p.user_id);

  it('S1 a double tap on "Pay" charges the share once', async () => {
    const sid = await share(t.clock.t), from = gw().calls.length;
    const res = await Promise.all([1, 2].map(() => t.call('POST', `/v1/splits/${sid}/pay`, tok.r4)));
    expect(res.some((r) => r.status === 200)).toBe(true);
    expect(charges(from, `split:${sid}`)).toHaveLength(1);
    expect(await statusOf(sid)).toBe('paid');
    expect(await paidBy(sid)).toEqual([ids.r4]);
    expect(await balanced()).toBe(true);
  });

  it('S2 the friend pays while the job charges the booker: the share is taken once', async () => {
    const sid = await share(t.clock.t - 2 * DAY), from = gw().calls.length;   // past the 24-hour window
    await Promise.all([t.call('POST', `/v1/splits/${sid}/pay`, tok.r4), expireSplits(t.ctx)]);
    expect(charges(from, `split:${sid}`)).toHaveLength(1);
    const by = await paidBy(sid);
    expect(by).toHaveLength(1);
    expect(await statusOf(sid)).toBe(by[0] === ids.r4 ? 'paid' : 'booker_charged');
    expect(await balanced()).toBe(true);
  });

  it('S3 the friend declines while their payment is with the bank: the share is still taken once', async () => {
    const sid = await share(t.clock.t), from = gw().calls.length;
    const [pay, decline] = await Promise.all([t.call('POST', `/v1/splits/${sid}/pay`, tok.r4), t.call('POST', `/v1/splits/${sid}/decline`, tok.r4)]);
    expect([pay.status, decline.status].filter((s) => s === 200)).toHaveLength(1);
    expect(charges(from, `split:${sid}`)).toHaveLength(1);
    const by = await paidBy(sid);
    expect(by).toHaveLength(1);
    expect(await statusOf(sid)).toBe(by[0] === ids.r4 ? 'paid' : 'booker_charged');
    expect(await balanced()).toBe(true);
  });
});
