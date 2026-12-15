/** Pure-logic tests: pricing (checked against the prototype's own formulas), money, states, dispatch rules. */
import { describe, it, expect } from 'vitest';
import { quote, distanceFare, hireQuote, paxMultiplier, DEFAULT_RULES, RideClass } from '../src/modules/pricing/rules.js';
import { splitFare, allocate, roundTo, bpsOf } from '../src/lib/money.js';
import { canTransition, checkPin, newPin } from '../src/modules/trips/stateMachine.js';
import { rankCandidates, reasonsToSkip, isNight, Candidate, TripNeeds } from '../src/modules/dispatch/eligibility.js';
import { tripPaymentLines } from '../src/modules/payments/ledger.js';
import data from '../../../db/seed/prototype-data.json' with { type: 'json' };

const classes: RideClass[] = data.rideClasses.map((c: any) => ({ key: c.key, name: c.name, grp: c.group, seats: c.seats, max_kg: c.maxKg, base_cents: c.baseCents, per_km_cents: c.perKmCents }));
const C = (k: string) => classes.find((c) => c.key === k)!;

// ---- The prototype's formulas, copied from index.html (in rands) ----
const P_paxMul = (k: string, n: number) => (k === 'business' ? (n > 4 ? 1.25 : 1) : k === 'shuttle' ? (n <= 8 ? 0.82 : 1) : 1);
const P_fareOf = (km: number, c: any, n: number) => Math.round((c.base + km * c.rate) * P_paxMul(c.k, n) * 2) / 2;
const P_priceOf = (km: number, c: any, n: number, o: any, air: boolean, pass: boolean) => {
  if (c.k === 'escort') return 2000 + Math.round((c.base + km * c.rate) * Math.min(3, Math.max(1, o.esc || 1)) * 2) / 2;   // VIP Escort: R2,000 base + per km × escort vehicles
  const pk = c.g.startsWith('Deliver');
  let f = P_fareOf(km, c, n) + (pk ? 0 : (o.child || 0) * 30 + (o.pet ? 25 : 0));
  if (air && !pk) f = Math.round(f / 5) * 5;
  if (pass && !pk) f *= 0.9;
  return Math.round(f * 2) / 2;
};
const P_hireQ = (k: string, n: number, h: any) => {
  const rate = k === 'exec' ? 450 : n <= 8 ? 320 : 380; const day = rate * h.hrs, nights = h.away ? Math.max(0, h.days - 1) : 0, acc = nights * 850, sub = day * h.days + acc,
    disc = h.days >= 7 ? 0.1 : h.days >= 3 ? 0.05 : 0, dv = Math.round(sub * disc * 2) / 2; return sub - dv;
};
const proto = (c: RideClass) => ({ k: c.key, base: c.base_cents / 100, rate: c.per_km_cents / 100, g: c.grp === 'delivery' ? 'Deliveries & Parcels' : 'Rides' });

