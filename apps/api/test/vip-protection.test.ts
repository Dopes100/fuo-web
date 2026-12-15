/**
 * FUO VIP Escort & Protection booking module: service types, booking types and their protection fees,
 * standard/armed officers, escort vehicles, extras, live price lines, and the security-provider approval flow.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { vipQuote, defaultVip, VIP_RULES, VipOptions } from '../src/modules/pricing/vip.js';
import { setup, T, place } from './helpers.js';

const base = (o: Partial<VipOptions> = {}): VipOptions => ({ ...defaultVip(1), ...o });
const q = (o: Partial<VipOptions>, km = 50) => vipQuote(base(o), km * 1000, 4500, VIP_RULES);
const line = (r: ReturnType<typeof q>, code: string) => r.lines.find((l) => l.code === code);

describe('VIP pricing (pure)', () => {
  it('point-to-point keeps R2,000 + R45/km per escort vehicle', () => {
    expect(q({}).totalCents).toBe(425000);
    expect(q({ vehicles: 2 }).totalCents).toBe(650000);
    expect(q({}).needsQuote).toEqual([]);
    expect(q({}).needsApproval).toEqual([]);
  });
  it('return trip prices the total return distance; standby waiting is extra', () => {
    const r = q({ bookingType: 'return', returnMode: 'immediate' });
    expect(line(r, 'return')!.cents).toBe(225000);
    expect(r.totalCents).toBe(650000);
    expect(r.distanceM).toBe(100000);
    const w = q({ bookingType: 'return', returnMode: 'standby', waitHours: 3, officers: { unarmed: 2, armed: 0 } });
    expect(line(w, 'waiting')!.cents).toBe(3 * 8000 * 2);
    expect(() => q({ bookingType: 'return', returnMode: 'standby' })).toThrow(/hours/);
    expect(() => q({ bookingType: 'return' })).toThrow(/return/);
  });
  it('time packages: R80/h, R400 half day, R780 full day, R650/day (min 2) per officer', () => {
    expect(line(q({ bookingType: 'hourly', hours: 5 }), 'protection')!.cents).toBe(40000);
    expect(line(q({ bookingType: 'hourly', hours: 5, officers: { unarmed: 2, armed: 0 } }), 'protection')!.cents).toBe(80000);
    expect(line(q({ bookingType: 'half_day' }), 'protection')!.cents).toBe(40000);
    expect(line(q({ bookingType: 'full_day', officers: { unarmed: 3, armed: 0 } }), 'protection')!.cents).toBe(234000);
    expect(line(q({ bookingType: 'multi_day', days: 3 }), 'protection')!.cents).toBe(195000);
    expect(() => q({ bookingType: 'multi_day', days: 1 })).toThrow(/at least 2 days/);
    expect(() => q({ bookingType: 'hourly' })).toThrow(/hours/);
  });
  it('armed protection: R900 per armed officer per period, and needs provider approval', () => {
    const a = q({ officers: { unarmed: 1, armed: 2 } });
    expect(line(a, 'armed')!.cents).toBe(180000);
    expect(a.needsApproval).toContain('armed_protection');
    const m = q({ bookingType: 'multi_day', days: 3, officers: { unarmed: 0, armed: 2 } });
    expect(line(m, 'armed')!.cents).toBe(2 * 90000 * 3);
    expect(m.periods).toBe(3);
  });
  it('5 or more officers and unpriced extras need a custom quotation', () => {
    expect(q({ officers: { unarmed: 4, armed: 0 } }).needsQuote).toEqual([]);
    expect(q({ officers: { unarmed: 3, armed: 2 } }).needsQuote).toContain('five_or_more_officers');
    const x = q({ extras: ['meet_greet', 'overnight', 'standby'], waitHours: 2 });
    expect(x.needsQuote).toEqual(['extra_meet_greet', 'extra_overnight']);
    expect(line(x, 'accommodation')!.cents).toBeNull();
    expect(line(x, 'waiting')!.cents).toBe(16000);
  });
  it('service rules: convoy 2-3 vehicles and approval; armoured needs approval; protection officer may have no vehicle', () => {
    expect(() => q({ service: 'executive_convoy', vehicles: 1 })).toThrow(/2 to 3/);
    expect(q({ service: 'executive_convoy', vehicles: 2 }).needsApproval).toContain('executive_convoy');
    expect(q({ extras: ['armoured'] }).needsApproval).toContain('armoured_vehicle');
    const p = q({ service: 'protection_officer', vehicles: 0, bookingType: 'hourly', hours: 2 });
    expect(p.totalCents).toBe(16000);
    expect(() => q({ officers: { unarmed: 0, armed: 0 } })).toThrow();
  });
  it('VAT is shown as included', () => {
    expect(q({}).vatCents).toBe(Math.round(425000 * 15 / 115));
    expect(line(q({}), 'vat')!.label).toBe('VAT 15% included · R554.35');
  });
});

let t: T;
const tok: Record<string, string> = {};
let company = '';
const stops = [place('sandton'), place('melrose')];
const quoteVip = (vip: Partial<VipOptions>) => t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'escort', stops, options: { vip: base(vip) } });
const offers = async (id: string) => (await t.db.query('SELECT driver_id FROM trip_offers WHERE trip_id = $1', [id])).rows.length;

beforeAll(async () => {
  t = await setup();
  tok.rider = (await t.otpLogin('+27715550177')).accessToken;
  tok.co = (await t.staffLogin('escortco@fuo.test')).accessToken;
  tok.other = (await t.otpLogin('+27825550999')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  company = (await t.call('GET', '/v1/security-companies/mine', tok.co)).body[0].id;
});
afterAll(async () => { await t?.close(); });

describe('VIP booking through the API', () => {
  it('quote returns the price lines and flags', async () => {
    const r = await quoteVip({ officers: { unarmed: 1, armed: 1 } });
    expect(r.status).toBe(200);
    expect(r.body.vip.needsApproval).toEqual(['armed_protection']);
    expect(r.body.vip.lines.map((l: any) => l.code)).toEqual(['outbound', 'protection', 'officers', 'armed', 'vat']);
    expect((await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'comfort', stops, options: { vip: base() } })).status).toBe(400);
    expect((await quoteVip({ bookingType: 'multi_day', days: 1 })).body.error.code).toBe('vip_days');
  });

  it('standard booking (Book Now) is dispatched straight away', async () => {
    const q1 = await quoteVip({});
    const r = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q1.body.quoteId, escort: { car: 'BMW 7 Series', registration: 'CA 100 200' } });
    expect(r.status).toBe(200);
    expect(r.body.status).not.toBe('pending_provider');
    await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.rider, { reason: 'test' });
  });

  it('armed protection waits for an approved security company, then dispatches only its team', async () => {
    const q1 = await quoteVip({ officers: { unarmed: 1, armed: 1 }, confidential: true });
    const r = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q1.body.quoteId, escort: { car: 'BMW 7 Series', registration: 'CA 100 200' } });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('pending_provider');
    expect(await offers(r.body.id)).toBe(0);
    // not a security company
    expect((await t.call('GET', `/v1/security-companies/${company}/vip-requests`, tok.other)).status).toBeGreaterThanOrEqual(400);
    const list = (await t.call('GET', `/v1/security-companies/${company}/vip-requests`, tok.co)).body;
    const item = list.find((x: any) => x.id === r.body.id);
    expect(item).toMatchObject({ client: 'Confidential client', needsApproval: ['armed_protection'] });
    const d = await t.call('POST', `/v1/security-companies/${company}/vip-requests/${r.body.id}`, tok.co, { decision: 'approve' });
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ state: 'approved', status: 'requested' });
    const trip = (await t.call('GET', `/v1/trips/${r.body.id}`, tok.rider)).body;
    expect(trip.vip.company.psiraNo).toBe('DEMO-PSIRA-0001');
    const skipped = (await t.db.query(`SELECT dp.escort_company_id FROM trip_offers o JOIN driver_profiles dp ON dp.user_id = o.driver_id WHERE o.trip_id = $1`, [r.body.id])).rows;
    for (const s of skipped) expect(s.escort_company_id).toBe(company);
    await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.rider, { reason: 'test' });
  });

  it('custom quotation: company quotes, client accepts, the booking goes ahead at the quoted price', async () => {
    const q1 = await quoteVip({ officers: { unarmed: 5, armed: 0 }, extras: ['meet_greet'] });
    expect(q1.body.vip.needsQuote).toEqual(['extra_meet_greet', 'five_or_more_officers']);
    const car = { car: 'BMW 7 Series', registration: 'CA 100 200' };
    expect((await t.call('POST', '/v1/trips', tok.rider, { quoteId: q1.body.quoteId, escort: car })).body.error.code).toBe('vip_quote_needed');
    const q2 = await quoteVip({ officers: { unarmed: 5, armed: 0 }, extras: ['meet_greet'] });
    const r = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q2.body.quoteId, escort: car, vipMode: 'quote' });
    expect(r.body.status).toBe('pending_provider');
    expect((await t.call('POST', `/v1/trips/${r.body.id}/vip/accept-quote`, tok.rider)).body.error.code).toBe('no_quote');
    expect((await t.call('POST', `/v1/security-companies/${company}/vip-requests/${r.body.id}`, tok.co, { decision: 'approve', quotedCents: 100 })).body.error.code).toBe('quote_amount');
    const d = await t.call('POST', `/v1/security-companies/${company}/vip-requests/${r.body.id}`, tok.co, { decision: 'approve', quotedCents: 900000, note: 'Team of 5' });
    expect(d.body).toMatchObject({ state: 'quoted', quotedCents: 900000 });
    const a = await t.call('POST', `/v1/trips/${r.body.id}/vip/accept-quote`, tok.rider);
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ state: 'approved', fareCents: 900000 });
    expect(Number((await t.db.query('SELECT fare_cents FROM trips WHERE id = $1', [r.body.id])).rows[0].fare_cents)).toBe(900000);
    await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.rider, { reason: 'test' });
  });

  it('a declined booking disappears for that company; the client can cancel while waiting', async () => {
    const q1 = await quoteVip({ service: 'executive_convoy', vehicles: 2 });
    const r = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q1.body.quoteId, escort: { car: 'BMW 7 Series', registration: 'CA 100 200' } });
    expect(r.body.status).toBe('pending_provider');
    await t.call('POST', `/v1/security-companies/${company}/vip-requests/${r.body.id}`, tok.co, { decision: 'decline' });
    const list = (await t.call('GET', `/v1/security-companies/${company}/vip-requests`, tok.co)).body;
    expect(list.find((x: any) => x.id === r.body.id)).toBeUndefined();
    const c = await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.rider, { reason: 'changed plans' });
    expect(c.body.status).toBe('cancelled');
  });

  it('return at a scheduled time needs a return date after departure', async () => {
    const q1 = await quoteVip({ bookingType: 'return', returnMode: 'scheduled', waitHours: 2 });
    const r = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q1.body.quoteId, escort: { car: 'BMW 7 Series', registration: 'CA 100 200' } });
    expect(r.body.error.code).toBe('vip_return');
  });

  it('a Personal Protection Officer booking needs no client car', async () => {
    const q1 = await quoteVip({ service: 'protection_officer', vehicles: 0, bookingType: 'half_day' });
    const r = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q1.body.quoteId });
    expect(r.status).toBe(200);
    await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.rider, { reason: 'test' });
  });
});
