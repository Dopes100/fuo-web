/**
 * FUO VIP Escort & Protection: pricing and booking rules (pure; the same numbers are used in the prototype).
 *
 * Protection service fee by booking type:
 *   point_to_point  distance-based: R2,000 booking base (covers the protection team) + escort vehicles × km × R45
 *   return          as point_to_point, on the total return distance (outbound + return legs)
 *   hourly          R80 per officer per hour
 *   half_day        R400 per officer
 *   full_day        R780 per officer
 *   multi_day       R650 per officer per day, minimum 2 days
 * Armed protection: + R900 per armed officer per billing period (days for multi-day, otherwise the booking).
 * Waiting time (security standby at the destination, or waiting for a scheduled return): R80 per officer per hour.
 * Escort vehicles: the class rate (R45/km) × km × vehicles, for each leg driven.
 * Prices include VAT (15%); the VAT part is shown.
 *
 * Custom quotation needed: 5 or more officers, or any additional service without a set price.
 * Security-provider approval needed: armed protection, Executive Convoy, armoured vehicle.
 */
export type VipService = 'vehicle_escort' | 'protection_officer' | 'chauffeur_protection' | 'executive_convoy';
export type VipPurpose = 'personal' | 'airport' | 'business' | 'delegation' | 'event' | 'holiday' | 'long_distance' | 'other';
export type VipBookingType = 'point_to_point' | 'return' | 'hourly' | 'half_day' | 'full_day' | 'multi_day';
export type VipReturnMode = 'immediate' | 'standby' | 'scheduled' | 'different_date';
export type VipExtra = 'discreet' | 'meet_greet' | 'standby' | 'overnight' | 'armoured' | 'luggage' | 'chauffeur';

export interface VipOptions {
  service: VipService;
  purpose: VipPurpose;
  bookingType: VipBookingType;
  /** hourly: protection hours (1-24) */
  hours?: number;
  /** multi_day: days (2-30) */
  days?: number;
  /** return: how the return works */
  returnMode?: VipReturnMode;
  /** hours the team waits (standby at destination, or until a scheduled return) */
  waitHours?: number;
  officers: { unarmed: number; armed: number };
  vehicles: number;
  extras: VipExtra[];
  passengers?: number;
  specialRequirements?: string;
  confidential?: boolean;
  /** Return date and time (return trips that come back at a scheduled time or on another day). Not priced. */
  returnAt?: string;
}

export const VIP_RULES = {
  baseCents: 200000,
  hourlyCents: 8000,
  halfDayCents: 40000,
  fullDayCents: 78000,
  dayCents: 65000,
  minDays: 2, maxDays: 30, maxHours: 24, maxWaitHours: 24,
  armedCents: 90000,
  maxPricedOfficers: 4,
  vatBps: 1500,
  roundCents: 50,
};

export const SERVICE_NAMES: Record<VipService, string> = {
  vehicle_escort: 'VIP Vehicle Escort', protection_officer: 'Personal Protection Officer',
  chauffeur_protection: 'VIP Chauffeur & Protection', executive_convoy: 'Executive Convoy',
};
export const BOOKING_NAMES: Record<VipBookingType, string> = {
  point_to_point: 'Point-to-point escort', return: 'Return trip', hourly: 'Hourly protection',
  half_day: 'Half-day protection', full_day: 'Full-day protection', multi_day: 'Multi-day protection',
};
export const EXTRA_NAMES: Record<VipExtra, string> = {
  discreet: 'Discreet security presence', meet_greet: 'Airport meet and greet', standby: 'Security standby at destination',
  overnight: 'Overnight protection', armoured: 'Armoured vehicle request', luggage: 'Luggage assistance', chauffeur: 'VIP chauffeur service',
};
/** Escort vehicles allowed per service: [min, max]. */
export const VEHICLE_RANGE: Record<VipService, [number, number]> = {
  vehicle_escort: [1, 3], protection_officer: [0, 3], chauffeur_protection: [0, 3], executive_convoy: [2, 3],
};
/** Extras with a set price (the rest go to the security provider for a quotation). */
const PRICED_EXTRAS: VipExtra[] = ['standby'];

