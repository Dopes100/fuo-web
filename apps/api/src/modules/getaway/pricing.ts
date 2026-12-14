/**
 * FUO Getaway: holiday shuttle and private chauffeur packages. PURE pricing rules (no database).
 *
 * Standard prices (from the FUO Getaway brief):
 *   R7.00 per kilometre · R700 per driver accommodation night · R700 per driver service day.
 *
 * Every other number below is a PLACEHOLDER that FUO management must confirm before launch
 * (standby fee, toll estimate, parking estimate, local mileage, child seats, cancellation scale).
 * They live in platform_settings 'getaway_rules' and can be changed without a code release.
 *
 * All amounts are integer cents (ZAR). Prices shown to customers INCLUDE 15% VAT.
 */
import { assertCents, bpsOf } from '../../lib/money.js';

export type Arrangement = 'dedicated' | 'stay_park' | 'drop_collect' | 'one_way';
export type Accommodation = 'included' | 'customer';
export const ARRANGEMENTS: Arrangement[] = ['dedicated', 'stay_park', 'drop_collect', 'one_way'];

export const ARRANGEMENT_INFO: Record<Arrangement, { letter: string; name: string; summary: string }> = {
  dedicated: { letter: 'A', name: 'Dedicated holiday chauffeur', summary: 'Your driver stays with you and drives you every day within agreed service hours.' },
  stay_park: { letter: 'B', name: 'Stay, park & return', summary: 'Your driver stays nearby, the vehicle is parked securely, and extra trips are on request.' },
  drop_collect: { letter: 'C', name: 'Drop off & collect later', summary: 'Your driver drops you, goes home, and comes back to fetch you on your return date.' },
  one_way: { letter: 'D', name: 'One-way holiday transfer', summary: 'A single trip to your destination, with no return collection.' },
};

export interface GetawayRules {
  perKmCents: number;                 // R7.00 standard
  accommodationNightCents: number;    // R700
  serviceDayCents: number;            // R700
  perKmByCategory: Record<string, number>;   // optional override per vehicle category
  standbyDayCents: number;            // B only: each idle day at the destination. PLACEHOLDER
  localKmPerDay: number;              // A: estimated holiday driving per full day at the destination. PLACEHOLDER
  tollCentsPerKm: number;             // estimate on all kilometres driven. PLACEHOLDER (real tolls depend on the route)
  parkingDayCents: number;            // A and B: estimated parking per day at the destination. PLACEHOLDER
  childSeatCents: number;             // per child seat, per booking. PLACEHOLDER
  maxDrivingKmPerDay: number;         // driver safety: more than this needs an overnight stop
  maxServiceHoursPerDay: number;      // dedicated chauffeur: longest agreed service day
  minLeadDays: number;                // bookings at least this many days before departure
  vatBps: number;                     // 15% VAT, already included in every price
  payDeadlineHours: number;           // contributors pay within this many hours of the booking...
  payDeadlineBeforeDepartureHours: number; // ...and never later than this before departure
  cancellation: { minDaysBefore: number; refundBps: number }[];   // sorted, first match wins. PLACEHOLDER
}

export const DEFAULT_GETAWAY_RULES: GetawayRules = {
  perKmCents: 700,
  accommodationNightCents: 70000,
  serviceDayCents: 70000,
  perKmByCategory: {},
  standbyDayCents: 35000,
  localKmPerDay: 60,
  tollCentsPerKm: 30,
  parkingDayCents: 5000,
  childSeatCents: 15000,
  maxDrivingKmPerDay: 700,
  maxServiceHoursPerDay: 10,
  minLeadDays: 5,
  vatBps: 1500,
  payDeadlineHours: 72,
  payDeadlineBeforeDepartureHours: 48,
  cancellation: [
    { minDaysBefore: 7, refundBps: 10000 },
    { minDaysBefore: 2, refundBps: 7500 },
    { minDaysBefore: 0, refundBps: 5000 },
  ],
};

