/**
 * FUO pricing rules: a faithful port of the prototype (index.html: fareOf, priceOf, hireQ, paxMul).
 * Pure functions, no I/O, all amounts in cents. Covered by test/pricing.test.ts.
 *
 * Prototype (rands)                                  This file (cents)
 *   fareOf = round((base + km*rate) * paxMul * 2)/2    -> roundTo(..., 50)
 *   + R30 per child seat, + R25 pet (rides only)       -> rules.childSeatCents / petCents
 *   airport trips rounded to R5 ("Fixed")              -> rules.airportRoundCents
 *   FUO Pass x0.9                                      -> rules.passDiscountBps
 *   final round to R0.50                               -> roundTo(..., 50)
 *   VIP Escort: R2,000 base + km × R45 × escort vehicles -> escortFare(); no extras, no airport rounding, no Pass discount
 */
import { vipQuote, defaultVip, VIP_RULES, type VipOptions, type VipQuote } from './vip.js';
import { roundTo, splitFare, bpsOf, Cents } from '../../lib/money.js';

export interface RideClass {
  key: string; name: string; grp: 'ride' | 'delivery';
  seats: number | null; max_kg: number | null; base_cents: number; per_km_cents: number;
}

export interface PriceRules {
  childSeatCents: number;      // 3000
  petCents: number;            // 2500
  airportRoundCents: number;   // 500
  passDiscountBps: number;     // 1000 = 10%
  waitingFeeCents: number;     // 1000, 100% to the driver
  roundCents: number;          // 50
  maxPax: Record<string, number>;   // business 6, exec 5, shuttle 13
  escortBaseCents: number;          // 200000: FUO VIP Escort base fare per booking, always paid
  hire: {
    execHourlyCents: number;        // 45000
    shuttleSmallHourlyCents: number;// 32000 (up to 8 people)
    shuttleLargeHourlyCents: number;// 38000 (9-13 people)
    shuttleSmallMaxPax: number;     // 8
    overnightCents: number;         // 85000 per night
    discount3DaysBps: number;       // 500
    discount7DaysBps: number;       // 1000
    includedKmPerDay: number;       // 150
    extraKmCents: Record<string, number>; // exec 1100, shuttle 900
    overtimeMultiplierBps: number;  // 12500
    classes: string[];              // ['exec','shuttle']
  };
}

export const DEFAULT_RULES: PriceRules = {
  childSeatCents: 3000, petCents: 2500, airportRoundCents: 500, passDiscountBps: 1000,
  waitingFeeCents: 1000, roundCents: 50,
  maxPax: { business: 6, exec: 5, shuttle: 13 },
  escortBaseCents: 200000,
  hire: {
    execHourlyCents: 45000, shuttleSmallHourlyCents: 32000, shuttleLargeHourlyCents: 38000, shuttleSmallMaxPax: 8,
    overnightCents: 85000, discount3DaysBps: 500, discount7DaysBps: 1000, includedKmPerDay: 150,
    extraKmCents: { exec: 1100, shuttle: 900 }, overtimeMultiplierBps: 12500, classes: ['exec', 'shuttle'],
  },
};

/** Group-size multiplier (prototype paxMul). Business 5-6 people = 7-seater (+25%); shuttle up to 8 = Kombi (-18%). */
export function paxMultiplier(cls: string, pax: number): number {
  if (cls === 'business') return pax > 4 ? 1.25 : 1;
  if (cls === 'shuttle') return pax <= 8 ? 0.82 : 1;
  return 1;
}

export function clampPax(cls: string, pax: number, rules = DEFAULT_RULES): number {
  const max = rules.maxPax[cls];
  return max ? Math.min(max, Math.max(1, Math.floor(pax || 1))) : 1;
}

/** Base distance fare (prototype fareOf). */
export function distanceFare(c: RideClass, distanceM: number, pax: number, rules = DEFAULT_RULES): Cents {
  const km = distanceM / 1000;
  return roundTo((c.base_cents + km * c.per_km_cents) * paxMultiplier(c.key, pax), rules.roundCents);
}

