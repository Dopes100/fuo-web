/**
 * FUO Founding Riders Rewards, end to end, as the server enforces it:
 * registration and identity verification -> R150 locked credit (an internal ledger entry: no bank, card or gateway call)
 * -> qualifying paid rides (and the ones that don't count) -> unlock straight after the 25th -> paying with the credit
 * (alone, or with the card for the rest; the driver is paid as normal and FUO funds it) -> cancellations, refunds,
 * disputes, staff restore, holds and flags -> expiry, account deletion, the 1,000-rider limit and the staff figures.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed, balance } from '../src/modules/payments/ledger.js';
import { tx } from '../src/db/pool.js';
import { enrol, onTripPaid, rewardJobs } from '../src/modules/rewards/service.js';
import type { MockGateway } from '../src/providers/payments.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const gw = () => t.ctx.gateway as MockGateway;
const share80 = (fare: number) => Math.floor((fare * 8000 + 5000) / 10000);
let campaignId = '';

// ---------- Riders: sign-up and identity verification (as in the app) ----------
function saId(dob: string, gender: 'female' | 'male', serial: number) {
  const base = dob.slice(2).replace(/-/g, '') + String((gender === 'male' ? 5000 : 0) + serial).padStart(4, '0') + '08';
  for (let c = 0; c <= 9; c++) {
    const n = base + c;
    let sum = 0;
    for (let i = 0; i < 13; i++) { let d = Number(n[12 - i]); if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; } sum += d; }
    if (sum % 10 === 0) return n;
  }
  throw new Error('unreachable');
}
async function upload(token: string, purpose: string) {
  const bytes = Buffer.from('fake-image-bytes');
  const r = await t.call('POST', '/v1/uploads', token, { purpose, contentType: 'image/jpeg', sizeBytes: bytes.length });
  const url = new URL(r.body.upload.url);
  await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'image/jpeg' }, payload: bytes });
  return r.body.key as string;
}
async function signUp(k: string, phone: string) {
  const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2031 });
  await t.call('POST', '/v1/me/devices', tok[k], { platform: 'android', pushToken: `push-token-${k}` });
}
async function verify(k: string, dob: string, gender: 'female' | 'male', serial: number) {
  await t.call('PUT', '/v1/me/profile', tok[k], { firstName: k[0].toUpperCase() + k.slice(1), lastName: 'Mokoena', dateOfBirth: dob, gender, country: 'ZA',
    email: `${k}${Math.random().toString(36).slice(2, 7)}@example.com`, acceptTerms: true, acknowledgePrivacy: true, termsVersion: 'draft-2026' });
  const s = await t.call('POST', '/v1/me/verification/session', tok[k]);
  const doc = await upload(tok[k], 'id_document'), selfie = await upload(tok[k], 'selfie');
  return t.call('POST', '/v1/me/verification', tok[k], { idType: 'sa_id', idNumber: saId(dob, gender, serial), documentKey: doc, selfieKey: selfie, sessionId: s.body.sessionId });
}

// ---------- Reading state ----------
const mine = async (k: string) => (await t.call('GET', '/v1/me/rewards', tok[k])).body;
const row = async (k: string) => (await t.db.query('SELECT * FROM promo_rewards WHERE rider_id = $1', [ids[k]])).rows[0];
const moves = async (k: string) => (await t.db.query(`SELECT x.kind, x.cents, x.note, x.trip_id FROM promo_reward_transactions x JOIN promo_rewards r ON r.id = x.reward_id
  WHERE r.rider_id = $1 ORDER BY x.seq`, [ids[k]])).rows.map((x) => ({ ...x, cents: Number(x.cents) }));
const pushes = async (k: string, template: string) => (await t.db.query(`SELECT body FROM notifications WHERE user_id = $1 AND channel = 'push' AND template = $2 ORDER BY created_at`,
  [ids[k], template])).rows.map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body));
const campaign = async () => (await t.call('GET', `/v1/admin/rewards/campaigns/${campaignId}`, tok.admin)).body;
const trip = async (id: string) => (await t.db.query('SELECT * FROM trips WHERE id = $1', [id])).rows[0];
const intent = async (id: string) => (await t.db.query(`SELECT * FROM payment_intents WHERE trip_id = $1 AND purpose = 'trip'`, [id])).rows[0];
const balanced = async () => (await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced;
const rewardEvents = (k: string) => t.events.filter((e) => e.channel === `user:${ids[k]}` && e.event.type === 'reward').map((e) => e.event.what);

// ---------- A full ride with the seeded driver Thabo ----------
/** `minutes` is how long the ride took (trip times are stamped by the database; the rules ignore rides under 3 minutes). */
async function ride(k: string, to = 'rosebank', o: { useReward?: boolean; promoCode?: string; minutes?: number; beforeComplete?: (id: string) => Promise<void> } = {}) {
  const q = (await t.call('POST', '/v1/quotes', tok[k], { rideClass: 'saver', stops: [place('sandton'), place(to)] })).body;
  const b = await t.call('POST', '/v1/trips', tok[k], { quoteId: q.quoteId, ...(o.useReward ? { useReward: true } : {}), ...(o.promoCode ? { promoCode: o.promoCode } : {}) });
  if (b.status !== 200) throw new Error(`booking ${b.status} ${JSON.stringify(b.body)}`);
  const id = b.body.id as string;
  const offer = await t.call('GET', '/v1/driver/offer', tok.thabo);
  expect(offer.body?.id, 'Thabo gets the offer').toBeTruthy();
  await t.call('POST', `/v1/offers/${offer.body.id}/accept`, tok.thabo);
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  const pin = (await t.call('GET', `/v1/trips/${id}`, tok[k])).body.pin;
  expect((await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin })).body.status).toBe('in_progress');
  await t.db.query('UPDATE trips SET started_at = started_at - make_interval(mins => $2) WHERE id = $1', [id, o.minutes ?? 12]);
  await t.call('POST', '/v1/driver/location', tok.thabo, place(to));
  if (o.beforeComplete) await o.beforeComplete(id);
  const c = await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  return { id, q, booked: b.body, done: c.body };
}
/** Book and cancel straight away (before a driver accepts): nothing is charged. */
async function bookAndCancel(k: string, o: { useReward?: boolean } = {}) {
  const q = (await t.call('POST', '/v1/quotes', tok[k], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] })).body;
  const b = await t.call('POST', '/v1/trips', tok[k], { quoteId: q.quoteId, ...(o.useReward ? { useReward: true } : {}) });
  expect(b.status, JSON.stringify(b.body)).toBe(200);
  const before = await trip(b.body.id);
  const c = await t.call('POST', `/v1/trips/${b.body.id}/cancel`, tok[k], {});
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  return { id: b.body.id as string, before, after: await trip(b.body.id) };
}
async function counted(k: string) { return (await row(k)).qualifying_trips as number; }
async function lastCheck(k: string) {
  return (await t.db.query(`SELECT k.status, k.reason FROM promo_trip_checks k JOIN promo_rewards r ON r.id = k.reward_id WHERE r.rider_id = $1 ORDER BY k.created_at DESC LIMIT 1`, [ids[k]])).rows[0];
}