export interface VipLine { code: string; label: string; cents: number | null }   // null = quoted by the provider
export interface VipQuote {
  lines: VipLine[];
  totalCents: number;            // everything with a price (VAT included)
  vatCents: number;              // VAT part of totalCents
  officers: number;
  periods: number;               // billing periods the armed surcharge is charged for
  distanceM: number;             // total distance driven (both legs for a return)
  needsQuote: string[];          // reasons a custom quotation is needed
  needsApproval: string[];       // reasons a security provider must approve first
}

const round = (c: number, step = VIP_RULES.roundCents) => Math.round(c / step) * step;
const R = (c: number) => {
  const whole = Math.floor(c / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return c % 100 ? `R${whole}.${String(c % 100).padStart(2, '0')}` : `R${whole}`;
};

export class VipError extends Error { constructor(public code: string, msg: string) { super(msg); } }

/** Check the choices make sense together. Throws VipError with a plain message. */
export function validateVip(o: VipOptions) {
  const officers = o.officers.unarmed + o.officers.armed;
  if (officers < 1) throw new VipError('vip_officers', 'Choose at least one protection officer');
  if (o.officers.unarmed < 0 || o.officers.armed < 0 || officers > 20) throw new VipError('vip_officers', 'Choose between 1 and 20 protection officers');
  const [vmin, vmax] = VEHICLE_RANGE[o.service];
  if (o.vehicles < vmin || o.vehicles > vmax) throw new VipError('vip_vehicles', `${SERVICE_NAMES[o.service]} needs ${vmin === vmax ? vmin : `${vmin} to ${vmax}`} escort vehicle${vmax > 1 ? 's' : ''}`);
  if (o.bookingType === 'hourly' && !(Number.isInteger(o.hours) && o.hours! >= 1 && o.hours! <= VIP_RULES.maxHours)) throw new VipError('vip_hours', 'Choose 1 to 24 hours of protection');
  if (o.bookingType === 'multi_day' && !(Number.isInteger(o.days) && o.days! >= VIP_RULES.minDays && o.days! <= VIP_RULES.maxDays)) throw new VipError('vip_days', 'Multi-day protection is at least 2 days (up to 30)');
  if (o.bookingType === 'return' && !o.returnMode) throw new VipError('vip_return', 'Choose how you want to return');
  if (o.bookingType !== 'return' && o.returnMode) throw new VipError('vip_return', 'Return options are only for return trips');
  const waits = waitApplies(o);
  if (waits && !(Number.isInteger(o.waitHours) && o.waitHours! >= 1 && o.waitHours! <= VIP_RULES.maxWaitHours)) throw new VipError('vip_wait', 'Say how many hours the team waits (1 to 24)');
  if (o.extras.length !== new Set(o.extras).size) throw new VipError('vip_extras', 'Each additional service once');
}

/** Waiting time applies to standby / a scheduled return, or the standby service. */
const waitApplies = (o: VipOptions) => (o.bookingType === 'return' && (o.returnMode === 'standby' || o.returnMode === 'scheduled')) || o.extras.includes('standby');

/**
 * Price a VIP booking. distanceM is ONE WAY (pickup to destination through any stops);
 * perKmCents is the escort class rate per vehicle per km.
 */
export function vipQuote(o: VipOptions, distanceM: number, perKmCents: number, rules = VIP_RULES): VipQuote {
  validateVip(o);
  const lines: VipLine[] = [];
  const needsQuote: string[] = [], needsApproval: string[] = [];
  const officers = o.officers.unarmed + o.officers.armed;
  const km = distanceM / 1000;
  const legs = o.bookingType === 'return' ? 2 : 1;
  const vehicleLeg = o.vehicles ? round(km * perKmCents * o.vehicles) : 0;

  // Journeys (escort vehicles)
  const vlabel = `${km.toFixed(1)} km × R${perKmCents / 100} × ${o.vehicles} escort vehicle${o.vehicles === 1 ? '' : 's'}`;
  lines.push({ code: 'outbound', label: o.vehicles ? `Outbound journey · ${vlabel}` : 'Outbound journey · no escort vehicle', cents: vehicleLeg });
  if (legs === 2) lines.push({ code: 'return', label: o.vehicles ? `Return journey · ${vlabel}` : 'Return journey · no escort vehicle', cents: vehicleLeg });

  // Protection package
  let pkg: number, pkgLabel: string;
  switch (o.bookingType) {
    case 'point_to_point': case 'return':
      pkg = rules.baseCents; pkgLabel = `${BOOKING_NAMES[o.bookingType]} · distance-based, booking base ${R(rules.baseCents)}, protection team included`; break;
    case 'hourly': pkg = rules.hourlyCents * o.hours! * officers; pkgLabel = `Hourly protection · ${o.hours} h × ${R(rules.hourlyCents)} × ${officers} officer${officers > 1 ? 's' : ''}`; break;
    case 'half_day': pkg = rules.halfDayCents * officers; pkgLabel = `Half-day protection · ${R(rules.halfDayCents)} × ${officers} officer${officers > 1 ? 's' : ''}`; break;
    case 'full_day': pkg = rules.fullDayCents * officers; pkgLabel = `Full-day protection · ${R(rules.fullDayCents)} × ${officers} officer${officers > 1 ? 's' : ''}`; break;
    case 'multi_day': pkg = rules.dayCents * o.days! * officers; pkgLabel = `Multi-day protection · ${o.days} days × ${R(rules.dayCents)} × ${officers} officer${officers > 1 ? 's' : ''}`; break;
  }
  lines.push({ code: 'protection', label: pkgLabel, cents: pkg });
  lines.push({ code: 'officers', label: `Protection officers · ${officers} (${o.officers.unarmed} standard, ${o.officers.armed} armed)`, cents: 0 });

  // Armed surcharge
  const periods = o.bookingType === 'multi_day' ? o.days! : 1;
  if (o.officers.armed) {
    lines.push({ code: 'armed', label: `Armed protection · ${o.officers.armed} officer${o.officers.armed > 1 ? 's' : ''} × ${R(rules.armedCents)}${periods > 1 ? ` × ${periods} days` : ''}`, cents: o.officers.armed * rules.armedCents * periods });
    needsApproval.push('armed_protection');
  }

  // Waiting time
  if (waitApplies(o)) lines.push({ code: 'waiting', label: `Waiting time · ${o.waitHours} h × ${R(rules.hourlyCents)} × ${officers} officer${officers > 1 ? 's' : ''}`, cents: o.waitHours! * rules.hourlyCents * officers });

  // Overnight accommodation and additional services
  if (o.extras.includes('overnight')) lines.push({ code: 'accommodation', label: 'Overnight accommodation for the team', cents: null });
  for (const x of o.extras) {
    if (PRICED_EXTRAS.includes(x)) continue;
    lines.push({ code: `extra_${x}`, label: EXTRA_NAMES[x], cents: null });
    needsQuote.push(`extra_${x}`);
  }
  if (officers > rules.maxPricedOfficers) needsQuote.push('five_or_more_officers');
  if (o.service === 'executive_convoy') needsApproval.push('executive_convoy');
  if (o.extras.includes('armoured')) needsApproval.push('armoured_vehicle');

  const total = lines.reduce((a, l) => a + (l.cents ?? 0), 0);
  const vat = Math.round((total * rules.vatBps) / (10000 + rules.vatBps));
  lines.push({ code: 'vat', label: `VAT ${rules.vatBps / 100}% included · ${R(vat)}`, cents: 0 });
  return { lines, totalCents: total, vatCents: vat, officers, periods, distanceM: distanceM * legs, needsQuote, needsApproval };
}

/** Old escort bookings (before this module) only chose a number of vehicles: same price as point-to-point with 1 officer. */
export const defaultVip = (vehicles: number): VipOptions => ({
  service: 'vehicle_escort', purpose: 'personal', bookingType: 'point_to_point', officers: { unarmed: 1, armed: 0 }, vehicles, extras: [],
});
