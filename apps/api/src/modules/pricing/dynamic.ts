/**
 * FUO dynamic pricing: the pure calculation (no I/O). Every amount is in cents of the city's currency.
 * Inputs come from the server only (route distance and time from the routing provider, demand level from the
 * demand job, rules from the published version); nothing the rider's app sends can change a price.
 *
 * Order of the calculation for one category:
 *   1. standard fare  = (base + km × per km) × group size factor + min × per min + traffic delay + booking fee
 *        traffic delay = minutes slower than free-flow × rate, capped at a share of the distance fare
 *   2. competitor     = if FUO entered a benchmark for the category: aim for targetDiscount below it,
 *                       never cutting FUO's standard fare by more than maxCut
 *   3. demand level   × 0.95 / 1.00 / 1.10 / 1.20 / 1.35 / 1.50 (set by the demand job, smoothed)
 *   4. floors         = the highest of: minimum fare, minimum driver earnings (per trip, per km, per minute,
 *                       after commission) and FUO's operating cost per trip (covered by its commission)
 * The extras the rider chooses (child seat, pet, airport fixed fare, FUO Pass, wait-until-inside) are then added
 * by rules.ts exactly as before, and the floor is checked again on the final fare.
 */
import { z } from 'zod';
import { roundTo, type Cents } from '../../lib/money.js';
import { paxMultiplier, type RideClass } from './rules.js';

export const TIERS = ['low', 'normal', 'moderate', 'high', 'very_high', 'exceptional'] as const;
export type Tier = (typeof TIERS)[number];
export const tierIndex = (t: Tier) => TIERS.indexOf(t);

const cents = z.number().int().min(0).max(10_000_000);
const bps = z.number().int().min(0).max(10_000);

const Category = z.object({
  /** Override of ride_classes.base_cents / per_km_cents for this city (omit to use the class's own). */
  baseCents: cents.optional(), perKmCents: cents.optional(),
  perMinCents: cents.optional(), minFareCents: cents.optional(), bookingFeeCents: cents.optional(),
  /** false = this category never takes the demand level (VIP Escort, day hire are always excluded). */
  demand: z.boolean().optional(),
}).strict();