beforeAll(async () => {
  t = await setup();
  const th = await t.otpLogin('+27795550111'); tok.thabo = th.accessToken; ids.thabo = th.user.id;
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  tok.analyst = (await t.staffLogin('analyst@fuo.test')).accessToken;
  ids.analyst = (await t.call('GET', '/v1/me', tok.analyst)).body.id;
  await signUp('lerato', '+27725550301');
  await signUp('early', '+27725550302');
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
});
afterAll(async () => { await t?.close(); });

describe('Founding Riders: the campaign', () => {
  it('is seeded as a draft with the launch settings; staff can read it, riders cannot', async () => {
    expect((await t.call('GET', '/v1/admin/rewards/campaigns', tok.lerato)).status).toBe(403);
    const list = await t.call('GET', '/v1/admin/rewards/campaigns', tok.analyst);
    expect(list.status).toBe(200);
    const k = list.body.find((x: any) => x.key === 'founding_riders');
    expect(k).toMatchObject({ name: 'FUO Founding Riders Rewards', status: 'draft', rewardCents: 15000, requiredTrips: 25, maxParticipants: 1000,
      budgetCents: 15_000_000, minFareCents: 5000, qualifyDays: 60, validDays: 60, participants: 0, placesLeft: 1000, capacity: 1000, fixedFields: [] });
    campaignId = k.id;
    const c = await campaign();
    expect(c.preview.welcome).toEqual({ title: 'Welcome to FUO!',
      lines: ['You’re one of our first 1,000 Founding Riders.', 'We’ve added R150 to your FUO Wallet. Complete your first 25 qualifying rides to unlock your reward.'],
      buttons: ['View My Reward', 'Continue to FUO'] });
    expect(c.preview.terms).toContain('Promotional credit cannot be withdrawn, transferred or exchanged for cash.');
    expect(c.preview.terms.join(' ')).toMatch(/complete 25 qualifying rides within 60 days/);
  });

  it('while it is a draft, a newly verified rider gets nothing', async () => {
    expect((await verify('early', '1994-11-02', 'male', 222)).body.status).toBe('passed');
    expect(await row('early')).toBeUndefined();
    expect((await mine('early')).reward).toBeNull();
  });

  it('activating needs an admin and an SMS code; one campaign runs at a time', async () => {
    expect((await t.call('POST', `/v1/admin/rewards/campaigns/${campaignId}/status`, tok.analyst, { status: 'active' })).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/rewards/campaigns/${campaignId}/status`, tok.lerato, { status: 'active' })).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/rewards/campaigns/${campaignId}/status`, tok.admin, { status: 'active' })).body.error.code).toBe('step_up_required');
    const on = await t.call('POST', `/v1/admin/rewards/campaigns/${campaignId}/status`, tok.admin, { status: 'active' }, await t.stepUp(tok.admin, 'campaign'));
    expect(on.body).toMatchObject({ status: 'active' });
    expect(on.body.activatedAt).toBeTruthy();
    expect((await t.db.query(`SELECT 1 FROM audit_log WHERE action = 'rewards.campaign_activated' AND entity_id = $1`, [campaignId])).rowCount).toBe(1);
    // A second campaign can be prepared, but not run at the same time.
    const bad = { name: 'Winter Riders', rewardCents: 10000, requiredTrips: 10, maxParticipants: 100, budgetCents: 5000, minFareCents: 5000, qualifyDays: 30, validDays: 30 };
    expect((await t.call('POST', '/v1/admin/rewards/campaigns', tok.admin, bad)).body.error.code).toBe('budget_too_small');
    const w = await t.call('POST', '/v1/admin/rewards/campaigns', tok.admin, { ...bad, budgetCents: 1_000_000 });
    expect(w.body).toMatchObject({ key: 'winter_riders', status: 'draft', capacity: 100 });
    expect((await t.call('POST', '/v1/admin/rewards/campaigns', tok.admin, { ...bad, budgetCents: 1_000_000 })).body.error.code).toBe('campaign_exists');
    expect((await t.call('POST', `/v1/admin/rewards/campaigns/${w.body.id}/status`, tok.admin, { status: 'active' })).body.error.code).toBe('other_campaign_active');
  });
});

