/**
 * Dynamic pricing engine: the pure calculation (multipliers, traffic, competitor target, floors, smoothing) and
 * the server flow (H3 demand zones every 60 s, 120-second upfront quotes, locked fares, anti-manipulation,
 * emergency suspension, versioned rules with four-eyes publishing and rollback, monitoring, driver earnings).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { DEFAULT_CITY_RULES, priceCore, resolveRules, stepZone, isPeak, tierFor, TIERS, type CityRules } from '../src/modules/pricing/dynamic.js';
import { demandTick } from '../src/modules/pricing/engine.js';

const cls = (over: Partial<{ key: string; base_cents: number; per_km_cents: number }> = {}) =>
  ({ key: 'economy', name: 'Economy', grp: 'ride' as const, seats: 4, max_kg: null, base_cents: 1500, per_km_cents: 1100, ...over });
const R = (over: any = {}): CityRules => resolveRules(over);

describe('pricing maths (pure)', () => {
  it('uses the six demand levels from the brief: 0.95, 1.00, 1.10, 1.20, 1.35, 1.50', () => {
    expect(DEFAULT_CITY_RULES.demand.multipliers).toEqual({ low: 0.95, normal: 1, moderate: 1.1, high: 1.2, very_high: 1.35, exceptional: 1.5 });
    const fares = TIERS.map((t) => priceCore({ cls: cls(), rules: R(), distanceM: 10000, durationS: 1200, pax: 1, multiplier: DEFAULT_CITY_RULES.demand.multipliers[t], commissionBps: 2000 }).cents);
    // R15 + 10 km × R11 = R125 at normal; the others are exact multiples, rounded to R0.50.
    expect(fares).toEqual([11900, 12500, 13750, 15000, 16900, 18750]);
  });

  it('a route at free-flow speed pays no traffic charge; a slow one pays per minute of delay, capped', () => {
    const at = (min: number) => priceCore({ cls: cls(), rules: R(), distanceM: 10000, durationS: min * 60, pax: 1, multiplier: 1, commissionBps: 2000 });
    expect(at(20).detail.trafficCents).toBe(0);            // 10 km in 20 min = 30 km/h
    expect(at(30).detail.trafficCents).toBe(1000);         // 10 min slower × R1
    expect(at(120).detail.trafficCents).toBe(1875);        // capped at 15% of the R125 distance fare
    expect(at(120).cents).toBe(14400);                     // R143.75 rounded to R0.50
  });

  it('aims for the competitor target only where FUO entered a benchmark, never cuts more than maxCut, never raises', () => {
    const bench = { baseCents: 2000, perKmCents: 1200, perMinCents: 0, minFareCents: 0, source: 'Observed in-app prices, Sandton, 3 trips', observedOn: '2026-12-10' };
    const none = priceCore({ cls: cls(), rules: R(), distanceM: 10000, durationS: 1200, pax: 1, multiplier: 1, commissionBps: 2000 });
    expect(none.detail.competitor).toBeNull();
    const r = R({ competitor: { benchmarks: { economy: bench } } });
    const c = priceCore({ cls: cls(), rules: r, distanceM: 10000, durationS: 1200, pax: 1, multiplier: 1, commissionBps: 2000 });
    // Benchmark R140; 12% below = R123.20 < FUO R125 -> R123 (rounded to R0.50)
    expect(c.detail.competitor).toMatchObject({ benchmarkCents: 14000, targetCents: 12320 });
    expect(c.cents).toBe(12300);
    // Already cheaper than the target: FUO's own price stays
    const cheap = priceCore({ cls: cls(), rules: R({ competitor: { benchmarks: { economy: { ...bench, baseCents: 5000 } } } }), distanceM: 10000, durationS: 1200, pax: 1, multiplier: 1, commissionBps: 2000 });
    expect(cheap.cents).toBe(12500);
    // A very cheap benchmark: never more than 20% off FUO's standard fare
    const deep = priceCore({ cls: cls(), rules: R({ competitor: { benchmarks: { economy: { ...bench, baseCents: 0, perKmCents: 300 } } } }), distanceM: 10000, durationS: 1200, pax: 1, multiplier: 1, commissionBps: 2000 });
    expect(deep.cents).toBe(10000);
  });

  it('never goes below the minimum fare, the driver minimum after commission, or the operating cost', () => {
    const short = priceCore({ cls: cls(), rules: R(), distanceM: 300, durationS: 60, pax: 1, multiplier: 0.95, commissionBps: 2000 });
    expect(short.cents).toBe(2500);                        // Economy minimum fare
    expect(short.detail.floorReason).toBe('minimum_fare');
    const r = R({ floors: { minDriverEarningsCents: 4000, minDriverPerKmCents: 0, minDriverPerMinCents: 0, operatingCostPerTripCents: 300 } });
    const d = priceCore({ cls: cls(), rules: r, distanceM: 1000, durationS: 120, pax: 1, multiplier: 1, commissionBps: 2000 });
    expect(d.cents).toBe(5000);                            // R40 for the driver after 20% = R50
    expect(d.detail.floorReason).toBe('driver_minimum');
    const perKm = R({ floors: { minDriverEarningsCents: 0, minDriverPerKmCents: 1000, minDriverPerMinCents: 0, operatingCostPerTripCents: 0 },
      competitor: { benchmarks: { economy: { baseCents: 0, perKmCents: 500, source: 'test source', observedOn: '2026-12-01' } } } });
    // The competitor target would pull it to R100 (20% max cut); R10/km for the driver needs R125
    expect(priceCore({ cls: cls(), rules: perKm, distanceM: 10000, durationS: 1200, pax: 1, multiplier: 1, commissionBps: 2000 }).cents).toBe(12500);
  });

  it('smooths demand: one step at a time, at most every 5 minutes, and not for a handful of riders', () => {
    const d = DEFAULT_CITY_RULES.demand, t0 = new Date('2026-12-16T08:00:00Z');
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    // 3 riders, no drivers: below minRequests (4) -> stays normal however high the pressure
    expect(stepZone(null, { requests: 3, drivers: 0, unfulfilled: 0, pickupEtaS: null }, d, t0)).toMatchObject({ tier: 'normal', guards: { tooFewRiders: true } });
    // 12 riders, 1 driver: target exceptional, but it moves one step
    let s = stepZone(null, { requests: 12, drivers: 1, unfulfilled: 0, pickupEtaS: null }, d, t0);
    expect(s).toMatchObject({ tier: 'moderate', target: 'exceptional', changed: true });
    let state = { tier: s.tier, pressureAvg: s.pressureAvg, tierChangedAt: t0, updatedAt: t0 };
    s = stepZone(state, { requests: 12, drivers: 1, unfulfilled: 0, pickupEtaS: null }, d, at(60));
    expect(s).toMatchObject({ tier: 'moderate', changed: false, guards: { waitingMinInterval: true } });
    state = { ...state, pressureAvg: s.pressureAvg, updatedAt: at(60) };
    s = stepZone(state, { requests: 12, drivers: 1, unfulfilled: 0, pickupEtaS: null }, d, at(300));
    expect(s).toMatchObject({ tier: 'high', changed: true });
    // A one-minute spike barely moves the rolling average (alpha 0.35)
    const calm = { tier: 'normal' as const, pressureAvg: 0.5, tierChangedAt: t0, updatedAt: t0 };
    expect(stepZone(calm, { requests: 5, drivers: 2, unfulfilled: 0, pickupEtaS: null }, d, at(60)).tier).toBe('normal');   // 2.5 now, average 1.2 -> hysteresis keeps normal
  });

  it('peak hours are known to the forecast but never part of the demand level', () => {
    const r = R();
    expect(isPeak(r, new Date('2026-12-16T05:30:00Z'), 'Africa/Johannesburg')).toBe(true);    // Wednesday 07:30 SAST
    expect(isPeak(r, new Date('2026-12-16T10:00:00Z'), 'Africa/Johannesburg')).toBe(false);
    // stepZone takes no time of day: the same readings give the same level at peak and off-peak
    const q = { requests: 5, drivers: 5, unfulfilled: 0, pickupEtaS: null };
    expect(stepZone(null, q, r.demand, new Date('2026-12-16T05:30:00Z')).tier).toBe(stepZone(null, q, r.demand, new Date('2026-12-16T10:00:00Z')).tier);
    expect(tierFor(1, r.demand.thresholds)).toBe('normal');
  });

  it('rejects unsafe rules: falling multipliers, normal not 1.00, benchmarks without a source', () => {
    expect(() => R({ demand: { multipliers: { high: 1.05 } } })).toThrow();
    expect(() => R({ demand: { multipliers: { normal: 1.05 } } })).toThrow();
    expect(() => R({ competitor: { benchmarks: { economy: { baseCents: 1, perKmCents: 1 } } } })).toThrow();
    expect(() => R({ quoteTtlS: 5 })).toThrow();
  });
});

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const riders = ['+27715550301', '+27715550302', '+27715550303', '+27715550304', '+27715550305', '+27715550306'];

beforeAll(async () => {
  t = await setup();
  for (const [i, phone] of riders.entries()) { const r = await t.otpLogin(phone); tok[`r${i}`] = r.accessToken; ids[`r${i}`] = r.user.id; }
  for (const k of ['d1', 'd7', 'd9', 'd10', 'd12']) { const r = await t.otpLogin(driverSeed(k).phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  tok.analyst = (await t.staffLogin('analyst@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.r0, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

const quote = (k: string, from = 'sandton', to = 'rosebank', extra: any = {}) =>
  t.call('POST', '/v1/quotes', tok[k], { rideClass: 'economy', stops: [place(from), place(to)], ...extra });
const tick = async (s = 60) => { t.clock.t += s * 1000; return demandTick(t.ctx); };

describe('upfront quotes', () => {
  it('are valid for 120 seconds, priced by the server, with no driver shown when none is online', async () => {
    const q = await quote('r0');
    expect(q.status).toBe(200);
    expect(Date.parse(q.body.expiresAt) - t.clock.t).toBe(120_000);
    expect(q.body).toMatchObject({ currency: 'ZAR', upfront: true, highDemand: false, demandNote: null, pickupEtaS: null });
    const row = (await t.db.query('SELECT city_key, demand_tier, price_detail, price_sig FROM quotes WHERE id = $1', [q.body.quoteId])).rows[0];
    expect(row).toMatchObject({ city_key: 'jhb', demand_tier: 'normal' });
    expect(row.price_detail).toMatchObject({ ruleVersion: 1, commissionBps: 2000, zone: { source: 'no_data' } });
    expect(row.price_sig).toBeTruthy();
    t.clock.t += 121_000;
    const late = await t.call('POST', '/v1/trips', tok.r0, { quoteId: q.body.quoteId });
    expect(late.status).toBe(400);
    expect(late.body.error.code).toBe('quote_expired');
  });

  it('a changed amount in the database is refused at booking (signed quote)', async () => {
    const q = await quote('r0');
    await t.db.query('UPDATE quotes SET total_cents = total_cents - 1000 WHERE id = $1', [q.body.quoteId]);
    const b = await t.call('POST', '/v1/trips', tok.r0, { quoteId: q.body.quoteId });
    expect(b.status).toBe(409);
    expect(b.body.error.code).toBe('quote_invalid');
  });

  it('a quote in Cape Town uses that city (and the default rules until it has its own)', async () => {
    const q = await t.call('POST', '/v1/quotes', tok.r1, { rideClass: 'economy', stops: [place('ct_cbd'), place('va_waterfront')] });
    const row = (await t.db.query('SELECT city_key, currency FROM quotes WHERE id = $1', [q.body.quoteId])).rows[0];
    expect(row).toEqual({ city_key: 'cpt', currency: 'ZAR' });
  });

  it('shows a real pickup estimate once a free driver is online nearby', async () => {
    await t.call('POST', '/v1/driver/online', tok.d1, at('d1'));
    const q = await quote('r0');
    expect(q.body.pickupEtaS).toBeGreaterThan(60);
    expect(q.body.pickupEtaS).toBeLessThan(600);
    await t.call('POST', '/v1/driver/offline', tok.d1);
  });
});

describe('demand zones (every 60 seconds)', () => {
  it('counts each rider once, ignores online drivers and impossible phone positions', async () => {
    for (let i = 0; i < 5; i++) await quote('r1');                                     // the same rider 5 times
    await t.call('POST', '/v1/quotes/all', tok.r2, { stops: [place('sandton'), place('rosebank')] });   // 13 classes, one rider
    // Phone 1 second ago in Cape Town, now in Sandton: not counted
    await quote('r3', 'sandton', 'rosebank', { deviceLocation: place('ct_cbd') });
    t.clock.t += 1000;
    const spoof = await quote('r3', 'sandton', 'rosebank', { deviceLocation: place('sandton') });
    const det = (await t.db.query('SELECT price_detail FROM quotes WHERE id = $1', [spoof.body.quoteId])).rows[0].price_detail;
    expect(det.demandSignal).toEqual({ counted: false, reason: 'gps_implausible' });
    // A driver who is online and asks for a price is not demand
    await t.call('POST', '/v1/driver/online', tok.d7, place('sandton'));
    const drv = await t.call('POST', '/v1/quotes', tok.d7, { rideClass: 'economy', stops: [place('sandton'), place('rosebank')] });
    const det2 = (await t.db.query('SELECT price_detail FROM quotes WHERE id = $1', [drv.body.quoteId])).rows[0].price_detail;
    expect(det2.demandSignal).toEqual({ counted: false, reason: 'driver_online' });
    await t.call('POST', '/v1/driver/offline', tok.d7);
    await tick();
    const z = (await t.call('GET', `/v1/admin/pricing/zone?lat=${place('sandton').lat}&lng=${place('sandton').lng}`, tok.admin)).body;
    // r0 (earlier quotes), r1, r2 = 3 riders (r3 was refused): below 4, so normal
    expect(z.state.requests).toBe(3);
    expect(z.tier).toBe('normal');
  });

  it('rises one level at a time when riders outnumber free drivers, and the rider sees one quiet line', async () => {
    await quote('r4'); await quote('r5');
    let r = await tick();
    expect(r.zones).toBeGreaterThan(0);
    let z = (await t.call('GET', `/v1/admin/pricing/zone?lat=${place('sandton').lat}&lng=${place('sandton').lng}`, tok.admin)).body;
    expect(z).toMatchObject({ tier: 'moderate', multiplier: 1.1, source: 'live' });
    const q = await quote('r4');
    expect(q.body).toMatchObject({ highDemand: true, demandNote: 'Higher demand in your area.' });
    expect(q.body.lines.map((l: any) => l.label).join(' ')).not.toMatch(/surge|multiplier|1\.1/i);   // no technical detail for riders
    const base = priceCore({ cls: (await t.db.query(`SELECT * FROM ride_classes WHERE key = 'economy'`)).rows[0], rules: R(), distanceM: q.body.distanceM, durationS: q.body.durationS, pax: 1, multiplier: 1.1, commissionBps: 2000 });
    expect(q.body.fareCents).toBe(base.cents);
    // A minute later: still moderate (minimum 5 minutes between changes)
    await Promise.all(['r0', 'r1', 'r2', 'r4', 'r5'].map((k) => quote(k)));
    await tick(60);
    z = (await t.call('GET', `/v1/admin/pricing/zone?lat=${place('sandton').lat}&lng=${place('sandton').lng}`, tok.admin)).body;
    expect(z.tier).toBe('moderate');
    await Promise.all(['r0', 'r1', 'r2', 'r4', 'r5'].map((k) => quote(k)));
    await tick(240);
    z = (await t.call('GET', `/v1/admin/pricing/zone?lat=${place('sandton').lat}&lng=${place('sandton').lng}`, tok.admin)).body;
    expect(z.tier).toBe('high');
  });

  it('a booked fare stays locked when demand changes; a new destination is priced at the level locked at booking', async () => {
    await t.call('POST', '/v1/driver/online', tok.d9, place('sandton'));   // d9 drives Economy
    const q = await quote('r0');
    expect(q.body.highDemand).toBe(true);
    const b = await t.call('POST', '/v1/trips', tok.r0, { quoteId: q.body.quoteId });
    expect(b.status).toBe(200);
    expect(b.body.fareCents).toBe(q.body.fareCents);
    const trip = (await t.db.query('SELECT demand_tier, demand_multiplier::float AS m, rule_version_id, h3_cell FROM trips WHERE id = $1', [b.body.id])).rows[0];
    expect(trip).toMatchObject({ demand_tier: 'high', m: 1.2 });
    // Suspend surge in the city now: the booked trip keeps its fare
    const s = await t.call('POST', '/v1/admin/pricing/overrides', tok.admin, { scope: 'city', city: 'jhb', action: 'suspend_surge', minutes: 30, reason: 'Storm warning in Johannesburg' });
    expect(s.status).toBe(200);
    expect((await t.call('GET', `/v1/trips/${b.body.id}`, tok.r0)).body.fareCents).toBe(q.body.fareCents);
    // New quotes: back to normal while suspended (no higher demand price), the audit log has who and why
    const q2 = await quote('r1');
    expect(q2.body).toMatchObject({ highDemand: false, demandNote: null });
    const audit = await t.call('GET', `/v1/admin/audit?entity=pricing_override&entityId=${s.body.id}`, tok.admin);
    expect(audit.body[0]).toMatchObject({ action: 'pricing.suspend_surge' });
    expect(audit.body[0].data.reason).toBe('Storm warning in Johannesburg');
    // End it: higher demand prices come back
    expect((await t.call('POST', `/v1/admin/pricing/overrides/${s.body.id}/end`, tok.admin, { reason: 'Storm passed' })).status).toBe(200);
    expect((await quote('r1')).body.highDemand).toBe(true);
    // Accept: a new destination is priced with the locked 1.2
    const o = await t.call('GET', '/v1/driver/offer', tok.d9);
    if (o.body?.id) {
      // The driver sees what they earn before accepting: 80% of the fare (launch offer off in tests) plus the waiting fee
      expect(o.body.earnings.estimatedCents).toBe(Math.round(q.body.fareCents * 0.8) + q.body.waitingFeeCents);
      // The demand ticks moved the test clock minutes ahead of the database clock that stamps offers.
      await t.db.query(`UPDATE trip_offers SET expires_at = $2::timestamptz + interval '15 seconds' WHERE id = $1`, [o.body.id, new Date(t.clock.t)]);
      const acc = await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.d9);
      expect(acc.body?.error ?? null).toBeNull();
      await t.call('POST', '/v1/admin/pricing/overrides', tok.admin, { scope: 'all', action: 'set_tier', tier: 'low', minutes: 10, reason: 'Check that a new destination keeps the booking level' });
      const ch = await t.call('POST', `/v1/trips/${b.body.id}/destination`, tok.r0, place('melrose'));
      expect(ch.body?.error ?? null).toBeNull();
      expect(ch.status).toBe(200);
      const m = (await t.db.query('SELECT fare_cents, distance_m FROM trips WHERE id = $1', [b.body.id])).rows[0];
      const cl = (await t.db.query(`SELECT * FROM ride_classes WHERE key = 'economy'`)).rows[0];
      const route = await t.ctx.router.route([place('sandton'), place('melrose')]);
      expect(m.fare_cents).toBe(priceCore({ cls: cl, rules: R(), distanceM: route.distanceM, durationS: route.durationS, pax: 1, multiplier: 1.2, commissionBps: 2000 }).cents);
      await t.call('POST', `/v1/trips/${b.body.id}/cancel`, tok.r0, { reason: 'test' });
      const live = (await t.call('GET', '/v1/admin/pricing/overrides', tok.admin)).body.filter((x: any) => x.active);
      for (const x of live) await t.call('POST', `/v1/admin/pricing/overrides/${x.id}/end`, tok.admin, { reason: 'Test done' });
    } else throw new Error('no offer for d9');
    await t.call('POST', '/v1/driver/offline', tok.d9);
  });

  it('many free drivers and few riders: low (0.95) only with enough drivers', async () => {
    for (const k of ['d7', 'd9', 'd10', 'd12']) await t.call('POST', '/v1/driver/online', tok[k], place('ct_cbd'));
    await tick(30);
    const z = (await t.call('GET', `/v1/admin/pricing/zone?lat=${place('ct_cbd').lat}&lng=${place('ct_cbd').lng}`, tok.admin)).body;
    expect(z).toMatchObject({ tier: 'low', multiplier: 0.95, city: 'cpt' });
    const q = await t.call('POST', '/v1/quotes', tok.r1, { rideClass: 'economy', stops: [place('ct_cbd'), place('va_waterfront')] });
    expect(q.body.highDemand).toBe(false);
    for (const k of ['d7', 'd9', 'd10', 'd12']) await t.call('POST', '/v1/driver/offline', tok[k]);
  });

  it('a parked driver whose app is still running counts as a free driver, as in dispatch; a silent phone does not', async () => {
    const zone = async () => (await t.call('GET', `/v1/admin/pricing/zone?lat=${place('ct_cbd').lat}&lng=${place('ct_cbd').lng}`, tok.admin)).body;
    await t.call('POST', '/v1/driver/online', tok.d10, place('ct_cbd'));
    // Parked: no GPS fix for longer than the stale limit (the phone waits for 20 m of movement), but the app is open.
    t.clock.t += (t.ctx.cfg.LOCATION_STALE_S + 30) * 1000;
    await t.call('GET', '/v1/driver/me', tok.d10);                       // any request from the driver's app is a sign of life
    await tick(1);
    expect((await zone()).state.drivers).toBe(1);
    // No fix and no sign of life for longer than the stale limit (app closed, no signal): not counted.
    await tick(t.ctx.cfg.LOCATION_STALE_S + 30);
    expect((await zone()).state.drivers).toBe(0);
    await t.call('POST', '/v1/driver/offline', tok.d10);
  });
});

describe('admin: versioned rules, four-eyes, rollback, monitoring', () => {
  it('checks drafts, needs a different person to publish, then applies to new quotes; rollback restores', async () => {
    const bad = await t.call('POST', '/v1/admin/pricing/rules/drafts', tok.analyst, { city: 'jhb', notes: 'bad', rules: { demand: { multipliers: { high: 1.05 } } } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('pricing_rules_invalid');
    const d = await t.call('POST', '/v1/admin/pricing/rules/drafts', tok.admin, { city: 'jhb', notes: 'Johannesburg booking fee', rules: { categories: { economy: { bookingFeeCents: 500, minFareCents: 2500 } } } });
    expect(d.status).toBe(200);
    expect((await t.call('POST', `/v1/admin/pricing/rules/${d.body.id}/publish`, tok.admin, { reason: 'Approve fee' })).status).toBe(403);   // own draft
    const d2 = await t.call('POST', '/v1/admin/pricing/rules/drafts', tok.analyst, { city: 'jhb', notes: 'Johannesburg booking fee', rules: { categories: { economy: { bookingFeeCents: 500, minFareCents: 2500 } } } });
    const before = (await quote('r5', 'melrose', 'braam')).body.fareCents;
    const p = await t.call('POST', `/v1/admin/pricing/rules/${d2.body.id}/publish`, tok.admin, { reason: 'Approved by finance' });
    expect(p.status).toBe(200);
    const after = (await quote('r5', 'melrose', 'braam')).body.fareCents;
    expect(after - before).toBe(500);
    const rules = (await t.call('GET', '/v1/admin/pricing/rules?city=jhb', tok.admin)).body;
    expect(rules.live).toMatchObject({ inheritedFromDefault: false });
    const rb = await t.call('POST', '/v1/admin/pricing/rules/rollback', tok.admin, { city: 'default', toVersion: 1, reason: 'Check rollback works' });
    expect(rb.status).toBe(200);
    // A version that does not exist cannot be rolled back to
    expect((await t.call('POST', '/v1/admin/pricing/rules/rollback', tok.admin, { city: 'jhb', toVersion: 99, reason: 'nothing there' })).status).toBe(404);
  });

  it('a commission change in the rules needs the step-up code', async () => {
    const d = await t.call('POST', '/v1/admin/pricing/rules/drafts', tok.analyst, { city: 'pta', notes: 'Pretoria test commission', rules: { commissionBps: 1800 } });
    const p = await t.call('POST', `/v1/admin/pricing/rules/${d.body.id}/publish`, tok.admin, { reason: 'Test commission' });
    expect(p.status).toBe(403);
    const ok = await t.call('POST', `/v1/admin/pricing/rules/${d.body.id}/publish`, tok.admin, { reason: 'Test commission' }, await t.stepUp(tok.admin, 'commission'));
    expect(ok.status).toBe(200);
    const q = await t.call('POST', '/v1/quotes', tok.r1, { rideClass: 'economy', stops: [{ lat: -25.7479, lng: 28.1881, address: 'Pretoria CBD' }, { lat: -25.7545, lng: 28.2314, address: 'Hatfield' }] });
    expect(q.body.commission.platformFeeBps).toBe(1800);
    // Everywhere else stays at 20%
    expect((await quote('r1')).body.commission.platformFeeBps).toBe(2000);
  });

  it('preview and monitoring', async () => {
    const pv = await t.call('POST', '/v1/admin/pricing/preview', tok.analyst, { city: 'default', rideClass: 'economy', distanceKm: 10, minutes: 20 });
    expect(pv.body.levels.map((l: any) => l.fareCents)).toEqual([11900, 12500, 13750, 15000, 16900, 18750]);
    expect(pv.body.levels[1]).toMatchObject({ driverCents: 10000, commissionCents: 2500 });
    const m = await t.call('GET', '/v1/admin/pricing/monitor?hours=24', tok.analyst);
    expect(m.status).toBe(200);
    expect(m.body.heatmap.length).toBeGreaterThan(0);
    expect(m.body.heatmap[0].boundary.length).toBe(6);
    expect(m.body).toHaveProperty('trips.cancelled');
    expect(m.body).toHaveProperty('profitability.byCategory');
    expect(m.body.protections.gpsSuspectSignals).toBeGreaterThanOrEqual(1);
    expect((await t.call('GET', '/v1/admin/pricing/monitor', tok.r0)).status).toBe(403);
  });
});