describe('pricing matches the prototype', () => {
  it('ride class prices were carried over exactly', () => {
    expect(C('saver')).toMatchObject({ base_cents: 1200, per_km_cents: 850 });
    expect(C('exec')).toMatchObject({ base_cents: 9000, per_km_cents: 2700 });
    expect(C('electric')).toMatchObject({ base_cents: 1500, per_km_cents: 1150 });
    expect(C('escort')).toMatchObject({ base_cents: 0, per_km_cents: 4500, grp: 'ride' });
    expect(classes).toHaveLength(13);
  });

  it('5,000 random trips: same price as the prototype to the cent (except its floating-point half-cent errors)', () => {
    let floatEdge = 0;
    let seed = 42; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 5000; i++) {
      const c = classes[Math.floor(rnd() * classes.length)];
      const km = Math.round(rnd() * 600) / 10; // 0-60 km, 100 m steps like the prototype grid
      const n = 1 + Math.floor(rnd() * 13);
      const pax = DEFAULT_RULES.maxPax[c.key] ? Math.min(n, DEFAULT_RULES.maxPax[c.key]) : 1;
      const o = { childSeats: Math.floor(rnd() * 3), pet: rnd() < 0.3, escortVehicles: 1 + Math.floor(rnd() * 3) };
      const air = rnd() < 0.3, pass = rnd() < 0.3;
      const ours = quote({ cls: c, distanceM: km * 1000, pax, options: o, isAirport: air, passActive: pass, platformFeeBps: 1800 });
      const theirs = P_priceOf(km, proto(c), pax, { child: o.childSeats, pet: o.pet, esc: o.escortVehicles }, air, pass);
      const msg = `${c.key} ${km}km pax${pax} ${JSON.stringify(o)} air=${air} pass=${pass}`;
      // The prototype rounds in floating point: e.g. 59.3 × 24 = 1423.1999…, so an exact half (R1822.75)
      // rounds DOWN there. The new engine rounds exact halves up, as intended. Those cases differ by 50c.
      const raw = (c.base_cents / 100 + km * (c.per_km_cents / 100)) * (c.key === 'escort' ? o.escortVehicles : P_paxMul(c.key, pax)) * 2;
      const exactHalf = Math.abs(raw - Math.floor(raw) - 0.5) < 1e-6;
      if (exactHalf && ours.fareCents !== Math.round(theirs * 100)) { floatEdge++; expect(Math.abs(ours.fareCents - Math.round(theirs * 100)), msg).toBeLessThanOrEqual(50); }
      else expect(ours.fareCents, msg).toBe(Math.round(theirs * 100));
    }
    expect(floatEdge).toBeLessThan(100);   // rare (about 1%)
    console.log(`pricing parity: ${5000 - floatEdge}/5000 identical, ${floatEdge} differ by 50c where the prototype's float maths rounds an exact half down`);
  });

  it('known examples', () => {
    expect(distanceFare(C('saver'), 10000, 1)).toBe(9700);        // R12 + 10 km × R8.50
    expect(distanceFare(C('business'), 10000, 6)).toBe(34400);      // (R35 + 10 × R24) × 1.25 = R343.75 -> R344.00 (prototype rounds halves up)
    expect(paxMultiplier('shuttle', 8)).toBe(0.82);
    const air = quote({ cls: C('economy'), distanceM: 17300, pax: 1, options: {}, isAirport: true, passActive: false, platformFeeBps: 1800 });
    expect(air.fareCents % 500).toBe(0);
    expect(air.fixed).toBe(true);
  });

  it('FUO VIP Escort: R2,000 base + R45/km for each escort vehicle, nothing else added', () => {
    const q = (km: number, n: number, extra: Partial<Parameters<typeof quote>[0]> = {}) =>
      quote({ cls: C('escort'), distanceM: km * 1000, pax: 1, options: { escortVehicles: n }, isAirport: false, passActive: false, platformFeeBps: 1800, ...extra });
    expect(q(6, 1).fareCents).toBe(227000);            // R2,000 + 6 km × R45 (the client's example)
    expect(q(0, 1).fareCents).toBe(200000);            // the base is always paid
    expect(q(50, 1).fareCents).toBe(425000);           // R2,000 + 50 km × R45
    expect(q(50, 2).fareCents).toBe(650000);           // 2 escort vehicles: R2,000 + 50 × R90
    expect(q(50, 3).fareCents).toBe(875000);
    expect(q(50, 9).fareCents).toBe(875000);           // at most 3
    expect(q(12.3, 2).fareCents).toBe(310700);         // R2,000 + R1,107, same as the prototype screen
    expect(q(50, 1).lines).toEqual([
      { code: 'outbound', label: 'Outbound journey · 50.0 km × R45 × 1 escort vehicle', cents: 225000 },
      { code: 'protection', label: 'Point-to-point escort · distance-based, booking base R2,000, protection team included', cents: 200000 },
      { code: 'officers', label: 'Protection officers · 1 (1 standard, 0 armed)', cents: 0 },
      { code: 'vat', label: 'VAT 15% included · R554.35', cents: 0 },
    ]);
    // No child seats, pet fee, airport rounding, Pass discount or waiting fee on escorts.
    const x = q(7.3, 1, { options: { escortVehicles: 1, childSeats: 2, pet: true, waitUntilInside: true }, isAirport: true, passActive: true });
    expect(x.totalCents).toBe(232850);                 // R2,000 + 7.3 × R45 = R2,328.50, nothing added
    expect(x.fixed).toBe(false);
    expect(() => q(10, 1, { hire: { days: 2, hoursPerDay: 8, overnight: false } })).toThrow();
  });

  it('multi-day hire matches hireQ', () => {
    for (const k of ['exec', 'shuttle']) for (const n of [1, 5, 8, 9, 13]) for (const days of [1, 2, 3, 6, 7, 10]) for (const away of [false, true]) {
      if (k === 'exec' && n > 5) continue;
      const h = hireQuote(k, n, { days, hoursPerDay: 10, overnight: away });
      expect(h.totalCents).toBe(Math.round(P_hireQ(k, n, { days, hrs: 10, away }) * 100));
    }
    expect(hireQuote('exec', 4, { days: 3, hoursPerDay: 10, overnight: false }).totalCents).toBe(1282500); // R13,500 - 5%
    expect(() => hireQuote('saver', 1, { days: 1, hoursPerDay: 8, overnight: false })).toThrow();
  });

  it('deliveries never get child-seat, pet, airport or Pass adjustments', () => {
    const q = quote({ cls: C('parcel'), distanceM: 8000, pax: 1, options: { childSeats: 2, pet: true, waitUntilInside: true }, isAirport: true, passActive: true, platformFeeBps: 1800 });
    expect(q.lines.map((l) => l.code)).toEqual(['distance']);
    expect(q.fareCents).toBe(1500 + 8 * 700);
    expect(q.waitingFeeCents).toBe(0);
  });

  it('every quote line adds up to the total, and the split is disclosed', () => {
    const q = quote({ cls: C('premium'), distanceM: 12345, pax: 1, options: { childSeats: 1, pet: true, waitUntilInside: true }, isAirport: true, passActive: true, platformFeeBps: 1800 });
    expect(q.lines.reduce((s, l) => s + l.cents, 0)).toBe(q.totalCents);
    expect(q.commission.platformFeeCents + q.commission.driverCents).toBe(q.totalCents);
    expect(q.waitingFeeCents).toBe(1000);
  });
});