describe('Founding Riders: joining', () => {
  it('a rider who verifies gets R150 LOCKED at once: an internal entry, no bank, card or gateway transaction', async () => {
    const calls0 = gw().calls.length;
    const journals0 = Number((await t.db.query('SELECT count(*) AS n FROM ledger_journals')).rows[0].n);
    expect((await verify('lerato', '1996-03-21', 'female', 111)).body.status).toBe('passed');
    const r = await row('lerato');
    expect(r).toMatchObject({ status: 'locked', qualifying_trips: 0, required_trips: 25, on_hold: false });
    expect([r.allocation_cents, r.locked_cents, r.available_cents, r.redeemed_cents].map(Number)).toEqual([15000, 15000, 0, 0]);
    expect(new Date(r.qualify_by).getTime() - new Date(r.enrolled_at).getTime()).toBe(60 * 86_400_000);
    expect(await moves('lerato')).toMatchObject([{ kind: 'allocate', cents: 15000 }]);
    expect(gw().calls.length).toBe(calls0);                                                   // no gateway call
    expect(Number((await t.db.query('SELECT count(*) AS n FROM ledger_journals')).rows[0].n)).toBe(journals0);   // no money journal
    expect((await t.db.query('SELECT 1 FROM payment_intents WHERE user_id = $1', [ids.lerato])).rowCount).toBe(0);
    expect(await pushes('lerato', 'reward.welcome')).toEqual([{ title: 'Welcome to FUO!', data: { screen: 'rewards' },
      body: 'You’re one of our first 1,000 Founding Riders. We’ve added R150 to your FUO Wallet. Complete your first 25 qualifying rides to unlock your reward.' }]);
    expect((await campaign())).toMatchObject({ participants: 1, allocatedCents: 15000, placesLeft: 999, fixedFields: ['rewardCents', 'requiredTrips', 'qualifyDays'] });
  });

  it('the app shows the welcome popup once (FUO’s exact words) and the wallet’s reward section', async () => {
    const m = await mine('lerato');
    expect(m.popup).toEqual({ kind: 'welcome', title: 'Welcome to FUO!',
      lines: ['You’re one of our first 1,000 Founding Riders.', 'We’ve added R150 to your FUO Wallet. Complete your first 25 qualifying rides to unlock your reward.'],
      buttons: ['View My Reward', 'Continue to FUO'] });
    expect(m.reward).toMatchObject({ foundingRider: true, status: 'locked', statusLabel: 'Locked Reward', amountCents: 15000, lockedCents: 15000, availableCents: 0,
      spendableCents: 0, qualifyingTrips: 0, requiredTrips: 25, remainingTrips: 25, progressText: '0/25 rides completed.',
      nextText: 'Complete 25 more rides to unlock your R150 reward.', expiresAt: null, onHold: false });
    expect(m.reward.history).toMatchObject([{ kind: 'allocate', label: 'Founding Rider reward added (locked)', cents: 15000 }]);
    expect(m.terms).toContain('Promotional credit cannot be withdrawn, transferred or exchanged for cash.');
    expect(m.walletCents).toBe(0);
    expect((await t.call('POST', '/v1/me/rewards/seen', tok.lerato, { popup: 'welcome' })).status).toBe(200);
    expect((await mine('lerato')).popup).toBeNull();
  });

  it('balances can only be read from the app, never changed', async () => {
    expect((await t.call('POST', '/v1/me/rewards', tok.lerato, { availableCents: 15000 })).status).toBe(404);
    expect((await t.call('PATCH', '/v1/me/rewards', tok.lerato, { availableCents: 15000 })).status).toBe(404);
    await t.call('POST', '/v1/me/rewards/seen', tok.lerato, { popup: 'unlocked', availableCents: 15000, status: 'available', qualifyingTrips: 25 });
    expect(await row('lerato')).toMatchObject({ status: 'locked', qualifying_trips: 0 });
    expect(Number((await row('lerato')).available_cents)).toBe(0);
    for (const [m, url] of [['POST', `/v1/admin/rewards/${(await row('lerato')).id}/hold`], ['POST', `/v1/admin/rewards/flags/${campaignId}/resolve`],
      ['PATCH', `/v1/admin/rewards/campaigns/${campaignId}`]] as const)
      expect((await t.call(m, url, tok.lerato, { hold: false, note: 'let me in', action: 'clear', rewardCents: 99999 })).status).toBe(403);
  });

  it('a rider verified before the launch joins the next time they open the app', async () => {
    const m = await mine('early');
    expect(m.reward).toMatchObject({ status: 'locked', lockedCents: 15000, progressText: '0/25 rides completed.' });
    expect(m.popup.kind).toBe('welcome');
    expect((await campaign()).participants).toBe(2);
  });

  it('one reward per person: the same ID number on a second account gets none, even once staff approve it', async () => {
    await signUp('twin', '+27725550303');
    const v = await verify('twin', '1996-03-21', 'female', 111);   // Lerato’s ID number
    expect(v.body.status).toBe('review');
    const item = (await t.call('GET', '/v1/admin/verifications', tok.admin)).body.find((x: any) => x.user_id === ids.twin);
    expect(item.same_id_on_other_accounts).toBe(1);
    expect((await t.call('POST', `/v1/admin/verifications/${item.id}/decide`, tok.admin, { approve: true, note: 'Same person, new phone' })).body.status).toBe('passed');
    expect(await row('twin')).toBeUndefined();
    expect((await mine('twin')).reward).toBeNull();
    expect((await t.db.query(`SELECT 1 FROM audit_log WHERE action = 'rewards.duplicate_person' AND entity_id = $1`, [ids.twin])).rowCount).toBeGreaterThan(0);
    expect((await campaign()).participants).toBe(2);
  });

  it('FUO staff can’t take part', async () => {
    await t.db.query(`UPDATE users SET id_verified = true, identity_status = 'verified', identity_verified_at = now() WHERE id = $1`, [ids.analyst]);
    await t.db.query(`INSERT INTO identity_documents (user_id, id_type, number_enc, number_hash, number_last3, status, decided_at) VALUES ($1,'sa_id','x',$2,'000','passed',now())`,
      [ids.analyst, `staff-hash-${ids.analyst}`]);
    expect(await tx(t.db, (c) => enrol(c, t.ctx.now(), ids.analyst))).toBeNull();
  });

  it('the rider limit is enforced by the database: riders joining at the same moment never pass it', async () => {
    const extra: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await t.otpLogin(`+2772555040${i}`);
      extra.push(r.user.id); tok[`x${i}`] = r.accessToken; ids[`x${i}`] = r.user.id;
      await t.db.query(`UPDATE users SET id_verified = true, identity_status = 'verified', identity_verified_at = now() WHERE id = $1`, [r.user.id]);
      await t.db.query(`INSERT INTO identity_documents (user_id, id_type, number_enc, number_hash, number_last3, status, decided_at) VALUES ($1,'sa_id','x',$2,'000','passed',now())`,
        [r.user.id, `cap-hash-${i}`]);
    }
    await t.db.query(`UPDATE promo_campaigns SET max_participants = participants + 3 WHERE id = $1`, [campaignId]);
    const got = await Promise.all(extra.map((id) => tx(t.db, (c) => enrol(c, t.ctx.now(), id))));
    expect(got.filter(Boolean)).toHaveLength(3);
    const k = (await t.db.query('SELECT participants, max_participants, allocated_cents FROM promo_campaigns WHERE id = $1', [campaignId])).rows[0];
    expect([k.participants, Number(k.allocated_cents)]).toEqual([k.max_participants, k.max_participants * 15000]);
    // The database itself refuses anything that would break the limits or create credit from nothing.
    await expect(t.db.query('UPDATE promo_campaigns SET participants = max_participants + 1 WHERE id = $1', [campaignId])).rejects.toThrow(/promo_campaigns_rider_limit/);
    await expect(t.db.query('UPDATE promo_campaigns SET allocated_cents = budget_cents + 1 WHERE id = $1', [campaignId])).rejects.toThrow(/promo_campaigns_budget_limit/);
    await expect(t.db.query('UPDATE promo_rewards SET available_cents = available_cents + 15000 WHERE rider_id = $1', [ids.lerato])).rejects.toThrow(/promo_rewards_buckets_add_up/);
    await expect(t.db.query(`UPDATE promo_reward_transactions SET cents = 1`)).rejects.toThrow();
    await expect(t.db.query(`DELETE FROM promo_reward_transactions`)).rejects.toThrow();
    await expect(t.db.query(`INSERT INTO promo_rewards (campaign_id, rider_id, identity_hash, allocation_cents, locked_cents, required_trips, enrolled_at, qualify_by)
      SELECT campaign_id, rider_id, identity_hash || 'b', allocation_cents, allocation_cents, required_trips, enrolled_at, qualify_by FROM promo_rewards WHERE rider_id = $1`, [ids.lerato]))
      .rejects.toThrow(/promo_rewards_one_per_rider/);
    await t.db.query(`UPDATE promo_campaigns SET max_participants = 1000 WHERE id = $1`, [campaignId]);
  });
});