const Benchmark = z.object({
  baseCents: cents, perKmCents: cents, perMinCents: cents.default(0), minFareCents: cents.default(0),
  /** Where the figures come from and when they were observed: required, so nobody can enter numbers without a source. */
  source: z.string().trim().min(3).max(200), observedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict();

const Thresholds = z.object({ low: z.number().min(0), moderate: z.number().positive(), high: z.number().positive(), very_high: z.number().positive(), exceptional: z.number().positive() }).strict()
  .refine((t) => t.low < t.moderate && t.moderate < t.high && t.high < t.very_high && t.very_high < t.exceptional, 'Thresholds must rise from low to exceptional');
const Multipliers = z.object({ low: z.number(), normal: z.number(), moderate: z.number(), high: z.number(), very_high: z.number(), exceptional: z.number() }).strict()
  .refine((m) => TIERS.every((t, i) => m[t] >= 0.8 && m[t] <= 2 && (i === 0 || m[t] >= m[TIERS[i - 1]])), 'Multipliers must be 0.80-2.00 and must not fall as demand rises')
  .refine((m) => m.normal === 1, 'Normal demand must be 1.00');

export const CityRulesSchema = z.object({
  quoteTtlS: z.number().int().min(30).max(600),
  taxBps: bps, taxInclusive: z.literal(true),
  /** null = the platform setting (20%, the driver keeps 80%). The launch offer (10% on the first 20 rides) is applied when a driver accepts. */
  commissionBps: z.number().int().min(0).max(5000).nullable(),
  traffic: z.object({ freeFlowKmh: z.number().min(5).max(120), delayPerMinCents: cents, capBps: bps }).strict(),
  defaults: Category.required({ perMinCents: true, minFareCents: true, bookingFeeCents: true }).omit({ baseCents: true, perKmCents: true, demand: true }),
  categories: z.record(z.string().max(20), Category),
  demand: z.object({
    enabled: z.boolean(),
    h3Res: z.number().int().min(6).max(10), ringK: z.number().int().min(0).max(3),
    windowS: z.number().int().min(60).max(3600),
    /** Weight of this minute's reading in the rolling average (0.35 = about the last 3-5 minutes). */
    alpha: z.number().gt(0).max(1),
    /** A zone's level changes at most once in this time, and by one step at a time. */
    minAdjustS: z.number().int().min(60).max(3600), maxStepTiers: z.number().int().min(1).max(5),
    hysteresisBps: bps,
    /** Below this many different riders in the zone, demand can never go above normal (one rider cannot raise prices). */
    minRequests: z.number().int().min(1).max(100),
    /** "Low" needs at least this many free drivers nearby. */
    lowMinDrivers: z.number().int().min(0).max(100),
    unfulfilledWeight: z.number().min(0).max(10),
    etaTargetS: z.number().int().min(60).max(3600),
    staleAfterS: z.number().int().min(60).max(3600),
    thresholds: Thresholds, multipliers: Multipliers,
    /** Highest level allowed in this city (an admin can cap it below exceptional). */
    maxTier: z.enum(TIERS),
    excludedClasses: z.array(z.string().max(20)).max(50),
    /** Peak hours (city local time). They feed the forecast shown to admins and drivers ONLY; they never raise a price. */
    peakHours: z.array(z.object({ days: z.array(z.number().int().min(0).max(6)).min(1), from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/) }).strict()).max(20),
  }).strict(),
  competitor: z.object({
    targetDiscountBps: z.number().int().min(0).max(5000),
    maxCutBps: z.number().int().min(0).max(5000),
    benchmarks: z.record(z.string().max(20), Benchmark),
  }).strict(),
  floors: z.object({
    minDriverEarningsCents: cents, minDriverPerKmCents: cents, minDriverPerMinCents: cents,
    /** FUO's cost per trip (payment fees, support, insurance share): FUO's commission must cover it. */
    operatingCostPerTripCents: cents,
  }).strict(),
}).strict();
export type CityRules = z.infer<typeof CityRulesSchema>;
export type CategoryRule = z.infer<typeof Category>;

/** Built-in defaults. Every city's published rules are merged over these. */
export const DEFAULT_CITY_RULES: CityRules = {
  quoteTtlS: 120,
  taxBps: 1500, taxInclusive: true,
  commissionBps: null,
  // The default routing estimate assumes 30 km/h in town, so a route at that speed carries no traffic charge.
  traffic: { freeFlowKmh: 30, delayPerMinCents: 100, capBps: 1500 },
  defaults: { perMinCents: 0, minFareCents: 2000, bookingFeeCents: 0 },
  categories: {
    saver: { minFareCents: 2000 }, economy: { minFareCents: 2500 }, electric: { minFareCents: 2500 },
    premium: { minFareCents: 4000 }, business: { minFareCents: 5500 }, shuttle: { minFareCents: 5000 },
    exec: { minFareCents: 12000 }, dmc: { minFareCents: 10000 },
    parcel: { minFareCents: 2500 }, bike: { minFareCents: 1800 }, bakkie: { minFareCents: 6000 }, van: { minFareCents: 8000 },
  },
  demand: {
    enabled: true, h3Res: 8, ringK: 1, windowS: 600, alpha: 0.35, minAdjustS: 300, maxStepTiers: 1, hysteresisBps: 1000,
    minRequests: 4, lowMinDrivers: 4, unfulfilledWeight: 2, etaTargetS: 360, staleAfterS: 300,
    thresholds: { low: 0.25, moderate: 1.2, high: 1.6, very_high: 2.2, exceptional: 3 },
    multipliers: { low: 0.95, normal: 1, moderate: 1.1, high: 1.2, very_high: 1.35, exceptional: 1.5 },
    maxTier: 'exceptional',
    excludedClasses: ['escort'],
    peakHours: [{ days: [1, 2, 3, 4, 5], from: '06:30', to: '09:00' }, { days: [1, 2, 3, 4, 5], from: '16:00', to: '18:30' }],
  },
  // No benchmarks: FUO enters observed prices of comparable services per city and category, with their source.
  competitor: { targetDiscountBps: 1200, maxCutBps: 2000, benchmarks: {} },
  floors: { minDriverEarningsCents: 1500, minDriverPerKmCents: 0, minDriverPerMinCents: 0, operatingCostPerTripCents: 300 },
};

/** Merge a stored (partial) version over the defaults and validate the result. Throws a ZodError when invalid. */
export function resolveRules(stored: unknown): CityRules {
  const s = (stored ?? {}) as any, d = DEFAULT_CITY_RULES;
  const merged = {
    ...d, ...s,
    traffic: { ...d.traffic, ...(s.traffic ?? {}) },
    defaults: { ...d.defaults, ...(s.defaults ?? {}) },
    categories: { ...d.categories, ...(s.categories ?? {}) },
    demand: { ...d.demand, ...(s.demand ?? {}), thresholds: { ...d.demand.thresholds, ...(s.demand?.thresholds ?? {}) }, multipliers: { ...d.demand.multipliers, ...(s.demand?.multipliers ?? {}) } },
    competitor: { ...d.competitor, ...(s.competitor ?? {}), benchmarks: { ...d.competitor.benchmarks, ...(s.competitor?.benchmarks ?? {}) } },
    floors: { ...d.floors, ...(s.floors ?? {}) },
  };
  return CityRulesSchema.parse(merged);
}

export function categoryRule(r: CityRules, cls: RideClass) {
  const c = r.categories[cls.key] ?? {};
  return {
    baseCents: c.baseCents ?? cls.base_cents, perKmCents: c.perKmCents ?? cls.per_km_cents,
    perMinCents: c.perMinCents ?? r.defaults.perMinCents, minFareCents: c.minFareCents ?? r.defaults.minFareCents,
    bookingFeeCents: c.bookingFeeCents ?? r.defaults.bookingFeeCents,
    demand: c.demand !== false && !r.demand.excludedClasses.includes(cls.key),
  };
}

/** Demand level for a pressure reading (riders per free driver, adjusted for pickup times and failed requests). */
export function tierFor(pressure: number, t: CityRules['demand']['thresholds']): Tier {
  if (pressure >= t.exceptional) return 'exceptional';
  if (pressure >= t.very_high) return 'very_high';
  if (pressure >= t.high) return 'high';
  if (pressure >= t.moderate) return 'moderate';
  if (pressure < t.low) return 'low';
  return 'normal';
}

export interface ZoneReading { requests: number; drivers: number; unfulfilled: number; pickupEtaS: number | null }
/** This minute's pressure: (riders + weight × failed requests) / free drivers, raised when pickups take longer than the target. */
export function pressureOf(z: ZoneReading, d: CityRules['demand']): number {
  const base = (z.requests + d.unfulfilledWeight * z.unfulfilled) / Math.max(1, z.drivers);
  const eta = z.pickupEtaS ?? 0;
  const etaFactor = eta > d.etaTargetS ? Math.min(1.5, 1 + ((eta - d.etaTargetS) / d.etaTargetS) * 0.5) : 1;
  return Math.round(base * etaFactor * 1000) / 1000;
}

export interface ZoneState { tier: Tier; pressureAvg: number; tierChangedAt: Date; updatedAt: Date }
export interface StepResult { tier: Tier; pressureAvg: number; changed: boolean; target: Tier; guards: Record<string, boolean | string> }

/**
 * One step of the zone's demand level, run every minute. Rolling average, then the protections:
 *  - too few different riders            -> never above normal (one person or a few cannot raise prices)
 *  - "low" needs enough free drivers
 *  - hysteresis around each threshold    -> no flicker between two levels
 *  - at most maxStepTiers per change, and only every minAdjustS -> no sudden jumps
 *  - the city's maxTier cap
 */
export function stepZone(prev: ZoneState | null, z: ZoneReading, d: CityRules['demand'], now: Date): StepResult {
  const reading = pressureOf(z, d);
  const fresh = !prev || now.getTime() - prev.updatedAt.getTime() > 5 * 60_000;
  const avg = Math.round((fresh ? reading : d.alpha * reading + (1 - d.alpha) * prev!.pressureAvg) * 1000) / 1000;
  const guards: Record<string, boolean | string> = {};
  const cur: Tier = prev?.tier ?? 'normal';
  // Hysteresis: judge the average as if it were a little closer to the current level.
  const h = d.hysteresisBps / 10000;
  const ci = tierIndex(cur);
  const up = tierFor(avg * (1 - h), d.thresholds), down = tierFor(avg * (1 + h), d.thresholds);
  let target: Tier = tierIndex(up) > ci ? up : tierIndex(down) < ci ? down : cur;
  if (tierIndex(target) > tierIndex('normal') && z.requests < d.minRequests) { target = 'normal'; guards.tooFewRiders = true; }
  if (target === 'low' && z.drivers < d.lowMinDrivers) { target = 'normal'; guards.lowNeedsDrivers = true; }
  if (tierIndex(target) > tierIndex(d.maxTier)) { target = d.maxTier; guards.cityCap = d.maxTier; }
  let next = cur;
  if (target !== cur) {
    const waited = !prev || now.getTime() - prev.tierChangedAt.getTime() >= d.minAdjustS * 1000;
    if (waited) {
      const dir = Math.sign(tierIndex(target) - ci);
      const steps = Math.min(d.maxStepTiers, Math.abs(tierIndex(target) - ci));
      next = TIERS[ci + dir * steps];
    } else guards.waitingMinInterval = true;
  }
  return { tier: next, pressureAvg: avg, changed: next !== cur, target, guards };
}

/** Is this local time inside one of the city's peak hours? (forecast only) */
export function isPeak(r: CityRules, at: Date, timeZone: string): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(at);
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.find((p) => p.type === 'weekday')!.value);
  const hm = `${parts.find((p) => p.type === 'hour')!.value.replace('24', '00')}:${parts.find((p) => p.type === 'minute')!.value}`;
  return r.demand.peakHours.some((p) => p.days.includes(wd) && hm >= p.from && hm < p.to);
}

