/**
 * FUO Getaway: pricing rules (pure) and the whole booking flow against real PostgreSQL + Redis:
 * plan → quote → book → split → pay by link → driver accepts → confirmed → changes → expenses → start → complete,
 * plus driver double-booking protection, replacement drivers and cancellation refunds.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';
import { quote, compare, DEFAULT_GETAWAY_RULES as R, allocateByWeights, refundBps, eligibleCategories, nightsBetween } from '../src/modules/getaway/pricing.js';
import { getawayTick } from '../src/modules/getaway/service.js';

const DAY = 86400000;
const base = { category: 'exec_shuttle', outboundKm: 600, returnKm: 600, departAt: new Date('2027-03-05T07:00:00+02:00'), returnAt: new Date('2027-03-12T09:00:00+02:00'),
  accommodation: 'included' as const, childSeats: 0 };

describe('Getaway pricing rules', () => {
  it('counts nights by calendar date in South Africa', () => {
    expect(nightsBetween(base.departAt, base.returnAt)).toBe(7);
    expect(nightsBetween(new Date('2027-03-05T23:30:00+02:00'), new Date('2027-03-06T00:30:00+02:00'))).toBe(1);
  });
  it('A · dedicated chauffeur: R7/km incl. local driving, R700 every day, R700 every night', () => {
    const q = quote('dedicated', base, R, 2000);
    expect(q.nights).toBe(7); expect(q.days).toBe(8);
    expect(q.km).toMatchObject({ outbound: 600, return: 600, empty: 0, local: 6 * 60 });        // 8 days − 2 travel days = 6 holiday days × 60 km
    expect(q.serviceDays).toBe(8); expect(q.accommodationNights).toBe(7);
    const line = (k: string) => q.lines.find((l) => l.key === k)?.cents ?? 0;
    expect(line('km_outbound')).toBe(600 * 700); expect(line('km_local')).toBe(360 * 700);
    expect(line('service_days')).toBe(8 * 70000); expect(line('accommodation')).toBe(7 * 70000);
    expect(q.totalCents).toBe(q.lines.reduce((s, l) => s + l.cents, 0));
    // Driver: 80% of km + service days, 100% of the accommodation allowance and the tolls/parking they pay.
    expect(q.driver.payoutCents).toBe(q.driver.commissionableCents - q.driver.platformFeeCents + q.driver.allowanceCents + q.driver.reimbursedCents);
    expect(q.driver.platformFeeCents).toBe(Math.floor((q.driver.commissionableCents * 2000 + 5000) / 10000));
    expect(q.vatCents).toBe(Math.round(q.totalCents * 15 / 115));
  });
  it('B · stay, park & return: service days only when driving, standby disclosed for idle days', () => {
    const q = quote('stay_park', base, R, 2000);
    expect(q.serviceDays).toBe(2); expect(q.standbyDays).toBe(6); expect(q.accommodationNights).toBe(7);
    expect(q.km.local).toBe(0);
    expect(q.notes.join(' ')).toMatch(/Standby fee/);
  });
  it('C · drop off & collect: four journeys charged (two empty), no allowance while the customer is on holiday', () => {
    const q = quote('drop_collect', base, R, 2000);
    expect(q.km).toMatchObject({ outbound: 600, return: 600, empty: 1200, total: 2400 + 0 });
    expect(q.serviceDays).toBe(4);                 // 1 200 km drop round trip = 2 days, same for collection
    expect(q.accommodationNights).toBe(2);         // one overnight stop on each round trip
  });
  it('D · one-way: repositioning charged, nothing after', () => {
    const q = quote('one_way', { ...base, returnAt: null }, R, 2000);
    expect(q.km).toMatchObject({ outbound: 600, return: 0, empty: 600 });
    expect(q.serviceDays).toBe(2); expect(q.accommodationNights).toBe(1);
  });
  it('customer-provided accommodation removes the nightly charge at the destination only', () => {
    const far = { ...base, outboundKm: 1400, returnKm: 1400 };    // Cape Town: one night on the road each way
    const inc = quote('dedicated', far, R, 2000), own = quote('dedicated', { ...far, accommodation: 'customer' }, R, 2000);
    expect(inc.accommodationNights).toBe(7);
    expect(own.accommodationNights).toBe(2);
    expect(inc.totalCents - own.totalCents).toBe(5 * 70000);
  });
  it('compares all four arrangements and flags drop & collect when the holiday is too short', () => {
    const short = { ...base, outboundKm: 1400, returnKm: 1400, returnAt: new Date('2027-03-07T09:00:00+02:00') };
    const all = compare(short, R, 2000);
    expect(all.map((a) => a.letter)).toEqual(['A', 'B', 'C', 'D']);
    expect(all.find((a) => a.arrangement === 'drop_collect')!.available).toBe(false);
  });
  it('filters vehicles by passengers and luggage, shuttle categories only', () => {
    const e = eligibleCategories(9, 8);
    expect(e.filter((c) => c.fits).map((c) => c.key)).toEqual(['exec_shuttle']);
    expect(e.map((c) => c.key)).toEqual(['bakkie_4x4', 'suv_4x4', 'exec_shuttle', 'vip_vclass']);
  });
  it('splits money exactly, and refunds by the cancellation scale', () => {
    expect(allocateByWeights(100001, [2, 1, 1])).toEqual([50001, 25000, 25000]);
    expect(allocateByWeights(1000, [1, 1, 1]).reduce((a, b) => a + b)).toBe(1000);
    expect(refundBps(R, 10)).toBe(10000); expect(refundBps(R, 3)).toBe(7500); expect(refundBps(R, 1)).toBe(5000); expect(refundBps(R, -1)).toBe(0);
  });
});

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const JHB = { lat: -26.1076, lng: 28.0567, address: 'Sandton City, Johannesburg' };
const DBN = { lat: -29.7232, lng: 31.0846, address: 'Umhlanga Rocks, Durban' };
const iso = (ms: number) => new Date(ms).toISOString();
const plan = (daysAhead: number, nights: number, extra: Record<string, unknown> = {}) => ({
  pickup: JHB, destination: DBN, stops: [{ lat: -27.6, lng: 30.0, address: 'Harrismith stopover' }],
  departAt: iso(t.clock.t + daysAhead * DAY), returnAt: iso(t.clock.t + (daysAhead + nights) * DAY),
  adults: 7, children: 2, bags: 9, childSeats: 1, specialLuggage: 'Two surfboards', instructions: 'Please stop every 2 hours for the children', ...extra });

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ amahle: '+27825550101', priya: '+27835550177', bongani: '+27725550213', mpho: '+27795550224', johan: '+27825550221' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.amahle, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/me/payment-methods', tok.priya, { token: 'tok_amex_0005', brand: 'Amex', last4: '0005', expMonth: 5, expYear: 2030 });
}, 60000);
afterAll(async () => { await t?.close(); });

describe('FUO Getaway booking flow', () => {
  let id = '', id2 = '';
  const people: Record<string, any> = {};

  it('lists only the four shuttle categories', async () => {
    const r = await t.call('GET', '/v1/getaway/catalogue');
    expect(r.status).toBe(200);
    expect(r.body.vehicles.map((v: any) => v.key)).toEqual(['bakkie_4x4', 'suv_4x4', 'exec_shuttle', 'vip_vclass']);
    expect(r.body.rules).toMatchObject({ perKmCents: 700, accommodationNightCents: 70000, serviceDayCents: 70000, minLeadDays: 5 });
  });

  it('refuses bookings less than 5 days before departure', async () => {
    const r = await t.call('POST', '/v1/getaway/quote', tok.amahle, plan(3, 4));
    expect(r.status).toBe(400); expect(r.body.error.code).toBe('too_soon');
  });

  it('quotes: road distance, nights, vehicles that fit 9 people and 9 bags, all four arrangements', async () => {
    const r = await t.call('POST', '/v1/getaway/quote', tok.amahle, plan(10, 6));
    expect(r.status).toBe(200);
    expect(r.body.distance.outboundKm).toBeGreaterThan(r.body.distance.returnKm);   // the stopover adds distance
    expect(r.body.nights).toBe(6);
    expect(r.body.vehicles.filter((v: any) => v.fits).map((v: any) => v.key)).toEqual(['exec_shuttle']);
    expect(r.body.vehicles.find((v: any) => v.key === 'vip_vclass').reason).toMatch(/Seats 7/);
    expect(r.body.arrangements).toHaveLength(4);
    const [a, b] = r.body.arrangements;
    expect(a.totalCents).toBeGreaterThan(b.totalCents);
  });

  it('requires sensible chauffeur hours (no 24-hour service)', async () => {
    const r = await t.call('POST', '/v1/getaway/bookings', tok.amahle, { ...plan(10, 6), category: 'exec_shuttle', arrangement: 'dedicated', serviceHours: { start: '06:00', end: '22:00' } });
    expect(r.status).toBe(400); expect(r.body.error.code).toBe('service_hours');
  });

  it('books, and offers the holiday to eligible shuttle drivers only', async () => {
    const r = await t.call('POST', '/v1/getaway/bookings', tok.amahle, { ...plan(10, 6), category: 'exec_shuttle', arrangement: 'dedicated', serviceHours: { start: '08:00', end: '18:00' } });
    expect(r.status).toBe(200);
    id = r.body.id;
    expect(r.body.status).toBe('pending');
    expect(r.body.waitingFor).toEqual(['payment', 'driver']);
    expect(r.body.offeredTo).toBe(2);                   // the two 13-seat Quantums; the 8-seat Kombi is too small
    expect(r.body.payments.people).toHaveLength(1);
    // A second holiday on overlapping dates, booked before anyone accepts.
    const r2 = await t.call('POST', '/v1/getaway/bookings', tok.priya, { ...plan(12, 3, { adults: 2, children: 0, bags: 2, childSeats: 0 }), category: 'exec_shuttle', arrangement: 'stay_park' });
    expect(r2.status).toBe(200); id2 = r2.body.id;
  });

  it('the driver sees the whole itinerary and the payout', async () => {
    const r = await t.call('GET', '/v1/driver/getaway/offers', tok.bongani);
    const o = r.body.find((x: any) => x.bookingId === id);
    expect(o).toMatchObject({ destination: DBN.address, passengers: { adults: 7, children: 2 }, luggage: { bags: 9, special: 'Two surfboards', childSeats: 1 } });
    expect(o.dailyWork.hours).toEqual({ start: '08:00', end: '18:00' });
    expect(o.earnings.totalPayoutCents).toBe(o.earnings.serviceAndKmCents - o.earnings.commissionCents + o.earnings.accommodationAllowanceCents + o.earnings.tollsAndParkingCents);
    expect(o.earnings.commissionBps).toBe(2000);
  });

  it('splits the fare equally, and by passengers', async () => {
    const eq = await t.call('PUT', `/v1/getaway/bookings/${id}/split`, tok.amahle, { mode: 'equal', others: [{ name: 'Priya Naidoo', phone: '+27835550177' }, { name: 'Lerato', phone: '0825559999', email: 'lerato@example.com' }] });
    expect(eq.status).toBe(200);
    expect(eq.body.contributors).toBe(3);
    const shares = eq.body.people.map((p: any) => Number(p.share_cents));
    expect(shares.reduce((a: number, b: number) => a + b)).toBe(eq.body.totalCents);
    expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
    const grp = await t.call('PUT', `/v1/getaway/bookings/${id}/split`, tok.amahle, { mode: 'group', organiser: { passengers: 4 },
      others: [{ name: 'Priya Naidoo', phone: '+27835550177', passengers: 2 }, { name: 'Lerato', phone: '0825559999', email: 'lerato@example.com', passengers: 3 }] });
    expect(grp.status).toBe(200);
    const [o, p, l] = grp.body.people;
    expect(Number(o.share_cents) + Number(p.share_cents) + Number(l.share_cents)).toBe(grp.body.totalCents);
    expect(Math.abs(Number(o.share_cents) - 2 * Number(p.share_cents))).toBeLessThanOrEqual(2);
    Object.assign(people, { organiser: o, priya: p, lerato: l });
    const bad = await t.call('PUT', `/v1/getaway/bookings/${id}/split`, tok.amahle, { mode: 'custom', others: [{ name: 'X', amountCents: 100 }], organiser: { amountCents: 100 } });
    expect(bad.body.error.code).toBe('bad_split');
  });

  it('invites by SMS, email, WhatsApp and QR, and the link works without signing in', async () => {
    const r = await t.call('POST', `/v1/getaway/bookings/${id}/contributors/${people.lerato.id}/invite`, tok.amahle, { channels: ['sms', 'email', 'whatsapp', 'qr'] });
    expect(r.status).toBe(200);
    expect(r.body.whatsapp).toMatch(/^https:\/\/wa\.me\/27825559999\?text=/);
    expect(r.body.qr).toBe(r.body.link);
    const sms = await t.db.query(`SELECT body FROM notifications WHERE channel = 'sms' AND recipient = '+27825559999' AND template = 'getaway_invite'`);
    expect(sms.rows[0].body).toMatch(/no app needed/);
    const tokn = r.body.link.split('/').pop();
    const pub = await t.call('GET', `/v1/getaway/pay/${tokn}`);
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ name: 'Lerato', status: 'pending', shareCents: Number(people.lerato.share_cents) });
    expect(pub.body.trip.to).toBe(DBN.address);
    people.lerato.token = tokn;
  });

  it('a contributor pays from the link; a declined card changes nothing', async () => {
    const no = await t.call('POST', `/v1/getaway/pay/${people.lerato.token}`, null, { cardToken: 'tok_fail' });
    expect(no.status).toBe(400);
    const ok = await t.call('POST', `/v1/getaway/pay/${people.lerato.token}`, null, { cardToken: 'tok_from_hosted_form' });
    expect(ok.status).toBe(200); expect(ok.body.status).toBe('paid');
    expect(await owed(t.db, `getaway_held:${id}`)).toBe(Number(people.lerato.share_cents));
    const again = await t.call('POST', `/v1/getaway/pay/${people.lerato.token}`, null, { cardToken: 'tok_from_hosted_form' });
    expect(again.status).toBe(409);
  });

  it('locks the split once someone has paid, but unpaid shares can still be adjusted', async () => {
    const lock = await t.call('PUT', `/v1/getaway/bookings/${id}/split`, tok.amahle, { mode: 'equal', others: [{ name: 'Someone' }] });
    expect(lock.status).toBe(409); expect(lock.body.error.code).toBe('allocation_locked');
    const paidAdj = await t.call('POST', `/v1/getaway/bookings/${id}/split/adjust`, tok.amahle, { shares: [{ contributorId: people.lerato.id, amountCents: 1 }, { contributorId: people.priya.id, amountCents: 1 }] });
    expect(paidAdj.body.error.code).toBe('allocation_locked');
    const sum = Number(people.organiser.share_cents) + Number(people.priya.share_cents);
    const adj = await t.call('POST', `/v1/getaway/bookings/${id}/split/adjust`, tok.amahle, { shares: [{ contributorId: people.organiser.id, amountCents: sum - 500000 }, { contributorId: people.priya.id, amountCents: 500000 }] });
    expect(adj.status).toBe(200);
    expect(adj.body.paidCents + adj.body.outstandingCents).toBe(adj.body.totalCents);
  });

  it('a driver who accepted one holiday cannot accept an overlapping one', async () => {
    const a = await t.call('POST', `/v1/driver/getaway/offers/${id}/accept`, tok.bongani);
    expect(a.status).toBe(200);
    expect(a.body.driver.name).toBe('Bongani Zwane');
    const b = await t.call('POST', `/v1/driver/getaway/offers/${id2}/accept`, tok.bongani);
    expect(b.status).toBe(409); expect(b.body.error.code).toBe('driver_busy');
    const taken = await t.call('POST', `/v1/driver/getaway/offers/${id}/accept`, tok.mpho);
    expect(taken.status).toBe(409);
  });

  it('is not confirmed until fully paid; Priya pays in the app, the organiser covers the rest', async () => {
    let d = await t.call('GET', `/v1/getaway/bookings/${id}`, tok.amahle);
    expect(d.body.status).toBe('pending'); expect(d.body.waitingFor).toEqual(['payment']);
    const p = await t.call('POST', `/v1/getaway/bookings/${id}/pay`, tok.priya);
    expect(p.status).toBe(200); expect(p.body.status).toBe('paid');
    d = await t.call('GET', `/v1/getaway/bookings/${id}`, tok.amahle);
    expect(d.body.status).toBe('pending');
    const c = await t.call('POST', `/v1/getaway/bookings/${id}/cover`, tok.amahle);
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('confirmed');
    expect(c.body.payments.progressBps).toBe(10000);
    expect(await owed(t.db, `getaway_held:${id}`)).toBe(c.body.price.totalCents);
  });

  it('a reminder job and the allowance release run on schedule', async () => {
    const r = await getawayTick(t.ctx);
    expect(r.allowances).toBe(0);                      // departure is still 10 days away
    t.clock.t += 9.5 * DAY;
    const r2 = await getawayTick(t.ctx);
    expect(r2.allowances).toBe(1);
    const b = (await t.db.query('SELECT quote FROM getaway_bookings WHERE id = $1', [id])).rows[0];
    expect(await owed(t.db, `driver_payable:${ids.bongani}`)).toBe(b.quote.driver.allowanceCents);
    t.clock.t -= 9.5 * DAY;
  });

  it('replaces the driver in an emergency; the booking and payments stay safe', async () => {
    const r = await t.call('POST', `/v1/admin/getaway/bookings/${id}/replace-driver`, tok.admin, { reason: 'Vehicle breakdown' });
    expect(r.status).toBe(200); expect(r.body.offeredTo).toBe(1);
    let d = await t.call('GET', `/v1/getaway/bookings/${id}`, tok.amahle);
    expect(d.body.status).toBe('replacing'); expect(d.body.driver).toBeNull();
    const a = await t.call('POST', `/v1/driver/getaway/offers/${id}/accept`, tok.mpho);
    expect(a.status).toBe(200);
    d = await t.call('GET', `/v1/getaway/bookings/${id}`, tok.amahle);
    expect(d.body.status).toBe('confirmed'); expect(d.body.driver.name).toBe('Mpho Radebe');
    // The allowance Bongani received before departure is taken back and goes to Mpho instead.
    expect(await owed(t.db, `driver_payable:${ids.bongani}`)).toBe(0);
    t.clock.t += 9.5 * DAY; expect((await getawayTick(t.ctx)).allowances).toBe(1); t.clock.t -= 9.5 * DAY;
    const q = (await t.db.query('SELECT quote FROM getaway_bookings WHERE id = $1', [id])).rows[0].quote;
    expect(await owed(t.db, `driver_payable:${ids.mpho}`)).toBe(q.driver.allowanceCents);
  });

  it('changes are priced, approved by the customer, then accepted by the driver', async () => {
    const b = (await t.db.query('SELECT return_at FROM getaway_bookings WHERE id = $1', [id])).rows[0];
    const ch = await t.call('POST', `/v1/getaway/bookings/${id}/changes`, tok.amahle, { kind: 'extend', newReturnAt: iso(new Date(b.return_at).getTime() + DAY) });
    expect(ch.status).toBe(200);
    expect(Number(ch.body.extra_cents)).toBe(70000 + 70000 + 60 * 700);     // service day + night + local km
    expect(ch.body.message).toMatch(/Approve/);
    const notYet = await t.call('POST', `/v1/driver/getaway/changes/${ch.body.id}/accept`, tok.mpho);
    expect(notYet.status).toBe(409);
    expect((await t.call('POST', `/v1/getaway/bookings/${id}/changes/${ch.body.id}/approve`, tok.amahle)).status).toBe(200);
    const acc = await t.call('POST', `/v1/driver/getaway/changes/${ch.body.id}/accept`, tok.mpho);
    expect(acc.body.status).toBe('accepted');
    const after = (await t.db.query('SELECT return_at FROM getaway_bookings WHERE id = $1', [id])).rows[0];
    expect(new Date(after.return_at).getTime() - new Date(b.return_at).getTime()).toBe(DAY);
    const d = await t.call('GET', `/v1/getaway/bookings/${id}`, tok.amahle);
    expect(Number(d.body.expenses.find((e: any) => e.change_id === ch.body.id).paid_cents)).toBe(Number(ch.body.extra_cents));
  });

  it('extra expenses: pay myself or ask the group', async () => {
    const self = await t.call('POST', `/v1/getaway/bookings/${id}/expenses`, tok.amahle, { description: 'Game drive entry', amountCents: 90000, mode: 'self' });
    expect(self.status).toBe(200);
    const grp = await t.call('POST', `/v1/getaway/bookings/${id}/expenses`, tok.amahle, { description: 'Boat cruise', amountCents: 150001, mode: 'group' });
    expect(grp.body.shares).toHaveLength(3);
    expect(grp.body.shares.reduce((s: number, x: any) => s + x.shareCents, 0)).toBe(150001);
    expect(grp.body.shares.filter((x: any) => x.link)).toHaveLength(2);
  });

  it('starts and completes; the driver is paid 80% of km and service plus 100% of allowance and costs', async () => {
    expect((await t.call('POST', `/v1/driver/getaway/bookings/${id}/start`, tok.amahle)).status).toBe(403);
    t.clock.t += 10 * DAY;                             // departure day
    expect((await t.call('POST', `/v1/driver/getaway/bookings/${id}/start`, tok.mpho)).body.status).toBe('in_progress');
    t.clock.t += 7 * DAY;                              // last day (6 nights, extended by one)
    expect((await t.call('POST', `/v1/driver/getaway/bookings/${id}/complete`, tok.mpho)).body.status).toBe('completed');
    t.clock.t -= 17 * DAY;
    const b = (await t.db.query('SELECT quote FROM getaway_bookings WHERE id = $1', [id])).rows[0];
    const q = b.quote, extra = 70000 + 70000 + 60 * 700, fee = Math.floor(((q.driver.commissionableCents + extra) * 2000 + 5000) / 10000);
    expect(await owed(t.db, `driver_payable:${ids.mpho}`)).toBe(q.driver.commissionableCents + extra - fee + q.driver.reimbursedCents + q.driver.allowanceCents + 90000);
    const rate = await t.call('POST', `/v1/getaway/bookings/${id}/rate`, tok.amahle, { stars: 5, comment: 'Safe and on time' });
    expect(rate.status).toBe(200);
  });

  it('cancels with a refund by the published scale and frees the driver', async () => {
    await t.call('POST', `/v1/getaway/bookings/${id2}/pay`, tok.priya);
    const acc = await t.call('POST', `/v1/driver/getaway/offers/${id2}/accept`, tok.bongani);
    expect(acc.status).toBe(200);
    const c = await t.call('POST', `/v1/getaway/bookings/${id2}/cancel`, tok.priya, { reason: 'Plans changed' });
    expect(c.status).toBe(200);
    expect(c.body.refundBps).toBe(10000);              // 12 days before departure: full refund
    const total = Number((await t.db.query('SELECT total_cents FROM getaway_bookings WHERE id = $1', [id2])).rows[0].total_cents);
    expect(c.body.refundedCents).toBe(total);
    expect((await t.db.query('SELECT count(*)::int AS n FROM driver_reservations WHERE booking_id = $1', [id2])).rows[0].n).toBe(0);
  });

  it('the database itself refuses overlapping reservations', async () => {
    await t.db.query(`INSERT INTO driver_reservations (driver_id, booking_id, period) VALUES ($1,$2,tstzrange(now(), now() + interval '2 days'))`, [ids.johan, id2]);
    await expect(t.db.query(`INSERT INTO driver_reservations (driver_id, booking_id, period) VALUES ($1,$2,tstzrange(now() + interval '1 day', now() + interval '3 days'))`, [ids.johan, id2]))
      .rejects.toMatchObject({ code: '23P01' });
  });
});

describe('FUO Getaway: lists, replacements, declines and staff tools', () => {
  let id = '';
  it('staff approve a vehicle for a Getaway category after inspection', async () => {
    const v = (await t.db.query(`SELECT id FROM vehicles WHERE getaway_category IS NULL LIMIT 1`)).rows[0];
    const r = await t.call('PUT', `/v1/admin/vehicles/${v.id}/getaway`, tok.admin, { category: 'bakkie_4x4', hasCanopy: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ getaway_category: 'bakkie_4x4', has_canopy: true, aircon: true });
    expect((await t.call('PUT', `/v1/admin/vehicles/${v.id}/getaway`, tok.amahle, { category: null })).status).toBe(403);
  });

  it('lists my holidays and replaces a contributor who has not paid', async () => {
    const b = await t.call('POST', '/v1/getaway/bookings', tok.amahle, { ...plan(30, 3, { adults: 4, children: 0, bags: 4, childSeats: 0, stops: [] }), category: 'exec_shuttle', arrangement: 'stay_park' });
    expect(b.status).toBe(200); id = b.body.id;
    const mine = await t.call('GET', '/v1/getaway/bookings', tok.amahle);
    expect(mine.status).toBe(200);
    expect(mine.body.map((x: any) => x.id)).toContain(id);
    const sp = await t.call('PUT', `/v1/getaway/bookings/${id}/split`, tok.amahle, { mode: 'equal', others: [{ name: 'Sizwe', phone: '+27825550201' }] });
    const sizwe = sp.body.people.find((p: any) => p.name === 'Sizwe');
    const r = await t.call('POST', `/v1/getaway/bookings/${id}/contributors/${sizwe.id}/replace`, tok.amahle, { name: 'Thandi', phone: '+27835550312' });
    expect(r.status).toBe(200);
    const d = await t.call('GET', `/v1/getaway/bookings/${id}`, tok.amahle);
    const names = d.body.payments.people.map((p: any) => p.name);
    expect(names).toContain('Thandi'); expect(names).not.toContain('Sizwe');
  });

  it('a driver can decline; an accepted driver can withdraw in an emergency', async () => {
    expect((await t.call('POST', `/v1/driver/getaway/offers/${id}/decline`, tok.mpho, { reason: 'Family wedding that weekend' })).status).toBe(200);
    const offers = await t.call('GET', '/v1/driver/getaway/offers', tok.mpho);
    expect(offers.body.find((o: any) => o.bookingId === id)).toBeUndefined();
    expect((await t.call('POST', `/v1/driver/getaway/offers/${id}/accept`, tok.bongani)).status).toBe(200);
    const w = await t.call('POST', `/v1/driver/getaway/bookings/${id}/withdraw`, tok.bongani, { reason: 'Vehicle failed its service' });
    expect(w.status).toBe(200);
    expect((await t.db.query('SELECT count(*)::int AS n FROM driver_reservations WHERE booking_id = $1', [id])).rows[0].n).toBe(0);
  });

  it('staff see every holiday by status', async () => {
    const r = await t.call('GET', '/v1/admin/getaway/bookings?status=pending', tok.admin);
    expect(r.status).toBe(200);
    expect(r.body.find((x: any) => x.id === id)).toMatchObject({ status: 'pending', arrangement: 'stay_park' });
    expect((await t.call('GET', '/v1/admin/getaway/bookings', tok.amahle)).status).toBe(403);
  });
});