export interface Category { key: string; name: string; models: string[]; passengers: number; bags: number; aircon: boolean; amenities: string[]; suitedTo: string }

/** Only shuttle-type vehicles. Ordinary economy cars, motorcycles, delivery vehicles and trucks are never offered. */
export const CATEGORIES: Category[] = [
  { key: 'bakkie_4x4', name: '4×4 Double Cab Bakkie', models: ['Ford Ranger', 'Toyota Hilux', 'Isuzu D-Max', 'Volkswagen Amarok'], passengers: 4, bags: 6, aircon: true,
    amenities: ['Lockable luggage canopy', '4×4 for gravel and game roads', 'USB charging'], suitedTo: 'Adventure, safari, camping, rural destinations and extra luggage' },
  { key: 'suv_4x4', name: 'SUV / 4×4', models: ['Toyota Fortuner', 'Ford Everest', 'Toyota Land Cruiser'], passengers: 6, bags: 4, aircon: true,
    amenities: ['Third-row seats', 'Rear air vents', 'USB charging'], suitedTo: 'Family holidays, long-distance travel and comfortable road trips' },
  { key: 'exec_shuttle', name: 'Executive Shuttle', models: ['Toyota Quantum', 'Mercedes-Benz Sprinter'], passengers: 13, bags: 13, aircon: true,
    amenities: ['Reclining seats', 'Large luggage space', 'USB charging'], suitedTo: 'Larger families, groups of friends and corporate travel' },
  { key: 'vip_vclass', name: 'VIP V-Class', models: ['Mercedes-Benz V250', 'Mercedes-Benz V300'], passengers: 7, bags: 6, aircon: true,
    amenities: ['Leather captain seats', 'Wi-Fi', 'Chilled water', 'Privacy glass'], suitedTo: 'Luxury holidays, executive travel and premium private chauffeur service' },
];
export const categoryOf = (k: string) => CATEGORIES.find((c) => c.key === k);

/** Categories that fit the group. Children count as passengers (every person needs a seat). */
export function eligibleCategories(passengers: number, bags: number) {
  return CATEGORIES.map((c) => ({ ...c, fits: c.passengers >= passengers && c.bags >= bags,
    reason: c.passengers < passengers ? `Seats ${c.passengers} passengers` : c.bags < bags ? `Takes ${c.bags} bags` : null }));
}

/** Calendar nights between two dates in the given time zone (departure 3 Jan, return 7 Jan = 4 nights). */
export function nightsBetween(depart: Date, ret: Date, timeZone = 'Africa/Johannesburg') {
  const day = (d: Date) => { const s = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); return Date.parse(s + 'T00:00:00Z') / 86400000; };
  return day(ret) - day(depart);
}

export interface QuoteInput {
  category: string;
  outboundKm: number;          // pickup → stopovers → destination
  returnKm: number;            // destination → pickup (ignored for one-way)
  departAt: Date;
  returnAt: Date | null;       // null only for one-way
  accommodation: Accommodation;
  childSeats: number;
  localKm?: number;            // A: the customer's own estimate replaces localKmPerDay × days
  extraServiceDays?: number;   // B: days they expect to ask for extra trips
  extraKm?: number;            // B: kilometres of those extra trips
  timeZone?: string;
}

export interface Line { key: string; label: string; qty: number; unitCents: number; cents: number; to: 'driver_commissionable' | 'driver_full' | 'pass_through' }
export interface Quote {
  arrangement: Arrangement; available: boolean; unavailableReason?: string;
  days: number; nights: number;
  km: { outbound: number; return: number; empty: number; local: number; total: number };
  serviceDays: number; accommodationNights: number; enRouteNights: number; standbyDays: number;
  lines: Line[]; totalCents: number; vatCents: number;
  driver: { commissionableCents: number; platformFeeCents: number; allowanceCents: number; reimbursedCents: number; payoutCents: number };
  notes: string[];
}

const daysFor = (km: number, max: number) => (km > 0 ? Math.ceil(km / max) : 0);