describe('Founding Riders: which rides count', () => {
  it('a completed, paid ride of R50 or more counts; the tracker updates by itself', async () => {
    const r = await ride('lerato', 'rosebank');
    expect(r.done.payment).toMatchObject({ status: 'succeeded', paymentStatus: 'payment_successful' });
    const m = await mine('lerato');
    expect(m.reward).toMatchObject({ qualifyingTrips: 1, remainingTrips: 24, progressText: '1/25 rides completed.', nextText: 'Complete 24 more rides to unlock your R150 reward.' });
    expect(m.reward.trips[0]).toMatchObject({ counted: true, reason: null, paidCents: r.q.fareCents });
    expect(rewardEvents('lerato')).toContain('updated');                                   // the app refreshes the tracker
    // Never counted twice, whatever runs again (a repeated "complete", or the check itself).
    expect((await t.call('POST', `/v1/trips/${r.id}/complete`, tok.thabo, {})).status).toBe(409);
    expect(await tx(t.db, (c) => onTripPaid(c, r.id, t.ctx.now()))).toEqual({ counted: 0, unlocked: [] });
    expect(await counted('lerato')).toBe(1);
  });

  it('below the minimum fare, too short, or mostly paid with a promo code: recorded, with the reason, but not counted', async () => {
    const low = await ride('lerato', 'melrose');
    expect(low.q.fareCents).toBeLessThan(5000);
    expect(await lastCheck('lerato')).toEqual({ status: 'excluded', reason: 'below_minimum' });
    await ride('lerato', 'rosebank', { minutes: 1 });
    expect(await lastCheck('lerato')).toEqual({ status: 'excluded', reason: 'too_short' });
    expect((await t.db.query(`SELECT 1 FROM promo_flags WHERE rider_id = $1 AND kind = 'short_trip' AND severity = 'review'`, [ids.lerato])).rowCount).toBe(1);
    expect((await t.call('POST', '/v1/admin/promos', tok.admin, { code: 'RIDE20', centsOff: 2000, description: 'R20 off' })).status).toBe(200);
    const promo = await ride('lerato', 'rosebank', { promoCode: 'RIDE20' });
    expect((await intent(promo.id)).amount_cents).toBe(promo.q.fareCents - 2000);            // she paid R41 of a R61 ride
    expect(await lastCheck('lerato')).toEqual({ status: 'excluded', reason: 'paid_with_promotions' });
    expect(await counted('lerato')).toBe(1);
    const reasons = (await mine('lerato')).reward.trips.slice(0, 3).map((x: any) => x.reason);
    expect(reasons).toEqual(['Mostly paid with promotions: you paid less than the minimum yourself', 'Too short to count', 'Below the minimum qualifying fare']);
  });

  it('too many rides in a day, or with the same driver, don’t count (against rider-driver collusion)', async () => {
    for (let i = 0; i < 3; i++) await ride('lerato');
    expect(await counted('lerato')).toBe(4);
    await ride('lerato');
    expect(await lastCheck('lerato')).toEqual({ status: 'excluded', reason: 'daily_limit' });
    // A live campaign’s rules change only with an SMS code.
    expect((await t.call('PATCH', `/v1/admin/rewards/campaigns/${campaignId}`, tok.admin, { maxTripsPerDay: 30 })).body.error.code).toBe('step_up_required');
    expect((await t.call('PATCH', `/v1/admin/rewards/campaigns/${campaignId}`, tok.admin, { maxTripsPerDay: 30 }, await t.stepUp(tok.admin, 'campaign'))).body.maxTripsPerDay).toBe(30);
    await ride('lerato');
    expect(await counted('lerato')).toBe(5);                                                  // 5 rides with Thabo
    await ride('lerato');
    expect(await lastCheck('lerato')).toEqual({ status: 'excluded', reason: 'same_driver_limit' });
    const f = (await t.call('GET', '/v1/admin/rewards/flags', tok.analyst)).body.rows.find((x: any) => x.kind === 'same_driver_often');
    expect(f).toMatchObject({ severity: 'review', status: 'open', label: 'Same driver again and again', driver: expect.any(String) });
    expect((await t.call('PATCH', `/v1/admin/rewards/campaigns/${campaignId}`, tok.admin, { maxTripsPerDriver: 30 }, await t.stepUp(tok.admin, 'campaign'))).body.maxTripsPerDriver).toBe(30);
  }, 60_000);

  it('a refund: a small one keeps the ride counting; once she paid less than R50 it stops counting', async () => {
    const last = (await t.db.query(`SELECT k.trip_id FROM promo_trip_checks k JOIN promo_rewards r ON r.id = k.reward_id WHERE r.rider_id = $1 AND k.status = 'counted'
      ORDER BY k.created_at DESC LIMIT 1`, [ids.lerato])).rows[0].trip_id;
    const pi = await intent(last);
    expect((await t.call('POST', `/v1/admin/payments/${pi.id}/refund`, tok.admin, { cents: 500, reason: 'Small detour' })).status).toBe(200);
    expect(await counted('lerato')).toBe(5);
    expect((await t.call('POST', `/v1/admin/payments/${pi.id}/refund`, tok.admin, { cents: Number(pi.amount_cents) - 500, reason: 'Complaint upheld' })).status).toBe(200);
    expect(await counted('lerato')).toBe(4);
    expect((await mine('lerato')).reward.trips.find((x: any) => x.status === 'reversed')).toMatchObject({ counted: false, reason: 'Refunded' });
  });

  it('a disputed payment stops the ride counting; if FUO wins the dispute it counts again', async () => {
    const tripId = (await t.db.query(`SELECT k.trip_id FROM promo_trip_checks k JOIN promo_rewards r ON r.id = k.reward_id WHERE r.rider_id = $1 AND k.status = 'counted'
      ORDER BY k.created_at DESC LIMIT 1`, [ids.lerato])).rows[0].trip_id;
    const pi = await intent(tripId);
    const body = JSON.stringify({ id: 'evt_reward_dispute_1', kind: 'dispute', gatewayRef: pi.gateway_ref, cents: Number(pi.amount_cents) });
    const res = await t.app.inject({ method: 'POST', url: '/v1/payments/webhooks/mock', headers: { 'content-type': 'application/json', 'x-fuo-mock-signature': gw().sign(body) }, payload: body });
    expect(JSON.parse(res.body).results[0].result).toBe('dispute');
    expect(await counted('lerato')).toBe(3);
    const d = (await t.call('GET', '/v1/admin/payments/disputes?status=open', tok.admin)).body.find((x: any) => x.trip_id === tripId);
    expect((await t.call('POST', `/v1/admin/payments/disputes/${d.id}`, tok.admin, { outcome: 'won', note: 'Evidence accepted' }, await t.stepUp(tok.admin, 'dispute'))).body.status).toBe('won');
    expect(await counted('lerato')).toBe(4);
  });

  it('a ride where the driver is the rider herself (same verified ID) does not count and pauses the reward for review', async () => {
    const hash = (await row('lerato')).identity_hash;
    await t.db.query(`INSERT INTO identity_documents (user_id, id_type, number_enc, number_hash, number_last3, status, decided_at) VALUES ($1,'sa_id','x',$2,'111','passed',now())`, [ids.thabo, hash]);
    await ride('lerato');
    expect(await lastCheck('lerato')).toEqual({ status: 'excluded', reason: 'same_person' });
    expect((await row('lerato')).on_hold).toBe(true);
    expect((await mine('lerato')).reward).toMatchObject({ onHold: true, qualifyingTrips: 4 });
    const flags = (await t.call('GET', '/v1/admin/rewards/flags', tok.admin)).body.rows;
    const f = flags.find((x: any) => x.kind === 'same_person');
    expect(f).toMatchObject({ severity: 'high', status: 'open', reward: { onHold: true } });
    expect(flags.indexOf(f)).toBe(0);                                                     // high-risk flags come first
    expect((await t.call('POST', `/v1/admin/rewards/flags/${f.id}/resolve`, tok.analyst, { action: 'clear', note: 'Checked' })).status).toBe(403);
    const ok = await t.call('POST', `/v1/admin/rewards/flags/${f.id}/resolve`, tok.admin, { action: 'clear', note: 'Test data: Thabo and Lerato are different people' });
    expect(ok.body).toMatchObject({ status: 'cleared', onHold: false, rewardStatus: 'locked' });
    expect((await t.call('POST', `/v1/admin/rewards/flags/${f.id}/resolve`, tok.admin, { action: 'clear', note: 'Again' })).body.error.code).toBe('flag_closed');
    await t.db.query(`UPDATE identity_documents SET status = 'failed' WHERE user_id = $1 AND number_hash = $2`, [ids.thabo, hash]);
  });

  it('a ride whose card payment failed counts only once the rider pays what she owes', async () => {
    const card = (await t.call('GET', '/v1/me/payment-methods', tok.lerato)).body.methods[0];
    const before = await counted('lerato');
    const r = await ride('lerato', 'rosebank', { beforeComplete: async (id) => {
      await t.db.query(`UPDATE payment_holds SET expires_at = now() - interval '1 day' WHERE trip_id = $1`, [id]);
      await t.db.query(`UPDATE payment_methods SET token = 'tok_fail' WHERE id = $1`, [card.id]);
    } });
    await t.db.query(`UPDATE payment_methods SET token = 'tok_visa_4242' WHERE id = $1`, [card.id]);
    expect(r.done.payment.paymentStatus).toBe('payment_failed');
    expect(await counted('lerato')).toBe(before);
    expect((await t.db.query('SELECT 1 FROM promo_trip_checks WHERE trip_id = $1', [r.id])).rowCount).toBe(0);
    expect((await t.call('POST', `/v1/trips/${r.id}/pay-balance`, tok.lerato, { paymentMethodId: card.id })).body.status).toBe('payment_successful');
    expect(await counted('lerato')).toBe(before + 1);
    expect(await lastCheck('lerato')).toEqual({ status: 'counted', reason: null });
  });
});