describe('money', () => {
  it('18% / 82% split: always adds up, driver share rounded half-up', () => {
    for (let fare = 0; fare <= 200000; fare += 37) {
      const s = splitFare(fare, 1800);
      expect(s.platformFee + s.driverFromFare).toBe(fare);
      expect(s.driverFromFare).toBe(Math.floor((fare * 8200 + 5000) / 10000));
    }
    expect(splitFare(10000, 1800)).toMatchObject({ platformFee: 1800, driverFromFare: 8200 });
    expect(splitFare(9700, 1800, 1500)).toMatchObject({ platformFee: 1746, driverTotal: 7954 + 1500 });
  });
  it('the fee is configurable', () => {
    expect(splitFare(10000, 1500).platformFee).toBe(1500);
    expect(splitFare(10000, 2000).platformFee).toBe(2000);
    expect(() => splitFare(100, 10001)).toThrow();
  });
  it('split fare loses no cent (prototype bug: R113.50 ÷ 3 = 3 × R37.83 = R113.49)', () => {
    expect(allocate(11350, 3)).toEqual([3784, 3783, 3783]);
    for (let a = 0; a < 5000; a += 7) for (let n = 1; n <= 5; n++) expect(allocate(a, n).reduce((x, y) => x + y, 0)).toBe(a);
  });
  it('refuses fractional cents', () => {
    expect(() => splitFare(10.5, 1800)).toThrow();
    expect(roundTo(1225, 50)).toBe(1250);
    expect(bpsOf(333, 1800)).toBe(60);
  });
  it('trip journal is balanced and the card fee is FUO’s cost, not the driver’s', () => {
    const lines = tripPaymentLines({ fareCents: 9700, waitingFeeCents: 1000, platformFeeBps: 1800, driverId: 'd', source: { kind: 'card', gatewayFeeCents: 410 } });
    expect(lines.reduce((s, l) => s + l.cents, 0)).toBe(0);
    expect(lines.find((l) => l.account === 'driver_payable:d')!.cents).toBe(-(7954 + 1000));
    expect(lines.find((l) => l.account === 'platform_revenue')!.cents).toBe(-1746);
    expect(lines.find((l) => l.account === 'gateway_fees')!.cents).toBe(410);
  });
});