export interface TripOptions {
  childSeats?: number; pet?: boolean; wheelchair?: boolean; assist?: boolean;
  womenOnly?: boolean; waitUntilInside?: boolean; recordAudio?: boolean;
  /** FUO VIP Escort only: how many escort vehicles follow the client's car (1-3). */
  escortVehicles?: number;
  /** FUO VIP Escort & Protection choices (service, booking type, officers, extras...). Without it: point-to-point, 1 officer. */
  vip?: VipOptions;
}
export interface HireRequest { days: number; hoursPerDay: number; overnight: boolean }

export interface QuoteInput {
  cls: RideClass; distanceM: number; pax: number; options: TripOptions;
  isAirport: boolean; passActive: boolean; hire?: HireRequest | null; platformFeeBps: number;
  /** Dynamic pricing (dynamic.ts): the trip fare before extras, replacing the plain distance fare. */
  core?: { cents: Cents; label: string } | null;
  /** Dynamic pricing: the fare (before the waiting fee) never ends below this (minimum fare, driver earnings, cost). */
  floorCents?: Cents;
}

export interface Line { code: string; label: string; cents: Cents }
export interface QuoteResult {
  fareCents: Cents;           // commissionable fare
  waitingFeeCents: Cents;     // 100% driver
  totalCents: Cents;          // what the rider pays (before tip)
  lines: Line[];              // every line shown to the rider
  fixed: boolean;             // airport fixed fare
  hire?: ReturnType<typeof hireQuote>;
  commission: { platformFeeBps: number; platformFeeCents: Cents; driverCents: Cents };
  /** FUO VIP Escort & Protection: full breakdown, what needs a quotation and what needs provider approval. */
  vip?: VipQuote;
}

export const ESCORT_CLASS = 'escort';
export const ESCORT_MAX_VEHICLES = 3;
export function clampEscortVehicles(n: number | undefined): number {
  return Math.min(ESCORT_MAX_VEHICLES, Math.max(1, Math.floor(n || 1)));
}
/** FUO VIP Escort (prototype priceOf for 'escort'): R2,000 base per booking + per_km_cents (R45) × km × escort vehicles, rounded to R0.50. */
export function escortFare(c: RideClass, distanceM: number, vehicles: number, rules = DEFAULT_RULES): Cents {
  return rules.escortBaseCents + roundTo((c.base_cents + (distanceM / 1000) * c.per_km_cents) * clampEscortVehicles(vehicles), rules.roundCents);
}

/** Multi-day hire (prototype hireQ). Executive Shuttle and Shuttle only. */
export function hireQuote(cls: string, pax: number, h: HireRequest, rules = DEFAULT_RULES) {
  const R = rules.hire;
  if (!R.classes.includes(cls)) throw new Error(`${cls} cannot be hired by the day`);
  if (!(h.days >= 1 && h.days <= 30 && h.hoursPerDay >= 1 && h.hoursPerDay <= 14)) throw new Error('Hire days must be 1-30 and hours 1-14');
  const rate = cls === 'exec' ? R.execHourlyCents : pax <= R.shuttleSmallMaxPax ? R.shuttleSmallHourlyCents : R.shuttleLargeHourlyCents;
  const day = rate * h.hoursPerDay;
  const nights = h.overnight ? Math.max(0, h.days - 1) : 0;
  const accommodation = nights * R.overnightCents;
  const subtotal = day * h.days + accommodation;
  const discBps = h.days >= 7 ? R.discount7DaysBps : h.days >= 3 ? R.discount3DaysBps : 0;
  const discount = roundTo((subtotal * discBps) / 10000, rules.roundCents);
  return {
    hourlyCents: rate, dayCents: day, days: h.days, hoursPerDay: h.hoursPerDay, nights, accommodationCents: accommodation,
    subtotalCents: subtotal, discountBps: discBps, discountCents: discount, totalCents: subtotal - discount,
    includedKm: R.includedKmPerDay * h.days, extraKmCents: R.extraKmCents[cls] ?? 0,
    overtimeHourlyCents: Math.round((rate * R.overtimeMultiplierBps) / 10000 / 100) * 100,
  };
}