describe('Founding Riders: unlocking', () => {
  it('the tracker counts every qualifying ride: 12/25, complete 13 more', async () => {
    while ((await counted('lerato')) < 12) await ride('lerato');
    const m = await mine('lerato');
    expect(m.reward).toMatchObject({ statusLabel: 'Locked Reward', amountCents: 15000, progressText: '12/25 rides completed.', nextText: 'Complete 13 more rides to unlock your R150 reward.' });
    while ((await counted('lerato')) < 24) await ride('lerato');
    expect((await mine('lerato')).reward).toMatchObject({ status: 'locked', progressText: '24/25 rides completed.', nextText: 'Complete 1 more ride to unlock your R150 reward.' });
  }, 180_000);

  it('the 25th qualifying ride unlocks the R150 straight away: wallet, push and popup', async () => {
    const rc0 = await balance(t.db, 'reward_credit');
    const pushes0 = (await pushes('lerato', 'reward.unlocked')).length;
    await ride('lerato');
    const r = await row('lerato');
    expect(r).toMatchObject({ status: 'available', qualifying_trips: 25 });
    expect([r.locked_cents, r.available_cents].map(Number)).toEqual([0, 15000]);
    expect(new Date(r.expires_at).getTime() - new Date(r.unlocked_at).getTime()).toBe(60 * 86_400_000);
    expect((await moves('lerato')).filter((x) => x.kind === 'unlock')).toMatchObject([{ cents: 15000 }]);
    // Unlocking is an internal entry too: no money moves until the credit is used.
    expect(await balance(t.db, 'reward_credit')).toBe(rc0);
    expect((await t.db.query(`SELECT 1 FROM ledger_journals WHERE kind LIKE 'reward%'`)).rowCount).toBe(0);
    const p = await pushes('lerato', 'reward.unlocked');
    expect(p.length).toBe(pushes0 + 1);
    expect(p.at(-1)).toEqual({ title: 'Congratulations! Your R150 reward is unlocked.', body: 'Your loyalty deserves a reward. You can now use your R150 towards your next FUO rides.', data: { screen: 'rewards' } });
    expect(rewardEvents('lerato').at(-1)).toBe('unlocked');
    const m = await mine('lerato');
    expect(m.popup).toEqual({ kind: 'unlocked', title: 'Congratulations! Your R150 reward is unlocked.', body: 'Your loyalty deserves a reward. You can now use your R150 towards your next FUO rides.' });
    expect(m.reward).toMatchObject({ status: 'available', statusLabel: 'Available Reward', amountCents: 15000, availableCents: 15000, spendableCents: 15000,
      progressText: '25/25 rides completed.', remainingTrips: 0 });
    expect(m.reward.nextText).toMatch(/^Use it on your next FUO rides by \d{1,2} \w+ \d{4}\.$/);
    await t.call('POST', '/v1/me/rewards/seen', tok.lerato, { popup: 'unlocked' });
    expect((await mine('lerato')).popup).toBeNull();
  });
});