export interface CoreInput {
  cls: RideClass; rules: CityRules; distanceM: number; durationS: number; pax: number;
  /** Demand multiplier for the pickup zone (1 when none). */
  multiplier: number;
  /** The STANDARD commission of the city (the launch offer is FUO's cost, so floors use the standard rate). */
  commissionBps: number;
}
export interface CoreResult {
  cents: Cents;
  multiplierApplied: number;
  highDemand: boolean;
  detail: {
    km: number; min: number; distanceCents: Cents; timeCents: Cents; trafficCents: Cents; bookingFeeCents: Cents;
    standardCents: Cents; competitor: null | { benchmarkCents: Cents; targetCents: Cents; adjustCents: Cents; source: string; observedOn: string };
    afterDemandCents: Cents; floorCents: Cents; floorReason: string | null;
  };
}

/** Floor for a fare: minimum fare, minimum driver earnings after commission, FUO's operating cost. */
export function floorFor(rules: CityRules, cat: ReturnType<typeof categoryRule>, km: number, min: number, commissionBps: number) {
  const keep = 1 - commissionBps / 10000;
  const f = rules.floors;
  const options: [number, string][] = [
    [cat.minFareCents, 'minimum_fare'],
    [keep > 0 ? f.minDriverEarningsCents / keep : 0, 'driver_minimum'],
    [keep > 0 ? (f.minDriverPerKmCents * km + f.minDriverPerMinCents * min) / keep : 0, 'driver_rate'],
    [commissionBps > 0 ? f.operatingCostPerTripCents / (commissionBps / 10000) : 0, 'operating_cost'],
  ];
  const [cents, reason] = options.reduce((a, b) => (b[0] > a[0] ? b : a));
  // Round UP to the 50 cents, so rounding never takes a fare below its floor.
  return { cents: Math.ceil(Math.round(cents) / 50) * 50, reason };
}