export function quote(arr: Arrangement, inp: QuoteInput, rules: GetawayRules, platformFeeBps: number): Quote {
  const tz = inp.timeZone ?? 'Africa/Johannesburg';
  const out = Math.max(0, Math.round(inp.outboundKm)), back = Math.max(0, Math.round(inp.returnKm));
  const perKm = rules.perKmByCategory[inp.category] ?? rules.perKmCents;
  const max = rules.maxDrivingKmPerDay;
  const nights = arr === 'one_way' || !inp.returnAt ? 0 : Math.max(0, nightsBetween(inp.departAt, inp.returnAt, tz));
  const days = nights + 1;
  const outDays = daysFor(out, max), backDays = daysFor(back, max);
  const notes: string[] = [];
  let kmOut = out, kmBack = back, empty = 0, local = 0, serviceDays = 0, accNights = 0, enRoute = 0, standby = 0, parkingDays = 0;
  let available = true, why: string | undefined;

  if (arr !== 'one_way' && !inp.returnAt) { available = false; why = 'Choose a return date'; }
  if (arr === 'dedicated') {
    const destDays = Math.max(0, days - outDays - backDays);
    local = inp.localKm != null ? Math.max(0, Math.round(inp.localKm)) : destDays * rules.localKmPerDay;
    serviceDays = days;
    accNights = nights;                                   // the driver sleeps away from home every night
    enRoute = Math.max(0, outDays - 1) + Math.max(0, backDays - 1);
    parkingDays = destDays;
    notes.push(`Driver works up to ${rules.maxServiceHoursPerDay} hours a day, with breaks. Not a 24-hour service.`);
  } else if (arr === 'stay_park') {
    local = Math.max(0, Math.round(inp.extraKm ?? 0));
    const extra = Math.max(0, Math.round(inp.extraServiceDays ?? 0));
    serviceDays = Math.min(days, outDays + backDays + extra);
    accNights = nights;
    enRoute = Math.max(0, outDays - 1) + Math.max(0, backDays - 1);
    standby = Math.max(0, days - serviceDays);
    parkingDays = Math.max(0, days - outDays - backDays);
    notes.push('Extra trips during the holiday depend on the driver being available.');
    if (standby) notes.push(`Standby fee: R${(rules.standbyDayCents / 100).toFixed(2)} for each day the driver waits without driving.`);
  } else if (arr === 'drop_collect') {
    empty = out + back;                                   // driver goes home empty, then comes back empty
    const dropTrip = daysFor(out * 2, max), collectTrip = daysFor(back * 2, max);
    serviceDays = dropTrip + collectTrip;
    enRoute = Math.max(0, dropTrip - 1) + Math.max(0, collectTrip - 1);
    accNights = enRoute;                                  // no allowance while the customer is on holiday
    if (dropTrip + collectTrip > days + 1) { available = false; why = 'The holiday is too short for the driver to go home and come back. Choose A or B.'; }
    notes.push('The driver goes home after dropping you off and drives back to collect you. Empty kilometres are charged.');
  } else {
    kmBack = 0;
    empty = out;                                          // vehicle repositioning back to base
    const trip = daysFor(out * 2, max);
    serviceDays = trip;
    enRoute = Math.max(0, trip - 1);
    accNights = enRoute;
    notes.push('No return collection is booked. The vehicle drives back to its base empty, which is charged.');
  }
  if (inp.accommodation === 'customer' && (arr === 'dedicated' || arr === 'stay_park')) {
    accNights = enRoute;                                  // customer hosts the driver at the destination; overnight stops on the road are still paid
    notes.push('You provide the driver\'s private room, with a bed, bathroom access and privacy. The driver must accept this before the booking is confirmed.');
  }
  const kmTotal = kmOut + kmBack + empty + local;
  const L = (key: string, label: string, qty: number, unit: number, to: Line['to']): Line => ({ key, label, qty, unitCents: unit, cents: Math.round(qty * unit), to });
  const lines: Line[] = [
    L('km_outbound', 'Outbound journey', kmOut, perKm, 'driver_commissionable'),
    ...(kmBack ? [L('km_return', 'Return journey', kmBack, perKm, 'driver_commissionable')] : []),
    ...(empty ? [L('km_empty', arr === 'one_way' ? 'Vehicle repositioning (empty)' : 'Driver going home and coming back (empty)', empty, perKm, 'driver_commissionable')] : []),
    ...(local ? [L('km_local', arr === 'dedicated' ? 'Estimated holiday driving' : 'Extra trips during the holiday', local, perKm, 'driver_commissionable')] : []),
    L('service_days', 'Driver service days', serviceDays, rules.serviceDayCents, 'driver_commissionable'),
    ...(standby ? [L('standby', 'Driver standby days', standby, rules.standbyDayCents, 'driver_commissionable')] : []),
    ...(accNights ? [L('accommodation', 'Driver accommodation nights', accNights, rules.accommodationNightCents, 'driver_full')] : []),
    ...(inp.childSeats ? [L('child_seats', 'Child seats', inp.childSeats, rules.childSeatCents, 'driver_commissionable')] : []),
    L('tolls', 'Toll fees (estimate)', kmTotal, rules.tollCentsPerKm, 'pass_through'),
    ...(parkingDays && rules.parkingDayCents ? [L('parking', 'Parking (estimate)', parkingDays, rules.parkingDayCents, 'pass_through')] : []),
  ].filter((l) => l.cents > 0 || l.key === 'km_outbound');
  for (const l of lines) assertCents(l.cents, l.key);
  const totalCents = lines.reduce((s, l) => s + l.cents, 0);
  const commissionable = lines.filter((l) => l.to === 'driver_commissionable').reduce((s, l) => s + l.cents, 0);
  const allowance = lines.filter((l) => l.to === 'driver_full').reduce((s, l) => s + l.cents, 0);
  const reimbursed = lines.filter((l) => l.to === 'pass_through').reduce((s, l) => s + l.cents, 0);
  const platformFee = bpsOf(commissionable, platformFeeBps);
  return {
    arrangement: arr, available, unavailableReason: why, days, nights,
    km: { outbound: kmOut, return: kmBack, empty, local, total: kmTotal },
    serviceDays, accommodationNights: accNights, enRouteNights: enRoute, standbyDays: standby,
    lines, totalCents, vatCents: Math.round(totalCents * rules.vatBps / (10000 + rules.vatBps)),
    driver: { commissionableCents: commissionable, platformFeeCents: platformFee, allowanceCents: allowance, reimbursedCents: reimbursed,
      payoutCents: commissionable - platformFee + allowance + reimbursed },
    notes,
  };
}

/** All four arrangements side by side, so the customer can see the difference. */
export function compare(inp: QuoteInput, rules: GetawayRules, platformFeeBps: number) {
  return ARRANGEMENTS.map((a) => ({ ...ARRANGEMENT_INFO[a], ...quote(a, inp, rules, platformFeeBps) }));
}

/** How much is refunded when the customer cancels `daysBefore` days before departure. */
export function refundBps(rules: GetawayRules, daysBefore: number) {
  const tier = [...rules.cancellation].sort((a, b) => b.minDaysBefore - a.minDaysBefore).find((t) => daysBefore >= t.minDaysBefore);
  return daysBefore < 0 ? 0 : tier?.refundBps ?? 0;
}

/** Split an amount by weights so the shares add up EXACTLY (largest remainders get the extra cents). */
export function allocateByWeights(amount: number, weights: number[]): number[] {
  assertCents(amount);
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0 || weights.some((w) => w < 0)) throw new Error('weights must be positive');
  const raw = weights.map((w) => (amount * w) / sum);
  const base = raw.map(Math.floor);
  let left = amount - base.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) { if (left <= 0) break; base[i]++; left--; }
  return base;
}