describe('trip state machine and PIN', () => {
  it('allows the normal path only', () => {
    expect(canTransition('requested', 'offered', 'system')).toBe(true);
    expect(canTransition('offered', 'accepted', 'driver')).toBe(true);
    expect(canTransition('arrived', 'in_progress', 'driver')).toBe(true);
    expect(canTransition('requested', 'completed', 'driver')).toBe(false);
    expect(canTransition('in_progress', 'cancelled', 'rider')).toBe(false);   // only control room / admin
    expect(canTransition('in_progress', 'cancelled', 'security')).toBe(true);
    expect(canTransition('completed', 'cancelled', 'admin')).toBe(false);
  });
  it('PIN is never a palindrome, reversed PIN is duress', () => {
    for (let i = 0; i < 2000; i++) { const p = newPin((n) => Math.floor(Math.random() * n)); expect(p).toMatch(/^\d{4}$/); expect(p).not.toBe([...p].reverse().join('')); }
    expect(checkPin('1234', '1234')).toBe('ok');
    expect(checkPin('1234', '4321')).toBe('duress');
    expect(checkPin('1234', '1243')).toBe('wrong');
  });
});

describe('dispatch eligibility (prototype eligible())', () => {
  const base: Candidate = { driverId: 'a', rideClass: 'saver', online: true, locationAgeS: 5, distanceM: 1000, userStatus: 'active', approvalStatus: 'approved', docsOk: true, busy: false,
    seats: 4, gender: 'male', womenRidersOnly: false, avoidRedZonesAtNight: false, wheelchair: false, childSeat: false, pets: false };
  const need: TripNeeds = { rideClass: 'saver', pax: 1, riderGender: 'male', womenOnly: false, declined: [], pickupZone: 'green', isNight: false, options: {} };
  const L = { maxLocationAgeS: 60, radiusM: 8000 };
  it('each rule rejects with a reason', () => {
    expect(reasonsToSkip(base, need, L)).toEqual([]);
    expect(reasonsToSkip({ ...base, docsOk: false }, need, L)).toContain('documents_not_approved');
    expect(reasonsToSkip({ ...base, approvalStatus: 'pending' }, need, L)).toContain('not_approved');
    expect(reasonsToSkip(base, { ...need, womenOnly: true }, L)).toContain('rider_wants_woman_driver');
    expect(reasonsToSkip({ ...base, gender: 'female', womenRidersOnly: true }, need, L)).toContain('driver_takes_women_only');
    expect(reasonsToSkip({ ...base, avoidRedZonesAtNight: true }, { ...need, isNight: true, pickupZone: 'red' }, L)).toContain('driver_avoids_red_zone_at_night');
    expect(reasonsToSkip({ ...base, avoidRedZonesAtNight: true }, { ...need, isNight: false, pickupZone: 'red' }, L)).toEqual([]);
    expect(reasonsToSkip(base, { ...need, options: { childSeats: 1 } }, L)).toContain('needs_child_seat');
    expect(reasonsToSkip(base, { ...need, declined: ['a'] }, L)).toContain('already_declined');
    expect(reasonsToSkip({ ...base, locationAgeS: 120 }, need, L)).toContain('stale_location');
    expect(reasonsToSkip({ ...base, seats: 4 }, { ...need, pax: 5 }, L)).toContain('not_enough_seats');
  });
  it('prefers the right-sized vehicle, then the nearest', () => {
    const t = { ...need, rideClass: 'business', pax: 3 };
    const x7 = { ...base, driverId: 'x7', rideClass: 'business', seats: 6, distanceM: 300 };
    const x5 = { ...base, driverId: 'x5', rideClass: 'business', seats: 4, distanceM: 2000 };
    expect(rankCandidates([x7, x5], t, L).eligible.map((c) => c.driverId)).toEqual(['x5', 'x7']);
    expect(rankCandidates([x7, x5], { ...t, pax: 6 }, L).eligible.map((c) => c.driverId)).toEqual(['x7']);
  });
  it('night is 18:00-05:59 Johannesburg time', () => {
    expect(isNight(new Date('2026-12-14T16:30:00Z'))).toBe(true);   // 18:30 SAST
    expect(isNight(new Date('2026-12-14T10:00:00Z'))).toBe(false);  // 12:00 SAST
    expect(isNight(new Date('2026-12-14T03:59:00Z'))).toBe(true);   // 05:59 SAST
  });
});