export function priceCore(i: CoreInput): CoreResult {
  const r = i.rules, cat = categoryRule(r, i.cls);
  const km = i.distanceM / 1000, min = i.durationS / 60;
  const distanceCents = (cat.baseCents + km * cat.perKmCents) * paxMultiplier(i.cls.key, i.pax);
  const timeCents = cat.perMinCents * min;
  const freeMin = (km / r.traffic.freeFlowKmh) * 60;
  const trafficCents = Math.min(Math.max(0, min - freeMin) * r.traffic.delayPerMinCents, (distanceCents * r.traffic.capBps) / 10000);
  const standard = distanceCents + timeCents + trafficCents + cat.bookingFeeCents;

  let afterCompetitor = standard;
  let competitor: CoreResult['detail']['competitor'] = null;
  const b = r.competitor.benchmarks[i.cls.key];
  if (b) {
    const bench = Math.max(b.minFareCents, b.baseCents + km * b.perKmCents + min * b.perMinCents);
    const target = bench * (1 - r.competitor.targetDiscountBps / 10000);
    // Only ever lowers FUO's price towards the target, and by no more than maxCut.
    if (standard > target) afterCompetitor = Math.max(target, standard * (1 - r.competitor.maxCutBps / 10000));
    competitor = { benchmarkCents: Math.round(bench), targetCents: Math.round(target), adjustCents: Math.round(afterCompetitor - standard), source: b.source, observedOn: b.observedOn };
  }

  const m = r.demand.enabled && cat.demand ? i.multiplier : 1;
  const afterDemand = afterCompetitor * m;
  const floor = floorFor(r, cat, km, min, i.commissionBps);
  const rounded = roundTo(afterDemand, 50);
  const floored = rounded < floor.cents;
  return {
    cents: floored ? floor.cents : rounded,
    multiplierApplied: m, highDemand: m > 1,
    detail: {
      km: Math.round(km * 100) / 100, min: Math.round(min * 10) / 10,
      distanceCents: Math.round(distanceCents), timeCents: Math.round(timeCents), trafficCents: Math.round(trafficCents), bookingFeeCents: cat.bookingFeeCents,
      standardCents: Math.round(standard), competitor, afterDemandCents: Math.round(afterDemand),
      floorCents: floor.cents, floorReason: floored ? floor.reason : null,
    },
  };
}

/** Tax already included in a price (South African VAT is included in the fare). */
export const taxIncluded = (totalCents: Cents, taxBps: number): Cents => Math.round(totalCents - totalCents / (1 + taxBps / 10000));
