/**
 * End-to-end tests through the real HTTP API, real PostgreSQL + PostGIS and real Redis.
 * Database: fuo_test (wiped and re-seeded at the start). Payments: mock gateway. SMS: captured.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { setup, T, place, driverSeed, hotspot } from './helpers.js';
import { sweep } from '../src/modules/dispatch/service.js';
import { deliverQueued } from '../src/modules/notifications/worker.js';
import { MockGateway } from '../src/providers/payments.js';
import { owed } from '../src/modules/payments/ledger.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ amahle: '+27825550101', kagiso: '+27715550132', priya: '+27835550177',
    thabo: '+27795550111', sipho: '+27615550133', naledi: '+27745550122', kabelo: '+27655550193', lerato: '+27765550166' })) {
    const r = await t.otpLogin(phone);
    tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  for (const s of ['admin', 'control', 'analyst']) tok[s] = (await t.staffLogin(`${s}@fuo.test`)).accessToken;
});
afterAll(async () => { await t?.close(); });

describe('sign-in and access control', () => {
  it('OTP: wrong code is counted, codes are rate-limited per phone', async () => {
    const a = await t.call('POST', '/v1/auth/otp/request', null, { phone: '060 555 0190' });
    expect(a.status).toBe(200);
    const bad = await t.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode === '000000' ? '111111' : '000000' });
    expect(bad.body.error.code).toBe('otp_wrong');
    expect(bad.body.error.message).toContain('4 tries left');
    expect((await t.db.query('SELECT attempts FROM otp_challenges WHERE id = $1', [a.body.challengeId])).rows[0].attempts).toBe(1);
    const ok = await t.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode });
    expect(ok.status).toBe(200);
    expect((await t.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode })).body.error.code).toBe('otp_invalid'); // single use
    await t.call('POST', '/v1/auth/otp/request', null, { phone: '0605550190' });
    await t.call('POST', '/v1/auth/otp/request', null, { phone: '+27605550190' });
    expect((await t.call('POST', '/v1/auth/otp/request', null, { phone: '0605550190' })).status).toBe(429);
    expect(t.sms.sent.find((s) => s.to === '+27605550190')!.body).toMatch(/Your FUO code is \d{6}/);
  });

  it('new phone number creates an account; sign-up as driver starts as pending', async () => {
    const r = await t.otpLogin('+27825550999', { fullName: 'New Driver', signUpAs: 'driver' });
    expect(r.isNew).toBe(true);
    expect(r.roles).toEqual(['driver', 'rider']);
    const me = await t.call('GET', '/v1/driver/me', r.accessToken);
    expect(me.body.approval_status).toBe('pending');
    expect(me.body.readiness.missing).toEqual(expect.arrayContaining(['awaiting_fuo_approval', 'no_vehicle', 'document_licence_missing']));
  });

  it('roles are enforced by the server (prototype gap: any user could open #admin)', async () => {
    expect((await t.call('GET', '/v1/admin/users')).status).toBe(401);
    expect((await t.call('GET', '/v1/admin/users', tok.amahle)).status).toBe(403);
    expect((await t.call('GET', '/v1/control/incidents', tok.thabo)).status).toBe(403);
    expect((await t.call('GET', '/v1/driver/me', tok.kagiso)).status).toBe(403);
    expect((await t.call('GET', '/v1/corporate/orgs', tok.amahle)).status).toBe(403);
    expect((await t.call('GET', '/v1/admin/users', tok.admin)).status).toBe(200);
    expect((await t.call('GET', '/v1/control/incidents', tok.control)).status).toBe(200);
    expect((await t.call('GET', '/v1/admin/users', 'forged.token.value')).status).toBe(401);
  });

  it('staff password lockout is on the server (prototype: client-side only)', async () => {
    for (let i = 0; i < 5; i++) expect((await t.call('POST', '/v1/auth/password/login', null, { email: 'corporate@fuo.test', password: 'wrong' })).status).toBe(401);
    const r = await t.call('POST', '/v1/auth/password/login', null, { email: 'corporate@fuo.test', password: 'Test#Pass-1234' });
    expect(r.status).toBe(429);
    await t.db.query(`UPDATE credentials SET failed_attempts = 0, locked_until = NULL`);
    expect((await t.call('POST', '/v1/auth/password/login', null, { email: 'nobody@fuo.test', password: 'x' })).body.error.message).toBe('Email or password is incorrect');
  });

  it('refresh tokens rotate; re-using an old one signs out the whole family', async () => {
    const s = await t.otpLogin('+27725550144');   // Zanele (staff sign-in is rate-limited to 10/min per IP)
    const r1 = await t.call('POST', '/v1/auth/refresh', null, { refreshToken: s.refreshToken });
    expect(r1.status).toBe(200);
    const r2 = await t.call('POST', '/v1/auth/refresh', null, { refreshToken: r1.body.refreshToken });   // the new token is used, so the old one is spent
    expect(r2.status).toBe(200);
    expect((await t.call('POST', '/v1/auth/refresh', null, { refreshToken: s.refreshToken })).status).toBe(401);   // reuse
    expect((await t.call('POST', '/v1/auth/refresh', null, { refreshToken: r2.body.refreshToken })).status).toBe(401); // family revoked
    expect((await t.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'auth.refresh_reuse_detected'`)).rows[0].n).toBe(2); // both attempts with revoked tokens are logged
  });
});

describe('a full ride: quote → dispatch → PIN → GPS → complete → 20% / 80% payment', () => {
  let quote: any, trip: any, pin: string;

  it('driver with missing documents cannot go online', async () => {
    const r = await t.call('POST', '/v1/driver/online', tok.lerato, at('d5'));
    expect(r.status).toBe(400);
    expect(r.body.error.details).toEqual(expect.arrayContaining(['awaiting_fuo_approval', 'document_pdp_pending']));
  });

  it('rider adds a card token and a trusted contact; driver goes online', async () => {
    expect((await t.call('POST', '/v1/me/payment-methods', tok.amahle, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 })).status).toBe(200);
    expect((await t.call('POST', '/v1/me/contacts', tok.amahle, { name: 'Thandi Zulu (Mom)', phone: '083 555 0312' })).status).toBe(200);
    expect((await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'))).body).toEqual({ online: true });
  });

  it('quote shows every line and the commission split', async () => {
    const r = await t.call('POST', '/v1/quotes', tok.amahle, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')], options: { waitUntilInside: true } });
    expect(r.status).toBe(200);
    quote = r.body;
    expect(quote.commission.platformFeeBps).toBe(2000);
    expect(quote.totalCents).toBe(quote.fareCents + 1000);
    expect(quote.lines.reduce((s: number, l: any) => s + l.cents, 0)).toBe(quote.totalCents);
    expect(quote.fareCents % 50).toBe(0);
    expect(quote.routing).toBe('straight');
  });

  it('booking offers the trip to the nearest eligible driver', async () => {
    const r = await t.call('POST', '/v1/trips', tok.amahle, { quoteId: quote.quoteId });
    expect(r.status).toBe(200);
    trip = r.body;
    expect(trip.status).toBe('offered');
    const offer = await t.call('GET', '/v1/driver/offer', tok.thabo);
    expect(offer.body.trip_id).toBe(trip.id);
    expect(offer.body.platform_fee_bps).toBe(2000);
    expect(t.events.some((e) => e.channel === `user:${ids.thabo}` && e.event.type === 'offer')).toBe(true);
    expect((await t.call('POST', '/v1/trips', tok.amahle, { quoteId: quote.quoteId })).body.error.code).toBe('quote_used');
  });

  it('accepting creates a PIN that only the rider can see', async () => {
    const offer = await t.call('GET', '/v1/driver/offer', tok.thabo);
    expect((await t.call('POST', `/v1/offers/${offer.body.id}/accept`, tok.thabo)).body.status).toBe('accepted');
    const asRider = await t.call('GET', `/v1/trips/${trip.id}`, tok.amahle);
    pin = asRider.body.pin;
    expect(pin).toMatch(/^\d{4}$/);
    expect(asRider.body.driver.plate).toBe('HX 42 KL GP');
    const asDriver = await t.call('GET', `/v1/trips/${trip.id}`, tok.thabo);
    expect(asDriver.body.pin).toBeUndefined();
    expect(asDriver.body.dropoff.lat).toBeUndefined();          // destination hidden until the PIN
    expect((await t.call('GET', `/v1/trips/${trip.id}`, tok.kagiso)).status).toBe(403); // strangers see nothing
  });

  it('illegal moves are refused', async () => {
    expect((await t.call('POST', `/v1/trips/${trip.id}/complete`, tok.thabo, {})).status).toBe(409);
    expect((await t.call('POST', `/v1/trips/${trip.id}/arrived`, tok.sipho)).status).toBe(403);
  });

  it('wrong PIN is refused and counted; right PIN starts the trip', async () => {
    await t.call('POST', '/v1/driver/location', tok.thabo, place('sandton'));   // the driver drives to the pickup ("arrived" checks the GPS)
    expect((await t.call('POST', `/v1/trips/${trip.id}/arrived`, tok.thabo)).body.status).toBe('arrived');
    const wrong = pin === '1111' ? '2222' : '1111';
    expect((await t.call('POST', `/v1/trips/${trip.id}/start`, tok.thabo, { pin: wrong })).body.error.code).toBe('pin_wrong');
    expect((await t.db.query('SELECT attempts FROM pins WHERE trip_id = $1', [trip.id])).rows[0].attempts).toBe(1);
    const r = await t.call('POST', `/v1/trips/${trip.id}/start`, tok.thabo, { pin });
    expect(r.body.status).toBe('in_progress');
    expect(r.body.dropoff.address).toBe('Rosebank Mall');
  });

  it('GPS fixes are stored and pushed to the rider', async () => {
    const a = place('sandton'), b = place('rosebank');
    for (let i = 1; i <= 3; i++) {
      const p = { lat: a.lat + ((b.lat - a.lat) * i) / 4, lng: a.lng + ((b.lng - a.lng) * i) / 4, heading: 200, speedKmh: 42 };
      expect((await t.call('POST', '/v1/driver/location', tok.thabo, p)).body.trip).toBe(trip.id);
    }
    // the 3 fixes on the way, and the one at the pickup before "arrived"
    expect((await t.db.query('SELECT count(*)::int AS n FROM trip_routes WHERE trip_id = $1', [trip.id])).rows[0].n).toBe(4);
    expect(t.events.filter((e) => e.channel === `user:${ids.amahle}` && e.event.type === 'driver_location')).toHaveLength(4);
  });

  it('completing charges the card once and splits the money exactly', async () => {
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver reaches the drop-off ("complete" checks the GPS)
    const r = await t.call('POST', `/v1/trips/${trip.id}/complete`, tok.thabo, { waitedUntilInside: true });
    expect(r.body.payment.status).toBe('succeeded');
    const fare = quote.fareCents, total = fare + 1000;
    const driverShare = Math.floor((fare * 8000 + 5000) / 10000);
    expect(await owed(t.db, `driver_payable:${ids.thabo}`)).toBe(driverShare + 1000);    // 80% + 100% of waiting fee
    const fin = (await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body;
    expect(fin.platformRevenueCents).toBe(fare - driverShare);                           // 20%
    expect(fin.gatewayFeesCents).toBe(MockGateway.fee(total));                           // paid by FUO
    expect(fin.ledgerBalanced).toBe(true);
    const { chargeTrip } = await import('../src/modules/payments/service.js');
    expect((await chargeTrip(t.ctx, trip.id)).duplicate).toBe(true);                     // idempotent: no double charge
    expect((await t.db.query(`SELECT count(*)::int AS n FROM payment_intents WHERE trip_id = $1`, [trip.id])).rows[0].n).toBe(1);
  });

  it('receipt discloses the platform fee and the driver share', async () => {
    const r = await t.call('GET', `/v1/me/receipts/${trip.id}`, tok.amahle);
    expect(r.body.number).toMatch(/^FUO-\d{4}-\d{6}$/);
    expect(r.body.data.breakdown.platformFeeBps).toBe(2000);
    expect(r.body.data.breakdown.note).toContain('FUO keeps 20% of the fare');
    expect(r.body.data.breakdown.note).toContain('Card fees are paid by FUO');
    expect(r.body.data.breakdown.platformFeeCents + r.body.data.breakdown.driverTotalCents).toBe(r.body.data.totalCents);
  });

  it('tips go 100% to the driver; ratings update the average', async () => {
    const before = await owed(t.db, `driver_payable:${ids.thabo}`);
    expect((await t.call('POST', `/v1/trips/${trip.id}/tip`, tok.amahle, { cents: 2000 })).body.toDriverCents).toBe(2000);
    expect(await owed(t.db, `driver_payable:${ids.thabo}`)).toBe(before + 2000);
    expect((await t.call('POST', `/v1/trips/${trip.id}/tip`, tok.amahle, { cents: 2000 })).status).toBe(409);
    expect((await t.call('POST', `/v1/trips/${trip.id}/rating`, tok.amahle, { stars: 5, tags: ['Safe driving'] })).status).toBe(200);
    expect((await t.call('POST', `/v1/trips/${trip.id}/rating`, tok.amahle, { stars: 1 })).status).toBe(409);
  });

  it('a refund is shared by FUO and the driver in the same proportion', async () => {
    const pi = (await t.db.query('SELECT id FROM payment_intents WHERE trip_id = $1', [trip.id])).rows[0].id;
    const r = await t.call('POST', `/v1/admin/payments/${pi}/refund`, tok.admin, { cents: 1000, reason: 'Route complaint' });
    expect(r.body.status).toBe('succeeded');
    expect(r.body.platformPartCents + r.body.driverPartCents).toBe(1000);
    expect((await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced).toBe(true);
    expect((await t.call('POST', `/v1/admin/payments/${pi}/refund`, tok.amahle, { cents: 1, reason: 'abc' })).status).toBe(403);
  });

  it('payouts wait for the clearing period and a verified bank account; then they pay out what the driver is owed', async () => {
    const owedNow = await owed(t.db, `driver_payable:${ids.thabo}`);
    let e = (await t.call('GET', '/v1/driver/earnings', tok.thabo)).body;
    expect(e.stages.confirmedCents).toBe(owedNow);           // still clearing (48 hours by default)
    expect(e.stages.availableCents).toBe(0);
    expect((await t.call('POST', '/v1/admin/payouts/run', tok.admin, { minCents: 100 })).body.find((p: any) => p.driver_id === ids.thabo)).toBeUndefined();
    await t.db.query(`UPDATE platform_settings SET value = '0' WHERE key = 'earnings_clear_hours'`);
    e = (await t.call('GET', '/v1/driver/earnings', tok.thabo)).body;
    expect(e.stages.availableCents).toBe(owedNow);
    expect(e.payoutReady).toMatchObject({ bankOnFile: false, bankVerified: false });
    await t.call('PUT', '/v1/driver/bank-account', tok.thabo, { accountHolder: 'T Mokoena', bankName: 'Capitec', branchCode: '470010', accountType: 'savings', accountNumber: '1234567890' });
    expect((await t.call('POST', `/v1/admin/drivers/${ids.thabo}/bank-account/verify`, tok.admin, { verifyRef: 'AVS-OK-1' })).body.error.code).toBe('step_up_required');
    expect((await t.call('POST', `/v1/admin/drivers/${ids.thabo}/bank-account/verify`, tok.admin, { verifyRef: 'AVS-OK-1' }, await t.stepUp(tok.admin, 'bank_account'))).body.verified).toBe(true);
    const run = await t.call('POST', '/v1/admin/payouts/run', tok.admin, { minCents: 100 });
    const mine = run.body.find((p: any) => p.driver_id === ids.thabo);
    expect(mine.amount_cents).toBe(await owed(t.db, `driver_payable:${ids.thabo}`));
    expect((await t.call('GET', '/v1/driver/earnings', tok.thabo)).body.stages).toMatchObject({ availableCents: 0, processingCents: owedNow });
    await t.call('POST', `/v1/admin/payouts/${mine.id}/paid`, tok.admin, { providerRef: 'EFT-0001' });
    expect(await owed(t.db, `driver_payable:${ids.thabo}`)).toBe(0);
    expect((await t.call('GET', '/v1/driver/earnings', tok.thabo)).body.stages).toMatchObject({ processingCents: 0, completedCents: owedNow });
    const adj = await t.call('POST', `/v1/admin/drivers/${ids.thabo}/adjustments`, tok.admin, { cents: 2500, reason: 'Airport queue bonus' });
    expect(adj.body.cents).toBe(2500);
    const e2 = (await t.call('GET', '/v1/driver/earnings', tok.thabo)).body;
    expect(e2.adjustments[0]).toMatchObject({ kind: 'driver_adjustment', memo: 'Airport queue bonus', cents: 2500 });
    expect((await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced).toBe(true);
    await t.call('POST', `/v1/admin/drivers/${ids.thabo}/adjustments`, tok.admin, { cents: -2500, reason: 'Reverse test bonus' });
  });
});

describe('dispatch rules', () => {
  it('declined → next driver; unanswered offers expire; keeps searching, then "no driver" after 3 min', async () => {
    await t.call('POST', '/v1/driver/online', tok.sipho, at('d3'));
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));
    const q = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'saver', stops: [place('rosebank'), place('braam')] });
    await t.call('POST', '/v1/me/payment-methods', tok.kagiso, { token: 'tok_mc', brand: 'Mastercard', last4: '5454', expMonth: 1, expYear: 2030 });
    const trip = (await t.call('POST', '/v1/trips', tok.kagiso, { quoteId: q.body.quoteId })).body;
    expect(trip.status).toBe('offered');
    const first = (await t.db.query(`SELECT * FROM trip_offers WHERE trip_id = $1 AND status = 'pending'`, [trip.id])).rows[0];
    const firstTok = first.driver_id === ids.thabo ? tok.thabo : tok.sipho;
    expect((await t.call('POST', `/v1/offers/${first.id}/decline`, firstTok)).body.status).toBe('declined');
    const second = (await t.db.query(`SELECT * FROM trip_offers WHERE trip_id = $1 AND status = 'pending'`, [trip.id])).rows[0];
    expect(second.driver_id).not.toBe(first.driver_id);
    t.clock.t += 20_000;                                          // nobody answers for 20 s
    await sweep(t.ctx);
    expect((await t.db.query('SELECT status FROM trip_offers WHERE id = $1', [second.id])).rows[0].status).toBe('expired');
    await sweep(t.ctx);
    expect((await t.call('GET', `/v1/trips/${trip.id}`, tok.kagiso)).body.status).toBe('requested');   // still searching
    t.clock.t += 200_000;                                         // past SEARCH_TIMEOUT_S (180 s)
    await sweep(t.ctx);
    expect((await t.call('GET', `/v1/trips/${trip.id}`, tok.kagiso)).body.status).toBe('no_driver');
    t.clock.t = Date.now();
  });

  it('women-only: men cannot request it; the offer goes only to a woman driver', async () => {
    const qm = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'economy', stops: [place('melrose'), place('sandton')], options: { womenOnly: true } });
    expect((await t.call('POST', '/v1/trips', tok.kagiso, { quoteId: qm.body.quoteId })).body.error.code).toBe('women_only');
    await t.call('POST', '/v1/driver/online', tok.kabelo, at('d9'));
    await t.call('POST', '/v1/driver/online', tok.naledi, at('d2'));
    const nearKabelo = { ...at('d9'), address: 'Near Kabelo' };
    const q = await t.call('POST', '/v1/quotes', tok.amahle, { rideClass: 'economy', stops: [nearKabelo, place('sandton')], options: { womenOnly: true } });
    const trip = (await t.call('POST', '/v1/trips', tok.amahle, { quoteId: q.body.quoteId })).body;
    const offer = (await t.db.query(`SELECT driver_id FROM trip_offers WHERE trip_id = $1`, [trip.id])).rows;
    expect(offer.map((o) => o.driver_id)).toEqual([ids.naledi]);   // not Kabelo, although he is closer
    expect((await t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.amahle, { reason: 'test' })).body.status).toBe('cancelled');
    expect((await t.db.query(`SELECT count(*)::int AS n FROM trip_offers WHERE trip_id = $1 AND status = 'pending'`, [trip.id])).rows[0].n).toBe(0);
  });

  it('company policy is checked when booking on a company account', async () => {
    const org = (await t.call('GET', '/v1/me/orgs', tok.amahle)).body[0];
    expect(org.name).toContain('Acme');
    const q = await t.call('POST', '/v1/quotes', tok.amahle, { rideClass: 'saver', stops: [place('sandton'), place('melrose')] });
    expect((await t.call('POST', '/v1/trips', tok.amahle, { quoteId: q.body.quoteId, orgId: org.id })).body.error.code).toBe('policy_class');
  });
});

describe('safety', () => {
  it('reversed PIN starts the trip normally but silently alerts the control room', async () => {
    await t.call('POST', '/v1/me/payment-methods', tok.priya, { token: 'tok_p', brand: 'Visa', last4: '1111', expMonth: 3, expYear: 2031 });
    await t.call('POST', '/v1/driver/offline', tok.sipho);
    await t.call('POST', '/v1/driver/location', tok.thabo, place('melrose'));
    const q = await t.call('POST', '/v1/quotes', tok.priya, { rideClass: 'saver', stops: [place('melrose'), place('maboneng')] });
    const trip = (await t.call('POST', '/v1/trips', tok.priya, { quoteId: q.body.quoteId })).body;
    const offer = (await t.call('GET', '/v1/driver/offer', tok.thabo)).body;
    await t.call('POST', `/v1/offers/${offer.id}/accept`, tok.thabo);
    const pin = (await t.call('GET', `/v1/trips/${trip.id}`, tok.priya)).body.pin;
    await t.call('POST', `/v1/trips/${trip.id}/arrived`, tok.thabo);
    const evBefore = t.events.length;
    const r = await t.call('POST', `/v1/trips/${trip.id}/start`, tok.thabo, { pin: [...pin].reverse().join(''), location: place('melrose') });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('in_progress');                       // looks completely normal
    const inc = (await t.db.query(`SELECT * FROM incidents WHERE trip_id = $1`, [trip.id])).rows[0];
    expect(inc).toMatchObject({ kind: 'duress', silent: true, severity: 5 });
    const newEvents = t.events.slice(evBefore);
    expect(newEvents.some((e) => e.channel === 'control-room' && e.event.kind === 'duress')).toBe(true);
    expect(newEvents.some((e) => e.channel === `user:${ids.thabo}` && /incident|dispatch/.test(e.event.type))).toBe(false);
    expect((await t.call('GET', '/v1/control/incidents', tok.control)).body.some((i: any) => i.id === inc.id)).toBe(true);
    await t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.control, { reason: 'Duress response' });
  });

  it('SOS is saved before it returns, sends the nearest unit and texts the trusted contact', async () => {
    const work = place('work');
    const r = await t.call('POST', '/v1/safety/sos', tok.amahle, { location: work, clientRef: 'sos-abc-123' });
    expect(r.status).toBe(200);
    expect(r.body.ref).toMatch(/^INC-\d+$/);
    expect(r.body.status).toBe('dispatched');
    expect(r.body.unit.unit).toBe('P-23');                           // nearest patrol in the prototype seed
    const again = await t.call('POST', '/v1/safety/sos', tok.amahle, { location: work, clientRef: 'sos-abc-123' });
    expect(again.body.ref).toBe(r.body.ref);                         // retry from a weak signal: same incident
    expect(again.body.duplicate).toBe(true);
    const n = (await t.db.query(`SELECT * FROM notifications WHERE template = 'sos_contact'`)).rows;
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ recipient: '+27835550312', priority: 1, status: 'queued' });
    await deliverQueued(t.ctx);
    expect(t.sms.sent.find((m: any) => m.body.includes('FUO SAFETY: Amahle Zulu triggered an emergency alert'))?.to).toBe('+27835550312');
    expect((await t.call('POST', `/v1/control/incidents/${r.body.incidentId}/resolve`, tok.control, {})).body.error.code).toBe('note_required');
    expect((await t.call('POST', `/v1/control/incidents/${r.body.incidentId}/resolve`, tok.control, { note: 'Patrol on scene, rider safe' })).body.status).toBe('resolved');
    expect((await t.call('GET', '/v1/control/units', tok.control)).body.find((u: any) => u.callsign === 'P-23').status).toBe('available');
  });

  it('safe places: nearest police station first', async () => {
    const r = await t.call('GET', `/v1/safety/safe-places?lat=${place('sandton').lat}&lng=${place('sandton').lng}`, tok.amahle);
    const d = r.body.map((x: any) => Number(x.distance_m));
    expect(d).toEqual([...d].sort((a, b) => a - b));
    expect(d[0]).toBeLessThan(1500);
    expect(r.body.slice(0, 2).map((x: any) => x.name)).toEqual(expect.arrayContaining(['Sandton SAPS', 'Engen 24h, Grayston Dr']));
  });

  it('hotspots: red inside, amber within 1.5 km, green elsewhere', async () => {
    const h = hotspot('h2');
    const z = (p: { lat: number; lng: number }) => t.call('GET', `/v1/safety/zone?lat=${p.lat}&lng=${p.lng}`, tok.amahle).then((r) => r.body.zone);
    expect(await z(h)).toBe('red');
    expect(await z({ lat: h.lat + (h.radiusM + 800) / 111320, lng: h.lng })).toBe('amber');
    expect(await z(place('sandton'))).toBe('green');
    const q = await t.call('POST', '/v1/quotes', tok.amahle, { rideClass: 'saver', stops: [place('rosebank'), place('braam')] });
    expect(q.body.safety.routeCrossesHotspots).toContain('Smash-and-grab reports');
  });

  it('hotspot changes need a second person to publish', async () => {
    const v = (await t.call('POST', '/v1/admin/zones/versions', tok.analyst, { notes: 'New report cluster' })).body;
    const s = place('sandton');
    expect((await t.call('PUT', `/v1/admin/zones/versions/${v.id}/zones`, tok.analyst, { key: 'h3', label: 'Test cluster', circle: { center: s, radiusM: 400 } })).status).toBe(200);
    expect((await t.call('POST', `/v1/admin/zones/versions/${v.id}/publish`, tok.analyst)).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/zones/versions/${v.id}/publish`, tok.admin)).status).toBe(200);
    expect((await t.call('GET', `/v1/safety/zone?lat=${s.lat}&lng=${s.lng}`, tok.amahle)).body.zone).toBe('red');
    expect((await t.call('GET', '/v1/safety/zones', tok.amahle)).body).toHaveLength(3);
  });
});

describe('commission setting and wallet', () => {
  it('changing the fee is audited and affects new quotes only', async () => {
    const old = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'economy', stops: [place('sandton'), place('melrose')] });
    expect((await t.call('PUT', '/v1/admin/settings/platform-fee', tok.amahle, { platformFeeBps: 0, reason: 'nope' })).status).toBe(403);
    const noCode = await t.call('PUT', '/v1/admin/settings/platform-fee', tok.admin, { platformFeeBps: 1500, reason: 'Launch promotion' });
    expect([noCode.status, noCode.body.error.code]).toEqual([403, 'step_up_required']);                     // needs a fresh SMS code
    const h = await t.stepUp(tok.admin, 'commission');
    expect((await t.call('PUT', '/v1/admin/settings/platform-fee', tok.admin, { platformFeeBps: 1500, reason: 'Launch promotion' }, h)).status).toBe(200);
    expect((await t.call('PUT', '/v1/admin/settings/platform-fee', tok.admin, { platformFeeBps: 1400, reason: 'Reuse the token' }, h)).status).toBe(403);   // one use only
    const fresh = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'economy', stops: [place('sandton'), place('melrose')] });
    expect(fresh.body.commission.platformFeeBps).toBe(1500);
    expect((await t.db.query('SELECT platform_fee_bps FROM quotes WHERE id = $1', [old.body.quoteId])).rows[0].platform_fee_bps).toBe(2000);
    const a = (await t.call('GET', '/v1/admin/audit?entity=platform_settings', tok.admin)).body[0];
    expect(a.data).toMatchObject({ from: 2000, to: 1500, reason: 'Launch promotion' });
    await t.call('PUT', '/v1/admin/settings/platform-fee', tok.admin, { platformFeeBps: 2000, reason: 'Back to standard' }, await t.stepUp(tok.admin, 'commission'));
  });

  it('wallet top-up is idempotent and wallet trips need enough balance', async () => {
    const a = await t.call('POST', '/v1/me/wallet/top-up', tok.kagiso, { cents: 5000, idempotencyKey: 'topup-0001' });
    expect(a.body.balanceCents).toBe(5000);
    const b = await t.call('POST', '/v1/me/wallet/top-up', tok.kagiso, { cents: 5000, idempotencyKey: 'topup-0001' });
    expect(b.body).toMatchObject({ duplicate: true, balanceCents: 5000 });
    const q = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'business', stops: [place('sandton'), place('airport')] });
    expect((await t.call('POST', '/v1/trips', tok.kagiso, { quoteId: q.body.quoteId, useWallet: true })).body.error.code).toBe('insufficient_wallet_balance');
  });

  it('every ledger journal balances', async () => {
    const bad = await t.db.query('SELECT journal_id, sum(amount_cents) FROM ledger_entries GROUP BY journal_id HAVING sum(amount_cents) <> 0');
    expect(bad.rows).toHaveLength(0);
    await expect(t.db.query('UPDATE ledger_entries SET amount_cents = 1')).rejects.toThrow(/append-only/);
  });
});

describe('real-time WebSocket', () => {
  it('authenticates, then delivers events for that user only', async () => {
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (t.app.server.address() as any).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`);
    const msgs: any[] = [];
    await new Promise((res) => ws.on('open', res));
    ws.on('message', (m) => msgs.push(JSON.parse(m.toString())));
    ws.send(JSON.stringify({ type: 'auth', token: tok.amahle }));
    await new Promise((r) => setTimeout(r, 200));
    expect(msgs[0]).toMatchObject({ type: 'ready' });
    await t.ctx.publish(`user:${ids.kagiso}`, { type: 'secret' });
    await t.ctx.publish(`user:${ids.amahle}`, { type: 'trip_status', status: 'accepted' });
    await new Promise((r) => setTimeout(r, 200));
    expect(msgs.map((m) => m.type)).toEqual(['ready', 'trip_status']);
    ws.close();
    const bad = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`);
    const code = await new Promise((res) => { bad.on('open', () => bad.send(JSON.stringify({ type: 'auth', token: 'x' }))); bad.on('close', (c) => res(c)); });
    expect(code).toBe(4401);
  });
});
