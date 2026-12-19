/**
 * Driver eligibility and ranking: a port of the prototype's eligible() and match().
 * Pure; the dispatcher loads candidates from Postgres/Redis and calls these.
 * Every rejection carries a reason so operations can see WHY a driver was skipped.
 */
export interface Candidate {
  driverId: string;
  rideClass: string;
  online: boolean;
  locationAgeS: number;          // seconds since last GPS fix
  distanceM: number;             // to pickup
  userStatus: string;            // users.status
  approvalStatus: string;        // driver_profiles.approval_status
  docsOk: boolean;               // all required documents approved & unexpired
  vehicleChecked?: boolean;      // FUO has checked the active vehicle (a new or changed vehicle waits for that)
  busy: boolean;                 // on a live trip or holding a pending offer
  seats: number;
  gender: string;
  genderVerified?: boolean;      // FUO Women: only drivers whose gender was confirmed in verification
  womenRidersOnly: boolean;
  avoidRedZonesAtNight: boolean;
  wheelchair: boolean; childSeat: boolean; pets: boolean;
  /** Drive My Car: has a support partner (follows in the support vehicle), drives manual cars, insurance on file. */
  dmc?: { supportPartner: boolean; drivesManual: boolean; insured: boolean };
  /** FUO VIP Escort: approved security company (valid PSIRA licence), confirmed by it, PSIRA officer certificate, company fleet vehicle. */
  escortOk?: boolean;
  escortCompanyId?: string | null;
  /** Heading home: null when off; otherwise whether this trip ends closer to the driver's home than it starts. */
  towardsHome?: boolean | null;
}

export interface TripNeeds {
  rideClass: string;
  pax: number;
  riderGender: string;
  womenOnly: boolean;
  declined: string[];            // drivers who declined / let this trip expire
  pickupZone: 'red' | 'amber' | 'green';
  isNight: boolean;
  options: { wheelchair?: boolean; childSeats?: number; pet?: boolean };
  /** Drive My Car: the driver drives the CLIENT's car, so their own vehicle's seats do not matter. */
  dmc?: { gearbox: 'automatic' | 'manual' } | null;
  /** VIP bookings approved by a security company go only to that company's drivers. */
  escortCompanyId?: string | null;
}

export interface Limits { maxLocationAgeS: number; radiusM: number }

/** Vehicle-size tiers per class (prototype PAX tiers): used to prefer the right-sized vehicle. */
export const TIERS: Record<string, number[]> = { business: [4, 6], exec: [5], shuttle: [8, 13] };

export function reasonsToSkip(c: Candidate, t: TripNeeds, l: Limits): string[] {
  const r: string[] = [];
  if (!c.online) r.push('offline');
  if (c.locationAgeS > l.maxLocationAgeS) r.push('stale_location');
  if (c.distanceM > l.radiusM) r.push('too_far');
  if (c.rideClass !== t.rideClass) r.push('wrong_class');
  if (t.dmc) {
    if (!c.dmc?.supportPartner) r.push('dmc_no_support_partner');
    if (!c.dmc?.insured) r.push('dmc_no_insurance');
    if (t.dmc.gearbox === 'manual' && !c.dmc?.drivesManual) r.push('dmc_cannot_drive_manual');
  }
  if (t.rideClass === 'escort' && !c.escortOk) r.push('escort_not_security_cleared');
  if (t.escortCompanyId && c.escortCompanyId !== t.escortCompanyId) r.push('escort_other_company');
  if (c.userStatus !== 'active') r.push('account_not_active');
  if (c.approvalStatus !== 'approved') r.push('not_approved');
  if (!c.docsOk) r.push('documents_not_approved');
  if (c.vehicleChecked === false) r.push('vehicle_not_checked');
  if (c.busy) r.push('busy');
  if (!t.dmc && c.seats < t.pax) r.push('not_enough_seats');
  if (t.declined.includes(c.driverId)) r.push('already_declined');
  if (t.womenOnly && (c.gender !== 'female' || c.genderVerified === false)) r.push('rider_wants_woman_driver');
  if (c.womenRidersOnly && t.riderGender !== 'female') r.push('driver_takes_women_only');
  if (c.avoidRedZonesAtNight && t.isNight && t.pickupZone === 'red') r.push('driver_avoids_red_zone_at_night');
  if (t.options.wheelchair && !c.wheelchair) r.push('needs_wheelchair_vehicle');
  if ((t.options.childSeats ?? 0) > 0 && !c.childSeat) r.push('needs_child_seat');
  if (t.options.pet && !c.pets) r.push('no_pets');
  if (c.towardsHome === false) r.push('not_towards_driver_home');
  return r;
}

/** 1 when the vehicle is bigger than the group needs (e.g. a 7-seater for 3 people); prefer exact fit. */
export function fitRank(c: Candidate, t: TripNeeds): number {
  const tiers = TIERS[t.rideClass];
  if (!tiers) return 0;
  const need = tiers.find((x) => t.pax <= x) ?? tiers[tiers.length - 1];
  return c.seats > need ? 1 : 0;
}

export function rankCandidates(cands: Candidate[], t: TripNeeds, l: Limits) {
  const eligible: Candidate[] = [];
  const skipped: { driverId: string; reasons: string[] }[] = [];
  for (const c of cands) {
    const reasons = reasonsToSkip(c, t, l);
    if (reasons.length) skipped.push({ driverId: c.driverId, reasons });
    else eligible.push(c);
  }
  eligible.sort((a, b) => fitRank(a, t) - fitRank(b, t) || a.distanceM - b.distanceM);
  return { eligible, skipped };
}

/** Night = 18:00-05:59 local time (prototype night()). */
export function isNight(d: Date, timeZone = 'Africa/Johannesburg'): boolean {
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone }).format(d));
  return h >= 18 || h < 6;
}

/** Rough ETA from straight-line distance until a routing provider gives a real one. */
export const etaSeconds = (distanceM: number) => Math.round((distanceM * 1.35) / (28 / 3.6)) + 60;