/** Full rider price (prototype priceOf) plus the commission disclosure. */
export function quote(i: QuoteInput, rules = DEFAULT_RULES): QuoteResult {
  const isDelivery = i.cls.grp === 'delivery';
  const pax = clampPax(i.cls.key, i.pax, rules);
  const lines: Line[] = [];
  let fare: number;
  let hire: ReturnType<typeof hireQuote> | undefined;
  let fixed = false;
  let vip: VipQuote | undefined;

  if (i.cls.key === ESCORT_CLASS) {
    if (i.hire) throw new Error(`${i.cls.name} cannot be hired by the day`);
    vip = vipQuote(i.options.vip ?? defaultVip(clampEscortVehicles(i.options.escortVehicles)), i.distanceM, i.cls.per_km_cents, { ...VIP_RULES, baseCents: rules.escortBaseCents });
    fare = vip.totalCents;
    for (const l of vip.lines) lines.push({ code: l.code, label: l.cents === null ? `${l.label} · quoted by the security provider` : l.label, cents: l.cents ?? 0 });
  } else if (i.hire) {
    hire = hireQuote(i.cls.key, pax, i.hire, rules);
    fare = hire.totalCents;
    lines.push({ code: 'hire', label: `${hire.days} day${hire.days > 1 ? 's' : ''} × ${hire.hoursPerDay} h at R${hire.hourlyCents / 100}/h`, cents: hire.dayCents * hire.days });
    if (hire.nights) lines.push({ code: 'overnight', label: `Driver overnight · ${hire.nights} × R${rules.hire.overnightCents / 100}`, cents: hire.accommodationCents });
    if (hire.discountCents) lines.push({ code: 'hire_discount', label: `Multi-day discount ${hire.discountBps / 100}%`, cents: -hire.discountCents });
  } else {
    const base = i.core ? i.core.cents : distanceFare(i.cls, i.distanceM, pax, rules);
    lines.push({ code: 'distance', label: i.core?.label ?? `${i.cls.name} · ${(i.distanceM / 1000).toFixed(1)} km${pax > 1 ? ` · ${pax} people` : ''}`, cents: base });
    let f = base;
    if (!isDelivery) {
      const seats = Math.max(0, Math.min(3, Math.floor(i.options.childSeats ?? 0)));
      if (seats) { f += seats * rules.childSeatCents; lines.push({ code: 'child_seat', label: seats > 1 ? `${seats} child seats` : 'Child seat', cents: seats * rules.childSeatCents }); }
      if (i.options.pet) { f += rules.petCents; lines.push({ code: 'pet', label: 'Pet', cents: rules.petCents }); }
    }
    if (i.isAirport && !isDelivery) {
      const r = roundTo(f, rules.airportRoundCents);
      if (r !== f) lines.push({ code: 'airport_fixed', label: 'Airport fixed fare rounding', cents: r - f });
      f = r; fixed = true;
    }
    if (i.passActive && !isDelivery) {
      const after = roundTo(f - bpsOf(f, rules.passDiscountBps), rules.roundCents);
      lines.push({ code: 'pass', label: `FUO Pass ${rules.passDiscountBps / 100}% off`, cents: after - f });
      f = after;
    }
    fare = roundTo(f, rules.roundCents);
    if (i.floorCents && fare < i.floorCents) {
      lines.push({ code: 'minimum', label: 'Minimum fare', cents: i.floorCents - fare });
      fare = i.floorCents;
    }
  }

  const waiting = !isDelivery && i.cls.key !== ESCORT_CLASS && i.options.waitUntilInside ? rules.waitingFeeCents : 0;
  if (waiting) lines.push({ code: 'waiting', label: 'Wait until you are inside (100% to your driver)', cents: waiting });
  const s = splitFare(fare, i.platformFeeBps, waiting);
  return {
    fareCents: fare, waitingFeeCents: waiting, totalCents: fare + waiting, lines, fixed, hire, vip,
    commission: { platformFeeBps: i.platformFeeBps, platformFeeCents: s.platformFee, driverCents: s.driverTotal },
  };
}