describe('Founding Riders: paying with the credit', () => {
  let creditTrip = '';
  it('the credit pays a whole ride: no card hold at all; the driver gets his normal 80% and FUO pays it', async () => {
    const d0 = await owed(t.db, `driver_payable:${ids.thabo}`), rc0 = await balance(t.db, 'reward_credit'), calls0 = gw().calls.length;
    const q = (await t.call('POST', '/v1/quotes', tok.lerato, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] })).body;
    const b = await t.call('POST', '/v1/trips', tok.lerato, { quoteId: q.quoteId, useReward: true });
    // Set aside: the estimate plus 25% headroom (a toll or a longer route); what isn't needed goes back at the end.
    const full = q.fareCents + q.waitingFeeCents, reserved = full + Math.ceil(full / 4);
    expect(b.body.reward).toEqual({ reservedCents: reserved, usedCents: 0 });
    expect(b.body.paidWith).toBe('FUO reward credit');                                       // what her trip details say
    expect(gw().calls.length).toBe(calls0);                                                  // the card is not touched
    expect(Number((await trip(b.body.id)).hold_cents)).toBe(0);
    expect((await pushes('lerato', 'payment_authorised')).at(-1).body).toBe('Your reward credit covers this ride. We’re finding your FUO driver.');
    // Finish the ride (same steps as the helper).
    const offer = await t.call('GET', '/v1/driver/offer', tok.thabo);
    await t.call('POST', `/v1/offers/${offer.body.id}/accept`, tok.thabo);
    expect((await t.call('GET', `/v1/trips/${b.body.id}`, tok.thabo)).body.reward).toBeUndefined();   // the driver doesn’t see how the rider pays
    await t.call('POST', `/v1/trips/${b.body.id}/arrived`, tok.thabo);
    const pin = (await t.call('GET', `/v1/trips/${b.body.id}`, tok.lerato)).body.pin;
    await t.call('POST', `/v1/trips/${b.body.id}/start`, tok.thabo, { pin });
    await t.db.query(`UPDATE trips SET started_at = started_at - interval '12 minutes' WHERE id = $1`, [b.body.id]);
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));
    const c = await t.call('POST', `/v1/trips/${b.body.id}/complete`, tok.thabo, {});
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    creditTrip = b.body.id;
    const fare = Number((await trip(creditTrip)).final_cents);
    expect(c.body.payment).toMatchObject({ status: 'succeeded', paymentStatus: 'payment_successful', paidCents: 0 });
    expect((await t.call('GET', `/v1/trips/${creditTrip}`, tok.lerato)).body.paidWith).toBe('FUO reward credit');
    expect(gw().calls.length).toBe(calls0);
    expect(await intent(creditTrip)).toBeUndefined();                                        // nothing charged to her
    expect((await trip(creditTrip))).toMatchObject({ reward_cents: fare, payment_status: 'payment_successful' });
    expect((await owed(t.db, `driver_payable:${ids.thabo}`)) - d0).toBe(share80(fare));        // normal earnings
    expect((await balance(t.db, 'reward_credit')) - rc0).toBe(fare);                          // FUO’s promotional expense
    const r = await row('lerato');
    expect([r.available_cents, r.reserved_cents, r.redeemed_cents].map(Number)).toEqual([15000 - fare, 0, fare]);
    expect((await moves('lerato')).filter((x) => x.trip_id === creditTrip).map((x) => [x.kind, x.cents])).toEqual([
      ['reserve', reserved], ['redeem', fare], ['release', reserved - fare]]);
    const rc = (await t.call('GET', `/v1/trips/${creditTrip}/receipts`, tok.lerato)).body;
    expect(rc).toHaveLength(1);
    expect(rc[0].data).toMatchObject({ totalCents: fare, amountPaidCents: 0, rewardCreditCents: fare, paymentMethod: 'FUO reward credit', paymentStatus: 'Paid' });
    expect(rc[0].data.rewardNote).toMatch(/cannot be withdrawn, transferred or exchanged for cash/);
    expect((await t.call('GET', `/v1/trips/${creditTrip}/payment`, tok.lerato)).body.reward).toEqual({ reservedCents: reserved, usedCents: fare });
    expect((await pushes('lerato', 'trip_paid')).at(-1).body).toBe(`Thank you for riding with FUO. R${(fare / 100).toFixed(2)} of your reward credit paid for this trip. Your receipt is ready.`);
    const m = await mine('lerato');
    expect(m.reward).toMatchObject({ amountCents: 15000 - fare, spendableCents: 15000 - fare, redeemedCents: fare });
    expect(m.reward.history[0]).toMatchObject({ kind: 'release', label: 'Returned from a ride' });
    expect(m.reward.history[1]).toMatchObject({ kind: 'redeem', label: 'Used on a ride', cents: fare });
    expect(await balanced()).toBe(true);
  });

  it('a cancelled ride gives the credit back', async () => {
    const before = Number((await row('lerato')).available_cents);
    const x = await bookAndCancel('lerato', { useReward: true });
    expect(Number(x.before.reward_reserved_cents)).toBeGreaterThan(0);
    expect(Number(x.before.hold_cents)).toBe(0);
    expect(x.after.payment_status).toBe('authorisation_released');
    expect(Number((await row('lerato')).available_cents)).toBe(before);
    expect((await moves('lerato')).at(-1)).toMatchObject({ kind: 'release', cents: Number(x.before.reward_reserved_cents), note: 'Ride cancelled' });
  });

  it('paused credit can’t be spent; staff lift the pause and it can', async () => {
    const id = (await row('lerato')).id;
    expect((await t.call('POST', `/v1/admin/rewards/${id}/hold`, tok.admin, { hold: true, note: 'Checking a complaint' })).body).toMatchObject({ onHold: true });
    expect((await mine('lerato')).reward).toMatchObject({ spendableCents: 0, nextText: 'Your reward is paused while we check some rides. We’ll let you know.' });
    const x = await bookAndCancel('lerato', { useReward: true });
    expect(x.before).toMatchObject({ use_reward: false });                                   // booked on her card instead
    expect(Number(x.before.hold_cents)).toBeGreaterThan(0);
    expect((await t.call('POST', `/v1/admin/rewards/${id}/hold`, tok.admin, { hold: false, note: 'All fine' })).body).toMatchObject({ onHold: false });
    expect((await mine('lerato')).reward.spendableCents).toBe(Number((await row('lerato')).available_cents));
  });

  it('credit and card together: the credit pays first and the card only the rest; the driver still gets 80% of the full fare', async () => {
    const left = Number((await row('lerato')).available_cents);
    const d0 = await owed(t.db, `driver_payable:${ids.thabo}`), rc0 = await balance(t.db, 'reward_credit');
    const r = await ride('lerato', 'braam', { useReward: true });
    const fare = Number((await trip(r.id)).final_cents);
    expect(fare).toBeGreaterThan(left);
    expect(Number((await trip(r.id)).hold_cents)).toBe(r.q.fareCents + r.q.waitingFeeCents - left);   // the card hold was only for the rest
    expect(Number((await intent(r.id)).amount_cents)).toBe(fare - left);
    expect((await trip(r.id)).reward_cents).toBe(left);
    expect((await owed(t.db, `driver_payable:${ids.thabo}`)) - d0).toBe(share80(fare));
    expect((await balance(t.db, 'reward_credit')) - rc0).toBe(left);
    const rw = await row('lerato');
    expect(rw.status).toBe('used');
    expect([rw.available_cents, rw.redeemed_cents].map(Number)).toEqual([0, 15000]);
    const rc = (await t.call('GET', `/v1/trips/${r.id}/receipts`, tok.lerato)).body[0].data;
    expect(rc).toMatchObject({ totalCents: fare, amountPaidCents: fare - left, rewardCreditCents: left, paymentMethod: 'Visa •••• 4242' });
    expect((await t.call('GET', `/v1/trips/${r.id}`, tok.lerato)).body.paidWith).toBe('FUO reward credit + Visa •••• 4242');
    expect((await mine('lerato')).reward).toMatchObject({ statusLabel: 'Reward used', spendableCents: 0, nextText: 'You’ve used all of your reward. Thank you for riding with FUO.' });
    expect(await balanced()).toBe(true);
  });

  it('credit can’t be used while it is locked, or for split rides', async () => {
    const x = await bookAndCancel('early', { useReward: true });
    expect(x.before).toMatchObject({ use_reward: false });
    expect(Number(x.before.reward_reserved_cents)).toBe(0);
    expect(Number((await row('early')).locked_cents)).toBe(15000);
    const q = (await t.call('POST', '/v1/quotes', tok.early, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] })).body;
    expect((await t.call('POST', '/v1/trips', tok.early, { quoteId: q.quoteId, useReward: true, splitWith: ['+27725550301'] })).body.error.code).toBe('reward_not_here');
  });

  it('staff can give back credit used on a ride: FUO and the driver each return their share, like a refund', async () => {
    const fare = Number((await trip(creditTrip)).final_cents);
    const d0 = await owed(t.db, `driver_payable:${ids.thabo}`), rc0 = await balance(t.db, 'reward_credit');
    expect((await t.call('POST', `/v1/admin/rewards/trips/${creditTrip}/restore`, tok.lerato, { reason: 'Please' })).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/rewards/trips/${creditTrip}/restore`, tok.analyst, { reason: 'Please' })).status).toBe(403);
    const res = await t.call('POST', `/v1/admin/rewards/trips/${creditTrip}/restore`, tok.admin, { reason: 'Driver took a long detour' });
    expect(res.body).toMatchObject({ cents: fare, driverPartCents: share80(fare), platformPartCents: fare - share80(fare), availableCents: fare });
    expect(d0 - (await owed(t.db, `driver_payable:${ids.thabo}`))).toBe(share80(fare));
    expect(rc0 - (await balance(t.db, 'reward_credit'))).toBe(fare);
    expect((await row('lerato')).status).toBe('available');
    expect((await t.call('POST', `/v1/admin/rewards/trips/${creditTrip}/restore`, tok.admin, { reason: 'Again' })).body.error.code).toBe('already_restored');
    expect((await pushes('lerato', 'reward.restored')).length).toBe(1);
    expect(await balanced()).toBe(true);
  });
});

describe('Founding Riders: expiry, account deletion and staff figures', () => {
  it('locked credit expires at the qualification deadline', async () => {
    await t.db.query(`UPDATE promo_rewards SET enrolled_at = $2::timestamptz - interval '61 days', qualify_by = $2::timestamptz - interval '1 minute' WHERE rider_id = $1`, [ids.early, t.ctx.now()]);
    expect((await rewardJobs(t.ctx)).expired).toBe(1);
    const r = await row('early');
    expect(r.status).toBe('expired');
    expect([r.locked_cents, r.expired_cents].map(Number)).toEqual([0, 15000]);
    expect((await pushes('early', 'reward.expired')).at(-1).body).toMatch(/You completed 0 of 25 qualifying rides before the deadline, so the R150 reward has expired/);
    const m = await mine('early');
    expect(m.reward).toMatchObject({ statusLabel: 'Reward expired', nextText: 'This reward has expired.', spendableCents: 0 });
    expect(m.popup).toBeNull();                                                              // the old welcome popup is not shown any more
    expect((await rewardJobs(t.ctx)).expired).toBe(0);                                       // once only
  });

  it('unlocked credit: a reminder a week before, then it expires', async () => {
    await t.db.query(`UPDATE promo_rewards SET expires_at = $2::timestamptz + interval '3 days' WHERE rider_id = $1`, [ids.lerato, t.ctx.now()]);
    expect((await rewardJobs(t.ctx)).reminded).toBe(1);
    expect((await rewardJobs(t.ctx)).reminded).toBe(0);
    expect((await pushes('lerato', 'reward.expiring')).at(-1).body).toMatch(/^You have R\d+(\.\d\d)? reward credit left\. Use it on FUO rides by /);
    await t.db.query(`UPDATE promo_rewards SET expires_at = $2::timestamptz - interval '1 minute' WHERE rider_id = $1`, [ids.lerato, t.ctx.now()]);
    expect((await t.call('GET', '/v1/me/rewards', tok.lerato)).body.reward.spendableCents).toBe(0);   // past its date: can’t be spent even before the job runs
    expect((await rewardJobs(t.ctx)).expired).toBe(1);
    const r = await row('lerato');
    expect(r.status).toBe('expired');
    expect(Number(r.available_cents)).toBe(0);
    expect(Number(r.expired_cents)).toBeGreaterThan(0);
  });

  it('deleting an account cancels unused credit; the data export lists the reward', async () => {
    const ex = (await t.call('GET', '/v1/me/export', tok.lerato)).body;
    expect(ex.rewards[0]).toMatchObject({ status: 'expired' });
    expect(ex.rewardHistory.map((x: any) => x.kind)).toEqual(expect.arrayContaining(['allocate', 'unlock', 'redeem', 'restore', 'expire']));
    const joined = (await t.db.query(`SELECT rider_id FROM promo_rewards WHERE status = 'locked' AND rider_id = ANY($1)`, [[0, 1, 2, 3, 4, 5, 6, 7].map((i) => ids[`x${i}`])])).rows[0].rider_id;
    const k = Object.keys(ids).find((x) => ids[x] === joined)!;
    expect((await t.call('DELETE', '/v1/me', tok[k])).status).toBe(200);
    const r = await row(k);
    expect(r.status).toBe('forfeited');
    expect(Number(r.forfeited_cents)).toBe(15000);
    expect((await moves(k)).at(-1)).toMatchObject({ kind: 'forfeit', cents: 15000, note: 'Account deleted' });
  });

  it('staff figures: participants, rewards by state, promotional spend, driver settlement, and they match the ledger', async () => {
    const c = await campaign();
    expect(c.participants).toBe(5);
    expect(c.ledgerRewardCreditCents).toBe(c.stats.money.redeemedCents);                     // reconciliation with the main ledger
    expect(c.stats.money.redeemedCents).toBe(Number((await row('lerato')).redeemed_cents));
    expect(c.stats.money.tripsPaidWithCredit).toBe(2);
    expect(c.stats.money.driverSettlementCents + c.stats.money.commissionForgoneCents).toBe(c.stats.money.redeemedCents);
    expect(c.stats.rewards).toMatchObject({ unlocked: { count: 1 }, expired: { count: 2 }, forfeited: { count: 1, cents: 15000 }, locked: { count: 2, cents: 30000 } });
    expect(c.stats.performance).toMatchObject({ participants: 5, unlockRate: 0.2 });
    const reasons = c.stats.performance.excludedByReason.map((x: any) => x.reason);
    expect(reasons).toEqual(expect.arrayContaining(['below_minimum', 'too_short', 'paid_with_promotions', 'daily_limit', 'same_driver_limit', 'same_person', 'refunded']));
    const list = (await t.call('GET', `/v1/admin/rewards/campaigns/${campaignId}/participants?status=expired`, tok.analyst)).body;
    expect(list.total).toBe(2);
    expect(list.rows.map((x: any) => x.riderId).sort()).toEqual([ids.lerato, ids.early].sort());
    expect(list.rows.find((x: any) => x.riderId === ids.lerato)).toMatchObject({ phoneEnd: '301', qualifyingTrips: 25, requiredTrips: 25 });
    const detail = (await t.call('GET', `/v1/admin/rewards/${(await row('lerato')).id}`, tok.analyst)).body;
    expect(detail.history[0]).toMatchObject({ kind: 'allocate', cents: 15000, after: { locked: 15000, available: 0 } });
    expect(detail.history.find((x: any) => x.kind === 'unlock')).toMatchObject({ after: { locked: 0, available: 15000 } });
    expect(detail.history.find((x: any) => x.kind === 'restore')).toMatchObject({ by: expect.any(String), note: 'Driver took a long detour' });
    expect(detail.trips.some((x: any) => x.reason === 'same_person')).toBe(true);
    expect(detail.flags.map((x: any) => x.kind)).toEqual(expect.arrayContaining(['same_person', 'same_driver_often', 'short_trip', 'staff_hold']));
  });

  it('settings: reward, rides and period are fixed once riders joined; limits can’t go below what was given', async () => {
    const p = (b: any) => t.call('PATCH', `/v1/admin/rewards/campaigns/${campaignId}`, tok.admin, b);
    expect((await p({ rewardCents: 20000 })).body.error.code).toBe('campaign_started');
    expect((await p({ requiredTrips: 20 })).body.error.code).toBe('campaign_started');
    expect((await p({ qualifyDays: 90 })).body.error.code).toBe('campaign_started');
    expect((await p({ maxParticipants: 2 })).body.error.code).toBe('below_participants');
    expect((await p({ budgetCents: 15000 })).body.error.code).toBe('below_allocated');
    expect((await p({ minFareCents: 6000 })).body.error.code).toBe('step_up_required');
    expect((await t.call('PATCH', `/v1/admin/rewards/campaigns/${campaignId}`, tok.analyst, { minFareCents: 6000 })).status).toBe(403);
  });

  it('pausing the campaign stops new riders joining (no code needed); riders who joined keep their reward', async () => {
    const off = await t.call('POST', `/v1/admin/rewards/campaigns/${campaignId}/status`, tok.admin, { status: 'paused' });
    expect(off.body.status).toBe('paused');
    await signUp('late', '+27725550304');
    expect((await verify('late', '1999-08-30', 'female', 333)).body.status).toBe('passed');
    expect(await row('late')).toBeUndefined();
    expect((await mine('late')).reward).toBeNull();
    expect((await row('lerato')).status).toBe('expired');                                    // unchanged
    expect((await campaign()).participants).toBe(5);
    expect(await balanced()).toBe(true);
  });
});
