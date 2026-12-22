/**
 * Trips: quote -> request -> (dispatch) -> accept -> arrive -> PIN -> in progress -> complete -> charge.
 */
import { riderCard } from './rider-card.js';
import { requireRiderState, loadAccount, womenEligibility } from '../identity/state.js';
import { newTrackToken, trackUrl, type ParcelContact } from './share.js';
import { routeLockView, retryLock } from './routelock.js';
import { riderNeedsView } from './access.js';
import { langName } from '../../providers/ai.js';
import { newDeliveryCode, startWatch, parcelView, MAX_CODE_TRIES } from './parcelguard.js';
import { photoFor } from '../vehiclelib/service.js';
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { pointWkt, LatLng } from '../../lib/geo.js';
import { allocate } from '../../lib/money.js';
import { priceRules } from '../../lib/settings.js';
import { VipError } from '../pricing/vip.js';
import { quote as priceQuote, clampPax, clampEscortVehicles, HireRequest, TripOptions } from '../pricing/rules.js';
import { assertTransition, checkPin, TripStatus, Actor } from './stateMachine.js';
import { routeRisk, recordDemand, zoneAt } from '../hotspots/service.js';
import { dispatchTrip } from '../dispatch/service.js';
import { applyToTrip } from '../payments/promos.js';
import { createTicket } from '../support/service.js';
import { chargeTrip, chargeRiderForDriver, defaultMethod, walletBalance, checkCompanyCredit } from '../payments/service.js';
import { placeHold, failTripForPayment, releaseTrip, releaseReward, settleTrip, captureCancellationFee, MSG, holdAmount } from '../payments/holds.js';
import { inviteSplits } from '../payments/splits.js';
import { spendableCredit } from '../rewards/service.js';
import { notify } from '../../lib/notify.js';
import { getSetting } from '../../lib/settings.js';
import { recordIncident, afterIncident, type Recorded } from '../safety/service.js';
import { audit } from '../../lib/audit.js';
import { lateness, paymentView, unpaidTrip } from './reliability.js';
import { randomUUID } from 'node:crypto';
import { nearby } from '../location/service.js';
import { priceCore, taxIncluded } from '../pricing/dynamic.js';
import { cityAt, liveRules, zoneLevel, recordRiderDemand, cityCommissionBps, signQuote, checkQuote, type Pricing, type ZoneLevel, type DeviceFix } from '../pricing/engine.js';

export interface Stop extends LatLng { address: string }
export interface QuoteRequest { rideClass: string; stops: Stop[]; pax?: number; options?: TripOptions; hire?: HireRequest | null;
  /** Where the phone is (optional). Used only to judge whether this is real demand at the pickup, never to set the price directly. */
  deviceLocation?: DeviceFix | null }

/** Pickup estimate from real, free drivers near the pickup (null when none are online nearby). Never simulated. */
async function pickupEstimate(ctx: Ctx, p: LatLng): Promise<{ etaS: number; driversNearby: number } | null> {
  const near = await nearby(ctx, p, 8000, 20);
  if (!near.length) return null;
  const busy = new Set((await many(ctx.db, `SELECT driver_id FROM trips WHERE driver_id = ANY($1::uuid[]) AND status IN ('accepted','arrived','in_progress')
    UNION SELECT driver_id FROM trip_offers WHERE driver_id = ANY($1::uuid[]) AND status = 'pending'`, [near.map((n) => n.driverId)])).map((r) => r.driver_id));
  const free = near.filter((n) => !busy.has(n.driverId) && n.ageS <= ctx.cfg.LOCATION_STALE_S);
  if (!free.length) return null;
  // Road distance is about 1.3 × straight line; town speed about 25 km/h; one minute to set off.
  return { etaS: Math.round(60 + (free[0].distanceM * 1.3) / (25 / 3.6)), driversNearby: free.length };
}

export const HIGH_DEMAND_NOTE = 'Higher demand in your area.';

export async function createQuote(ctx: Ctx, user: AuthUser, r: QuoteRequest, shared?: { pricing: Pricing; level: ZoneLevel; demand: { counted: boolean; reason?: string }; pickup: Awaited<ReturnType<typeof pickupEstimate>> }) {
  if (r.stops.length < 2 || r.stops.length > 6) throw badRequest('stops', 'Give a pickup, a destination and up to 4 stops in between');
  // Unverified riders may compare fares; a completed profile is needed (quoteAll checks once for the whole list).
  if (!shared) await requireRiderState(ctx.db, user.id, 'quote');
  const cls = await one(ctx.db, 'SELECT * FROM ride_classes WHERE key = $1 AND active', [r.rideClass]);
  if (!cls) throw badRequest('ride_class', 'Unknown ride class');
  const rules = await priceRules(ctx.db);
  if (r.hire && !rules.hire.classes.includes(cls.key)) throw badRequest('hire', `${cls.name} cannot be hired by the day`);
  const route = await ctx.router.route(r.stops);
  const pickup = r.stops[0], drop = r.stops[r.stops.length - 1];
  const airport = await one(ctx.db, `SELECT 1 FROM zones WHERE kind = 'airport' AND active AND (ST_Covers(area, $1::geography) OR ST_Covers(area, $2::geography))`, [pointWkt(pickup), pointWkt(drop)]);
  const rider = await one(ctx.db, 'SELECT pass_active_until FROM rider_profiles WHERE user_id = $1', [user.id]);
  const passActive = !!rider?.pass_active_until && new Date(rider.pass_active_until) > ctx.now();
  // Dynamic pricing: city, published rule version, demand level of the pickup zone (all on the server).
  const pr = shared?.pricing ?? (await liveRules(ctx.db, await cityAt(ctx.db, pickup)));
  const level = shared?.level ?? (await zoneLevel(ctx.db, pr, pickup, ctx.now()));
  const demand = shared?.demand ?? (await recordRiderDemand(ctx, user, pr, pickup, r.deviceLocation));
  const pickupEta = shared ? shared.pickup : await pickupEstimate(ctx, pickup);
  const feeBps = await cityCommissionBps(ctx.db, pr.rules);
  const pax = clampPax(cls.key, r.pax ?? 1, rules);
  if (r.options?.vip && cls.key !== 'escort') throw badRequest('vip', 'VIP protection options are only for FUO VIP Escort');
  // VIP Escort is priced with the security provider and day hire by time: neither takes demand, traffic or competitor steps.
  const dynamic = cls.key !== 'escort' && !r.hire;
  const core = dynamic ? priceCore({ cls, rules: pr.rules, distanceM: route.distanceM, durationS: route.durationS, pax, multiplier: level.multiplier, commissionBps: feeBps }) : null;
  let q: ReturnType<typeof priceQuote>;
  try {
    q = priceQuote({ cls, distanceM: route.distanceM, pax, options: r.options ?? {}, isAirport: !!airport, passActive, hire: r.hire ?? null, platformFeeBps: feeBps,
      core: core ? { cents: core.cents, label: `${cls.name} · ${(route.distanceM / 1000).toFixed(1)} km${pax > 1 ? ` · ${pax} people` : ''}` } : null,
      floorCents: core?.detail.floorCents }, rules);
  } catch (e) { if (e instanceof VipError) throw badRequest(e.code, e.message); throw e; }
  const risks = await routeRisk(ctx.db, r.stops);
  const pickupZone = await zoneAt(ctx.db, pickup);
  const highDemand = !!core?.highDemand;
  const id = randomUUID();
  const expiresAt = new Date(ctx.now().getTime() + pr.rules.quoteTtlS * 1000);
  const detail = { city: pr.city.key, ruleVersion: pr.version, zone: level, demandSignal: demand, commissionBps: feeBps, core: core?.detail ?? null, multiplierApplied: core?.multiplierApplied ?? 1,
    route: { distanceM: route.distanceM, durationS: route.durationS, provider: route.provider }, taxIncludedCents: taxIncluded(q.totalCents, pr.rules.taxBps) };
  const sig = signQuote(ctx.cfg.JWT_SECRET, { id, totalCents: q.totalCents, fareCents: q.fareCents, waitingFeeCents: q.waitingFeeCents, platformFeeBps: feeBps, expiresAt });
  const row = await one(ctx.db, `INSERT INTO quotes (id, rider_id, ride_class, pax, stops, options, hire, distance_m, duration_s, route_polyline, breakdown, total_cents, platform_fee_bps, expires_at,
      city_key, rule_version_id, currency, h3_cell, demand_tier, demand_multiplier, price_detail, price_sig)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id, expires_at`,
    [id, user.id, cls.key, pax, JSON.stringify(r.stops), r.options ?? {}, r.hire ?? null, route.distanceM, route.durationS, route.polyline ?? null,
     { lines: q.lines, fareCents: q.fareCents, waitingFeeCents: q.waitingFeeCents, fixed: q.fixed, hire: q.hire ?? null, commission: q.commission, routing: route.provider, vip: q.vip ?? null },
     q.totalCents, feeBps, expiresAt, pr.city.key, pr.versionId, pr.city.currency, level.cell, level.tier, core?.multiplierApplied ?? 1, detail, sig]);
  return {
    quoteId: row.id, expiresAt: row.expires_at, rideClass: cls.key, name: cls.name, pax,
    distanceM: route.distanceM, durationS: route.durationS, routing: route.provider,
    currency: pr.city.currency,
    totalCents: q.totalCents, fareCents: q.fareCents, waitingFeeCents: q.waitingFeeCents, fixed: q.fixed, lines: q.lines, hire: q.hire ?? null,
    commission: q.commission,
    /** Upfront fare: locked when the rider books; demand and ordinary traffic never raise it afterwards. */
    upfront: true,
    highDemand, demandNote: highDemand ? HIGH_DEMAND_NOTE : null,
    pickupEtaS: pickupEta?.etaS ?? null,
    vip: q.vip ? { ...q.vip, durationS: route.durationS * (r.options?.vip?.bookingType === 'return' ? 2 : 1) } : null,
    safety: { pickupZone: pickupZone.zone, pickupZoneLabel: pickupZone.label, routeCrossesHotspots: risks.map((z) => z.label) },
    ...(await holdPreview(ctx, q.fareCents, q.waitingFeeCents)),
  };
}

/** Shown before the rider confirms: the hold amount and FUO's exact wording (company-account trips need no hold). */
async function holdPreview(ctx: Ctx, fareCents: number, waitingFeeCents: number) {
  const cents = await holdAmount(ctx.db, { fare_cents: fareCents, waiting_fee_cents: waitingFeeCents, toll_cents: 0, discount_cents: 0 });
  return { holdCents: cents, holdNotice: MSG.hold(cents) };
}

/** All classes at once for the booking screen (prototype: the class list with prices). */
export async function quoteAll(ctx: Ctx, user: AuthUser, r: Omit<QuoteRequest, 'rideClass'>) {
  const classes = await many(ctx.db, 'SELECT key FROM ride_classes WHERE active ORDER BY sort');
  await requireRiderState(ctx.db, user.id, 'quote');
  if (r.stops.length < 2 || r.stops.length > 6) throw badRequest('stops', 'Give a pickup, a destination and up to 4 stops in between');
  // One city, one demand level and one demand signal for the whole list (the rider is one request, not 13).
  const pricing = await liveRules(ctx.db, await cityAt(ctx.db, r.stops[0]));
  const shared = { pricing, level: await zoneLevel(ctx.db, pricing, r.stops[0], ctx.now()), demand: await recordRiderDemand(ctx, user, pricing, r.stops[0], r.deviceLocation), pickup: await pickupEstimate(ctx, r.stops[0]) };
  const out = [];
  for (const c of classes) out.push(await createQuote(ctx, user, { ...r, rideClass: c.key, hire: null }, shared));
  return out;
}

export interface TripRequest {
  quoteId: string; paymentMethodId?: string | null; useWallet?: boolean; payCash?: boolean; bookedFor?: { name: string; phone: string } | null;
  scheduledFor?: string | null; orgId?: string | null; costCentreId?: string | null; splitWith?: string[];
  /** Drive My Car: the client's own car. Required for class 'dmc'. */
  dmc?: { car: string; registration: string; gearbox: 'automatic' | 'manual'; why?: string } | null;
  /** FUO VIP Escort: the client's own car that the escort vehicle(s) follow. Required for class 'escort'. */
  escort?: { car: string; registration: string } | null;
  /** FUO VIP: Book Now, Schedule for Later or Request Custom Quotation. */
  vipMode?: 'now' | 'scheduled' | 'quote';
  /** Airport pickups: we track the flight and move the pickup time if it is late. */
  flight?: { number: string; date: string } | null;
  /** Deliveries: the other person (receiver when sending, sender when receiving). Required for parcel classes. */
  parcel?: ParcelContact | null;
  /** Promo or refer-a-friend code. */
  promoCode?: string;
  /** Founding Riders: pay with unlocked reward credit first; the card or FUO Wallet pays any rest. */
  useReward?: boolean;
}

export async function requestTrip(ctx: Ctx, user: AuthUser, r: TripRequest) {
  // Identity verified before the first ride (server-enforced; the app opens verification and keeps the booking).
  await requireRiderState(ctx.db, user.id, 'book');
  // A trip that was not paid (card declined, wallet empty) is settled first, as on other ride-hailing apps.
  const owing = await unpaidTrip(ctx.db, user.id);
  if (owing) throw badRequest('unpaid_trip', `Your trip ${owing.ref} was not paid. Pay it with another card or your wallet, then book again.`, { tripId: owing.id });
  let demandAt: { lat: number; lng: number } | null = null;   // counted after commit (heat map)
  const trip = await tx(ctx.db, async (c) => {
    const q = await one(c, 'SELECT * FROM quotes WHERE id = $1 FOR UPDATE', [r.quoteId]);
    if (!q || q.rider_id !== user.id) throw notFound('Quote');
    if (q.used_at) throw conflict('quote_used', 'This price was already used. Get a new price.');
    if (new Date(q.expires_at) < ctx.now()) throw badRequest('quote_expired', 'This price has expired. Get a new price.');
    // The amounts must be exactly what the server signed when it priced the trip.
    if (q.price_sig && !checkQuote(ctx.cfg.JWT_SECRET, q)) throw conflict('quote_invalid', 'This price could not be confirmed. Get a new price.');
    const live = await one(c, `SELECT id FROM trips WHERE rider_id = $1 AND status IN ('requested','offered','accepted','arrived','in_progress')`, [user.id]);
    if (live && !r.scheduledFor && !q.hire && !(q.ride_class === 'escort' && r.vipMode === 'quote')) throw conflict('trip_in_progress', 'Finish your current trip first');
    const u = await loadAccount(c, user.id);
    if (u.status !== 'active') throw forbidden('Your account must be verified before you can ride');
    // FUO Women: decided from verified ID data or a confidential review, never from what the app sends.
    if (q.options.womenOnly) {
      // The verified woman is the passenger: FUO knows nothing about someone a ride is booked for.
      if (r.bookedFor) throw badRequest('women_for_self', 'FUO Women rides are for the woman booking them. Book a regular ride for someone else.');
      const w = await womenEligibility(c, u);
      if (!w.eligible) {
        if (w.reason === 'market') throw badRequest('women_unavailable', w.message!);
        if (w.reason === 'under_review') throw badRequest('women_under_review', w.message!);
        if (u.gender !== 'female' || w.reason === 'women_only') throw badRequest('women_only', w.message ?? 'FUO Women is for women riders');
        throw badRequest('verify_first', 'Verify your identity once to book FUO Women rides');
      }
    }
    if (q.ride_class === 'dmc' && !r.dmc) throw badRequest('dmc_details', 'Tell us the make, registration and gearbox of your car');
    if (r.dmc && q.ride_class !== 'dmc') throw badRequest('dmc_details', 'Car details are only for Drive My Car');
    const vipOpt = q.ride_class === 'escort' ? (q.options?.vip ?? null) : null;
    const vipQ = q.breakdown?.vip ?? null;
    // Your own car is escorted for Vehicle Escort and Executive Convoy; officers and chauffeurs do not need it.
    const ownCar = q.ride_class === 'escort' && (!vipOpt || ['vehicle_escort', 'executive_convoy'].includes(vipOpt.service));
    if (ownCar && !r.escort) throw badRequest('escort_details', 'Tell us the make and registration of the car we are escorting');
    if (r.vipMode && q.ride_class !== 'escort') throw badRequest('vip', 'Booking options are only for FUO VIP Escort');
    const vipMode = q.ride_class === 'escort' ? (r.vipMode ?? (r.scheduledFor ? 'scheduled' : 'now')) : null;
    if (vipMode === 'scheduled' && !r.scheduledFor) throw badRequest('scheduled_for', 'Choose the departure date and time');
    if (vipQ?.needsQuote?.length && vipMode !== 'quote') throw badRequest('vip_quote_needed', 'Some of your choices need a custom quotation from the security provider. Choose Request Custom Quotation.');
    if (vipOpt?.returnMode && ['scheduled', 'different_date'].includes(vipOpt.returnMode)) {
      const dep = r.scheduledFor ? Date.parse(r.scheduledFor) : ctx.now().getTime();
      if (!vipOpt.returnAt || Date.parse(vipOpt.returnAt) <= dep) throw badRequest('vip_return', 'Choose a return date and time after the departure');
    }
    const pendingProvider = !!vipQ && (vipMode === 'quote' || vipQ.needsQuote.length > 0 || vipQ.needsApproval.length > 0);
    if (r.escort && q.ride_class !== 'escort') throw badRequest('escort_details', 'Escorted car details are only for FUO VIP Escort');
    const isDelivery = (await one(c, 'SELECT grp FROM ride_classes WHERE key = $1', [q.ride_class]))?.grp === 'delivery';
    if (isDelivery && !r.parcel) throw badRequest('parcel_contact', 'Add the name and phone number of the person receiving (or sending) the parcel');
    if (r.parcel && !isDelivery) throw badRequest('parcel_contact', 'Receiver and sender details are only for deliveries');
    if (r.parcel && r.parcel.phone === (await one(c, 'SELECT phone FROM users WHERE id = $1', [user.id]))?.phone) throw badRequest('parcel_contact', 'Use the other person\'s phone number, not your own');
    const trackToken = r.parcel || r.bookedFor ? newTrackToken() : null;
    const escort = q.ride_class === 'escort' ? {
      ...(r.escort ? { car: r.escort.car, registration: r.escort.registration.toUpperCase() } : {}),
      vehicles: vipOpt ? vipOpt.vehicles : clampEscortVehicles(q.options?.escortVehicles),
      ...(vipOpt ? { vip: { mode: vipMode, state: pendingProvider ? 'pending' : 'confirmed', needsQuote: vipQ.needsQuote, needsApproval: vipQ.needsApproval, companyId: null, quotedCents: null, declinedBy: [] } } : {}),
    } : null;
    // FUO is cashless: cash is never accepted (no setting can turn it on).
    if (r.payCash) throw badRequest('cashless', 'FUO is cashless. Pay by card or FUO Wallet.');
    if (r.splitWith?.length && r.orgId) throw badRequest('split_company', 'Company trips cannot be split');
    // Founding Riders reward credit: for the rider's own standard rides. FUO pays it; the driver is paid as normal.
    if (r.useReward && (r.orgId || r.splitWith?.length)) throw badRequest('reward_not_here', 'Reward credit is for rides you pay for yourself (not company or split rides)');
    if (r.useReward && (q.ride_class === 'escort' || q.hire)) throw badRequest('reward_not_here', 'Reward credit can’t be used for FUO VIP Escort or day hire');
    const credit = r.useReward ? await spendableCredit(c, user.id, ctx.now()) : null;
    const b = q.breakdown;
    let pmId: string | null = null;
    if (r.orgId) {
      await checkPolicy(c, user.id, r.orgId, q.ride_class, q.total_cents, ctx.now());
      await checkCompanyCredit(c, r.orgId, q.total_cents);
    } else if (!r.useWallet) {
      const pm = r.paymentMethodId ? await one(c, 'SELECT * FROM payment_methods WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [r.paymentMethodId, user.id]) : await defaultMethod(c, user.id);
      // A ride the reward credit pays in full needs no card: anything above it (a toll, waiting time) comes from the FUO Wallet.
      if (!pm && !(credit && credit.cents >= q.total_cents)) throw badRequest('no_payment_method', 'Add a card or top up your wallet.');
      pmId = pm && ['card', 'apple_pay', 'google_pay'].includes(pm.kind) ? pm.id : null;
    }
    if (!pmId && !r.orgId && !r.scheduledFor && !pendingProvider && (await walletBalance(c, user.id)) < q.total_cents - (credit?.cents ?? 0)) throw badRequest('insufficient_wallet_balance', 'Top up your wallet or pay by card');

    const stops = q.stops as Stop[];
    const pickup = stops[0], drop = stops[stops.length - 1];
    demandAt = pickup;
    let flight: any = null, flightPickup: Date | null = null;
    if (r.flight) {
      const f = await ctx.flights.status(r.flight.number, r.flight.date);
      if (!f) throw badRequest('flight_unknown', 'We could not find that flight. Check the number and date.');
      flight = { number: f.number, date: f.date, status: f.status, estimatedArrival: f.estimatedArrival, terminal: f.terminal, checkedAt: ctx.now().toISOString() };
      // Arrival pickup: 20 minutes after landing (time to reach the kerb), unless the rider chose a time.
      if (!r.scheduledFor && f.estimatedArrival) flightPickup = new Date(Date.parse(f.estimatedArrival) + 20 * 60000);
    }
    const scheduled = r.scheduledFor ? new Date(r.scheduledFor) : flightPickup && flightPickup.getTime() > ctx.now().getTime() + 15 * 60000 ? flightPickup : q.hire ? new Date(Math.ceil((ctx.now().getTime() + 30 * 60000) / 300000) * 300000) : null;
    if (scheduled && scheduled.getTime() < ctx.now().getTime() + 15 * 60000) throw badRequest('too_soon', 'Scheduled rides must be at least 15 minutes away');
    const t = await one(c, `INSERT INTO trips (rider_id, booked_for, quote_id, ride_class, pax, options, status, pickup, pickup_address, dropoff, dropoff_address,
        distance_m, fare_cents, waiting_fee_cents, platform_fee_bps, payment_method_id, org_id, cost_centre_id, scheduled_for, dmc, flight, escort, parcel, track_token)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::geography,$9,$10::geography,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING *`,
      [user.id, r.bookedFor ?? null, q.id, q.ride_class, q.pax, q.options, pendingProvider ? 'pending_provider' : scheduled ? 'scheduled' : 'requested',
       pointWkt(pickup), pickup.address, pointWkt(drop), drop.address, q.distance_m, b.fareCents, b.waitingFeeCents, q.platform_fee_bps,
       pmId, r.orgId ?? null, r.costCentreId ?? null, scheduled, r.dmc ?? null, flight, escort, r.parcel ?? null, trackToken]);
    // The pricing that was locked at booking (for reports and for a new destination on the way).
    await c.query('UPDATE trips SET city_key = $2, rule_version_id = $3, h3_cell = $4, demand_tier = $5, demand_multiplier = $6 WHERE id = $1',
      [t.id, q.city_key, q.rule_version_id, q.h3_cell, q.demand_tier, q.demand_multiplier]);
    // The credit itself is set aside with the payment hold (placeHold), so it is checked again at that moment.
    if (credit) await c.query('UPDATE trips SET use_reward = true WHERE id = $1', [t.id]);
    if (r.promoCode) {
      if (r.orgId || r.splitWith?.length) throw badRequest('promo_not_here', 'Promo codes are for trips you pay for yourself (not company or split trips)');
      await applyToTrip(c, user.id, t.id, r.promoCode, b.fareCents, ctx.now());
    }
    if (r.parcel) await c.query('UPDATE trips SET delivery_code = $2 WHERE id = $1', [t.id, newDeliveryCode()]);
    for (const [i, s] of stops.entries()) await c.query('INSERT INTO trip_stops (trip_id, seq, location, address) VALUES ($1,$2,$3::geography,$4)', [t.id, i, pointWkt(s), s.address]);
    if (r.splitWith?.length) {
      // Estimated shares; the exact shares are worked out from the final amount when the trip is charged.
      const me = (await one(c, 'SELECT phone FROM users WHERE id = $1', [user.id]))!.phone;
      const phones = [...new Set(r.splitWith)].filter((p) => p !== me);
      if (!phones.length) throw badRequest('split_with', 'Add the phone numbers of the people you are splitting with');
      const shares = allocate(q.total_cents, phones.length + 1);   // exact: shares add up to the total, no lost cent
      await c.query(`INSERT INTO fare_splits (trip_id, payer_id, payer_phone, share_cents, status) VALUES ($1,$2,$3,$4,'paid')`, [t.id, user.id, me, shares[0]]);
      for (const [i, ph] of phones.entries()) await c.query('INSERT INTO fare_splits (trip_id, payer_phone, share_cents) VALUES ($1,$2,$3)', [t.id, ph, shares[i + 1]]);
    }
    await c.query('UPDATE quotes SET used_at = now() WHERE id = $1', [q.id]);
    await c.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1,$2,$3,$4)`, [t.id, pendingProvider ? 'pending_provider' : scheduled ? 'scheduled' : 'requested', user.id, { quoteId: q.id }]);
    return t;
  });
  if (r.splitWith?.length) await inviteSplits(ctx, trip.id);
  if (trip.status === 'requested') {
    // Card and wallet trips: the hold must be confirmed by the gateway before any driver is offered the trip.
    let h;
    try {
      h = await placeHold(ctx, trip.id);
    } catch (e) {
      // Blocked account, too many declines, gateway down: never leave a trip waiting without a payment hold.
      await failTripForPayment(ctx, trip.id, (e as any)?.code ?? 'hold_error').catch(() => {});
      throw e;
    }
    if (h.state === 'failed') {
      await failTripForPayment(ctx, trip.id, h.reason);
      throw badRequest('payment_not_authorised', MSG.authFailed, { reason: h.reason ?? 'declined', quoteId: r.quoteId });
    }
    if (h.state === 'authorised') await notify(ctx.db, user.id, { template: 'payment_authorised', title: 'Payment verified', body: h.cents === 0 ? MSG.rewardCovers : MSG.authorised, sms: 'never' });
    if (demandAt) await recordDemand(ctx, demandAt, ctx.now());
    if (h.state === 'authorised' || h.state === 'none') await dispatchTrip(ctx, trip.id);
    const out = await getTrip(ctx, user, trip.id);
    return h.state === 'requires_action' ? { ...out, paymentAction: { holdId: h.holdId, url: h.actionUrl, note: 'Your bank needs you to confirm this payment (3-D Secure).' } } : out;
  }
  return getTrip(ctx, user, trip.id);
}

async function checkPolicy(c: any, userId: string, orgId: string, cls: string, cents: number, now: Date) {
  const m = await one(c, `SELECT m.role, o.status, p.* FROM org_members m JOIN organisations o ON o.id = m.org_id
    LEFT JOIN travel_policies p ON p.org_id = m.org_id WHERE m.org_id = $1 AND m.user_id = $2`, [orgId, userId]);
  if (!m) throw forbidden('You are not a member of this company account');
  if (m.status !== 'active') throw forbidden('This company account is not active');
  if (m.allowed_classes && !m.allowed_classes.includes(cls)) throw badRequest('policy_class', 'Your company policy does not allow this ride class');
  if (m.max_fare_cents && cents > m.max_fare_cents) throw badRequest('policy_fare', 'This trip is above your company limit');
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Africa/Johannesburg' }).format(now));
  if (m.earliest_hour != null && m.latest_hour != null && (h < m.earliest_hour || h > m.latest_hour)) throw badRequest('policy_hours', 'Company rides are not allowed at this time');
}

function actorFor(user: AuthUser, trip: any): Actor {
  if (trip.rider_id === user.id) return 'rider';
  if (trip.driver_id === user.id) return 'driver';
  if (user.roles.includes('admin')) return 'admin';
  if (user.roles.includes('security')) return 'security';
  throw forbidden();
}

/** Founding Riders credit on the payment label: "FUO reward credit" when it pays the whole fare, else "FUO reward credit + Visa •••• 4242". */
function rewardLabel(t: any, method: string) {
  if (!t.use_reward || !(Number(t.reward_reserved_cents) > 0 || Number(t.reward_cents) > 0)) return method;
  const rest = t.status === 'completed' ? Number(t.final_cents ?? 0) - Number(t.reward_cents ?? 0) : Number(t.hold_cents ?? 0);
  return rest > 0 ? `FUO reward credit + ${method}` : 'FUO reward credit';
}

export async function getTrip(ctx: Ctx, user: AuthUser, id: string) {
  const t = await one(ctx.db, `SELECT t.*, ST_Y(t.pickup::geometry) AS plat, ST_X(t.pickup::geometry) AS plng, ST_Y(t.dropoff::geometry) AS dlat, ST_X(t.dropoff::geometry) AS dlng,
      du.full_name AS driver_name, du.rating AS driver_rating, du.photo_key AS driver_photo_key, du.phone AS driver_phone, v.make_model, v.colour, v.plate,
      ru.full_name AS rider_name, ru.rating AS rider_rating, ru.photo_key AS rider_photo_key, ru.identity_status AS rider_identity, ru.access_needs AS rider_needs, coalesce(ru.chat_lang, ru.locale) AS rider_lang, coalesce(du.chat_lang, du.locale) AS driver_lang, p.pin, p.verified_at AS pin_verified_at, dp.support_partner,
      EXISTS (SELECT 1 FROM favourite_drivers f WHERE f.rider_id = t.rider_id AND f.driver_id = t.driver_id) AS driver_favourite
    FROM trips t LEFT JOIN driver_profiles dp ON dp.user_id = t.driver_id LEFT JOIN users du ON du.id = t.driver_id LEFT JOIN vehicles v ON v.id = t.vehicle_id
    JOIN users ru ON ru.id = t.rider_id LEFT JOIN pins p ON p.trip_id = t.id WHERE t.id = $1`, [id]);
  if (!t) throw notFound('Trip');
  const who = actorFor(user, t);
  const stops = await many(ctx.db, 'SELECT seq, address, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, reached_at FROM trip_stops WHERE trip_id = $1 ORDER BY seq', [id]);
  return {
    id: t.id, ref: t.ref, status: t.status as TripStatus, rideClass: t.ride_class, pax: t.pax, options: t.options, bookedFor: t.booked_for,
    pickup: { lat: t.plat, lng: t.plng, address: t.pickup_address },
    // Drivers see only the destination area until the PIN is verified (prototype: "Destination area (approx.)").
    dropoff: who === 'driver' && !t.pin_verified_at ? { area: t.dropoff_address.split(',').slice(-1)[0].trim() } : { lat: t.dlat, lng: t.dlng, address: t.dropoff_address },
    stops: who === 'driver' && !t.pin_verified_at ? stops.length - 2 : stops,
    distanceM: t.distance_m, fareCents: t.fare_cents, waitingFeeCents: t.waiting_fee_cents, tipCents: t.tip_cents, platformFeeBps: t.platform_fee_bps, cancelFeeCents: t.cancel_fee_cents ?? 0, cancelReason: t.cancel_reason ?? null, chatOpen: await chatOpen(ctx, t.id), discountCents: t.discount_cents ?? 0, promoCode: t.promo_code ?? null, acceptedAt: t.accepted_at, arrivedAt: t.arrived_at,
    cancelPolicy: ['accepted', 'arrived'].includes(t.status) ? await (async () => { const r = await cancelRules(ctx.db); return { feeCents: r.feeCents, freeUntil: t.status === 'arrived' ? null : new Date(new Date(t.accepted_at).getTime() + r.freeS * 1000).toISOString(), noShowAfter: t.arrived_at ? new Date(new Date(t.arrived_at).getTime() + r.noShowS * 1000).toISOString() : null }; })() : null,
    scheduledFor: t.scheduled_for,
    flight: t.flight,
    escort: t.escort ?? null,
    // Deliveries: the other person. The driver sees the name and number so they can call them; the rider sees the tracking link that was shared.
    parcel: t.parcel ?? null,
    parcelCheck: await parcelView(ctx, t, who),
    trackUrl: who === 'rider' && t.track_token ? trackUrl(ctx, t.track_token) : undefined,
    // Drive My Car: who drives your car, and the partner who follows in the support car.
    dmc: t.dmc ? { ...t.dmc, supportPartner: t.support_partner ?? null,
      photos: await many(ctx.db, 'SELECT stage, upload_key, created_at FROM trip_photos WHERE trip_id = $1 ORDER BY created_at', [id]) } : null,
    // photoUrl: the vehicle library photo for this exact make, model and colour, or null (never a wrong-colour photo).
    // photoPainted: the photo was painted from a white blueprint photo of the same model (shown as a colour preview).
    driver: t.driver_id ? await (async () => { const ph = await photoFor(ctx, t.make_model, t.colour);
      return { id: t.driver_id, name: t.driver_name, rating: t.driver_rating, vehicle: t.make_model, colour: t.colour, plate: t.plate,
        photoUrl: ph?.url ?? null, photoPainted: !!ph?.painted,
        // The rider saved this driver as a favourite (rider's view only).
        ...(who === 'rider' ? { favourite: !!t.driver_favourite } : {}),
        // The driver's own face photo: a short-lived link, only in the trip view of the people on the trip.
        avatarUrl: t.driver_photo_key ? (await ctx.storage.signDownload(t.driver_photo_key, 3600)).url : null }; })() : null,
    // Confidential VIP bookings: the driver and provider never see the client's name.
    // Drivers see the rider card only (first name, photo, rating, completed rides, Identity Verified badge).
    rider: who !== 'rider' ? { name: t.options?.vip?.confidential && !['admin', 'security'].includes(who) ? 'Confidential client' : (t.rider_name || '').split(' ')[0],
      ...(who === 'driver' ? await (async () => { const { firstName, ...card } = await riderCard(ctx, t); return card; })() : {}) } : undefined,
    // What the driver should know (blind, guide dog, deaf). Riders see their own so they know what was shared.
    riderNeeds: riderNeedsView(t.rider_needs),
    // The language each side reads chat in. Shown so both know messages are translated.
    languages: { rider: langName(t.rider_lang), driver: t.driver_id ? langName(t.driver_lang) : null },
    vip: t.options?.vip ? { ...t.options.vip, ...(t.escort?.vip ?? {}), company: t.escort?.vip?.companyId ? await one(ctx.db, 'SELECT name, psira_no AS "psiraNo" FROM security_companies WHERE id = $1', [t.escort.vip.companyId]) : null } : null,
    // Route lock: the road the rider chose. The rider also sees the watch (e.g. "Is everything OK?" open); the driver only a warning.
    routeLock: ['admin', 'security'].includes(who) ? routeLockView(t, true) : routeLockView(t, who === 'rider'),
    // Only the rider sees the PIN.
    pin: who === 'rider' && ['accepted', 'arrived'].includes(t.status) ? t.pin : undefined,
    // Reliability: how late the driver is (rider can swap them once canSwap), and whether the trip was paid.
    late: who === 'rider' || who === 'admin' ? await lateness(ctx, t) : null,
    payment: t.status === 'completed' && who !== 'driver' ? await paymentView(ctx, t.id) : null,
    // FUO payment status (hold -> capture -> paid / refunded) and, while the bank wants 3-D Secure, where to confirm it.
    // How the rider pays this trip, as a label for the trip details ("Visa •••• 4242", "FUO Wallet", "FUO reward credit"). Rider only.
    paidWith: who === 'rider' ? (t.org_id ? 'Company account' : rewardLabel(t, t.payment_method_id
      ? await one(ctx.db, `SELECT coalesce(brand, 'Card') || ' •••• ' || coalesce(last4, '') AS l FROM payment_methods WHERE id = $1`, [t.payment_method_id]).then((r: any) => r?.l ?? 'Card')
      : 'FUO Wallet')) : undefined,
    paymentStatus: who !== 'driver' ? t.payment_status ?? null : undefined,
    holdCents: who !== 'driver' ? (t.hold_cents == null ? null : Number(t.hold_cents)) : undefined,
    // Founding Riders reward credit: set aside for this ride, and what it paid once the ride was settled (rider and staff only).
    reward: who !== 'driver' && t.use_reward ? { reservedCents: Number(t.reward_reserved_cents), usedCents: Number(t.reward_cents) } : undefined,
    paymentAction: who === 'rider' && t.payment_status === 'awaiting_authorisation'
      ? await one(ctx.db, `SELECT id AS "holdId", action_url AS url FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status = 'requires_action' ORDER BY created_at DESC LIMIT 1`, [t.id]) : null,
    gpsPoor: t.driver_id && ['accepted', 'arrived', 'in_progress'].includes(t.status) ? !!(await ctx.redis.hget(`driver:${t.driver_id}:gpsbad`, 'told')) : false,
    timestamps: { requested: t.requested_at, accepted: t.accepted_at, arrived: t.arrived_at, started: t.started_at, completed: t.completed_at, cancelled: t.cancelled_at },
  };
}

export async function myTrips(ctx: Ctx, user: AuthUser, limit = 30) {
  // As on the trip screen, the driver gets the drop-off address only once the PIN is verified.
  return many(ctx.db, `SELECT id, ref, status, ride_class, pickup_address,
      CASE WHEN rider_id <> $1 AND NOT EXISTS (SELECT 1 FROM pins p WHERE p.trip_id = trips.id AND p.verified_at IS NOT NULL) THEN NULL ELSE dropoff_address END AS dropoff_address,
      fare_cents + waiting_fee_cents + tip_cents AS total_cents, requested_at, completed_at
    FROM trips WHERE rider_id = $1 OR driver_id = $1 ORDER BY requested_at DESC LIMIT $2`, [user.id, limit]);
}

async function move(ctx: Ctx, user: AuthUser, tripId: string, to: TripStatus, extra: (c: any, t: any) => Promise<Record<string, unknown> | void> = async () => {}) {
  const res = await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [tripId]);
    if (!t) throw notFound('Trip');
    const actor = actorFor(user, t);
    assertTransition(t.status, to, actor);
    const data = (await extra(c, t)) ?? {};
    const col = { arrived: 'arrived_at', in_progress: 'started_at', completed: 'completed_at', cancelled: 'cancelled_at' }[to as string];
    await c.query(`UPDATE trips SET status = $2 ${col ? `, ${col} = now()` : ''} WHERE id = $1`, [tripId, to]);
    await c.query('INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1,$2,$3,$4)', [tripId, to, user.id, data]);
    // Any offer still open on a cancelled trip is withdrawn, so the driver is free for the next trip.
    if (to === 'cancelled' && ['offered', 'requested'].includes(t.status)) await c.query(`UPDATE trip_offers SET status = 'cancelled' WHERE trip_id = $1 AND status = 'pending'`, [tripId]);
    return { t, data };
  });
  const ev = { type: 'trip_status', tripId, status: to };
  await ctx.publish(ch.user(res.t.rider_id), ev);
  if (res.t.driver_id) await ctx.publish(ch.user(res.t.driver_id), ev);
  return res;
}

const far = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

/**
 * Driver: "I have arrived". Arriving stops the lateness clock and starts the no-show wait, so the driver's last GPS fix
 * must be within arrive_max_m (300 m: phone GPS drifts and pins are rough) of the pickup. A driver who is with the
 * rider anyway (the rider walked to the car, the GPS lags) starts the trip with the rider's PIN, which counts as arriving.
 */
export const arrive = (ctx: Ctx, user: AuthUser, id: string) => move(ctx, user, id, 'arrived', async (c, t) => {
  const maxM = Number(await getSetting(c, 'arrive_max_m', 300));
  const g = await one(c, `SELECT ST_Distance(p.location, t.pickup) AS m FROM trips t JOIN driver_presence p ON p.driver_id = t.driver_id
    WHERE t.id = $1 AND p.location IS NOT NULL`, [t.id]);
  if (g && Number(g.m) > maxM) throw badRequest('not_at_pickup', `Your location is ${far(Number(g.m))} from the pickup. Drive to the pickup first. If you are already there, wait a moment for your GPS to catch up and try again, or start the trip with the rider's PIN when you meet them.`,
    { distanceM: Math.round(Number(g.m)), maxM });
  return { distanceM: g ? Math.round(Number(g.m)) : null };
}).then(() => getTrip(ctx, user, id));

export const MAX_PIN_TRIES = 5;

/**
 * Driver types the rider's PIN to start. The PIN typed BACKWARDS starts the trip normally
 * (so an attacker sees nothing unusual) but silently raises a duress incident in the control room.
 */
export async function verifyPin(ctx: Ctx, user: AuthUser, id: string, entered: string, at?: LatLng) {
  const photos = async (c: any, t: any) => {
    if (t.ride_class === 'dmc' && !(await one(c, `SELECT 1 FROM trip_photos WHERE trip_id = $1 AND stage = 'before'`, [id])))
      throw badRequest('photos_before', "Take photos of the client's car before you start");
    if (t.parcel && !(await one(c, `SELECT 1 FROM trip_photos WHERE trip_id = $1 AND stage = 'before'`, [id])))
      throw badRequest('parcel_photo', 'Take a photo of the parcel before you start');
  };
  // A wrong PIN is counted in its own transaction, one guess at a time (the trip row is locked), so guesses sent all
  // at once cannot get more than MAX_PIN_TRIES checked. At the limit the rider is told.
  const pre = await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [id]);
    // Both ways to start count: after "arrived", and straight from "accepted" (GPS refused "arrived" far from the pin).
    if (!t || t.driver_id !== user.id || !['accepted', 'arrived'].includes(t.status)) return null;   // move() below gives the right error
    await photos(c, t);
    const p = await one(c, 'SELECT * FROM pins WHERE trip_id = $1 FOR UPDATE', [id]);
    if (p.attempts >= MAX_PIN_TRIES) return 'locked';
    if (checkPin(p.pin, entered) !== 'wrong') return null;
    const n = (await one(c, 'UPDATE pins SET attempts = attempts + 1 WHERE trip_id = $1 RETURNING attempts', [id])).attempts;
    if (n >= MAX_PIN_TRIES) {
      await c.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1,'pin_locked',$2,$3)`, [id, user.id, { attempts: n }]);
      await notify(c, t.rider_id, { template: 'pin_locked', priority: 1, title: 'Trip PIN locked',
        body: `A wrong trip PIN was entered ${n} times, so your trip cannot start. If you are not in the car, call FUO support.`, data: { tripId: id } });
    }
    return 'wrong';
  });
  if (pre === 'locked') throw badRequest('pin_locked', 'Too many wrong PINs. Call FUO support.');
  if (pre === 'wrong') throw badRequest('pin_wrong', 'That PIN does not match. Ask the rider to show their PIN.');
  let alarm = null as Recorded | null;
  await move(ctx, user, id, 'in_progress', async (c, t) => {
    if (t.driver_id !== user.id) throw forbidden();
    await photos(c, t);
    const p = await one(c, 'SELECT * FROM pins WHERE trip_id = $1 FOR UPDATE', [id]);
    if (p.attempts >= MAX_PIN_TRIES) throw badRequest('pin_locked', 'Too many wrong PINs. Call FUO support.');
    const r = checkPin(p.pin, entered);
    if (r === 'wrong') throw badRequest('pin_wrong', 'That PIN does not match. Ask the rider to show their PIN.');
    const duress = r === 'duress';
    await c.query(`UPDATE pins SET verified_at = now() ${duress ? ', duress_at = now()' : ''} WHERE trip_id = $1`, [id]);
    // Only the rider has the PIN, so the driver is with them: this counts as arriving (e.g. "arrived" was refused far from the pin).
    if (t.status === 'accepted') await c.query('UPDATE trips SET arrived_at = now() WHERE id = $1', [id]);
    if (t.parcel) await startWatch(c, id, ctx.now());
    // The rider is in danger: the alarm is theirs (their trusted contacts are told, and the driver can never see it),
    // saved with the trip start so it cannot be lost. With no GPS from the phone, the car's last position is used.
    if (duress) alarm = await recordIncident(c, ctx, { id: t.rider_id, roles: ['rider'], sid: 'trip-pin' },
      { kind: 'duress', tripId: id, location: at ?? null, silent: true, clientRef: `duress:${id}`, description: 'Trip PIN entered backwards at pickup' });
    return {};   // the event looks identical either way
  });
  if (alarm) await afterIncident(ctx, alarm).catch((e) => ctx.log.error(e, 'duress follow-up failed'));
  await retryLock(ctx, id).catch((e) => ctx.log.error(e, 'route lock failed'));   // no road locked at booking: try again now
  return getTrip(ctx, user, id);
}

export async function complete(ctx: Ctx, user: AuthUser, id: string, waited: boolean, deliveryCode?: string) {
  await move(ctx, user, id, 'completed', async (c, t) => {
    if (t.parcel) {
      // No photo at the door and no code from the receiver, no completed delivery (admins can close it from the console).
      if (!(await one(c, `SELECT 1 FROM trip_photos WHERE trip_id = $1 AND stage = 'after'`, [id])))
        throw badRequest('parcel_photo', 'Take a photo of the parcel at the drop-off');
      if (!user.roles.includes('admin')) {
        if (t.delivery_attempts >= MAX_CODE_TRIES) throw badRequest('code_locked', 'Too many wrong codes. Call FUO support.');
        if (!deliveryCode) throw badRequest('code_needed', "Ask the receiver for the drop-off code");
        if (deliveryCode !== t.delivery_code) throw Object.assign(badRequest('code_wrong', 'That code does not match. Ask the receiver to check their SMS or app.'), { codeWrong: true });
      }
    }
    if (t.ride_class === 'dmc' && !(await one(c, `SELECT 1 FROM trip_photos WHERE trip_id = $1 AND stage = 'after'`, [id])))
      throw badRequest('photos_after', "Take photos of the client's car at drop-off before you finish");
    // The driver finishes at the drop-off: their last GPS fix within complete_max_m (1 km) of it, or a GPS trail since the
    // start that covers at least half the trip (the rider got out early). Otherwise FUO support (admin) finishes the trip.
    if (t.driver_id === user.id) {
      const maxM = Number(await getSetting(c, 'complete_max_m', 1000));
      const g = await one(c, `SELECT ST_Distance(p.location, t.dropoff) AS m,
          (SELECT coalesce(sum(ST_Distance(r.location, r.prev)), 0) FROM (SELECT location, lag(location) OVER (ORDER BY recorded_at, id) AS prev
            FROM trip_routes WHERE trip_id = t.id AND recorded_at >= t.started_at) r) AS driven
        FROM trips t JOIN driver_presence p ON p.driver_id = t.driver_id WHERE t.id = $1 AND p.location IS NOT NULL`, [id]);
      if (g && Number(g.m) > maxM && Number(g.driven) < Number(t.distance_m) / 2)
        throw badRequest('not_at_dropoff', `Your location is ${far(Number(g.m))} from the drop-off. Finish the trip at the drop-off. If you are there, wait a moment for your GPS to catch up and try again. If the rider ended the trip early, call FUO support to finish it.`,
          { distanceM: Math.round(Number(g.m)), drivenM: Math.round(Number(g.driven)), maxM });
    }
    // Waiting fee is charged only if the driver actually waited.
    if (!waited && t.waiting_fee_cents) await c.query('UPDATE trips SET waiting_fee_cents = 0 WHERE id = $1', [id]);
    await c.query('UPDATE trip_stops SET reached_at = coalesce(reached_at, now()) WHERE trip_id = $1', [id]);
  }).catch(async (e) => {
    if (e.codeWrong) await ctx.db.query('UPDATE trips SET delivery_attempts = delivery_attempts + 1 WHERE id = $1', [id]);
    throw e;
  });
  let payment: any = await settleTrip(ctx, id);
  if (payment.status === 'no_hold') payment = await chargeTrip(ctx, id);   // company account, or a trip booked before holds
  else {
    // paymentStatus is the FUO payment status; status keeps the older succeeded / failed / pending wording for existing app screens.
    const legacy: Record<string, string> = { payment_successful: 'succeeded', payment_failed: 'failed', capture_pending: 'pending' };
    payment = { ...payment, paymentStatus: payment.status, status: legacy[payment.status] ?? payment.status };
  }
  const trip = await getTrip(ctx, user, id);
  await ctx.publish(ch.user((await one(ctx.db, 'SELECT rider_id FROM trips WHERE id = $1', [id])).rider_id), { type: 'payment', tripId: id, status: payment.status });
  return { trip, payment };
}

/**
 * Cancelling, as riders know it from other apps:
 *  - Rider: free until CANCEL_FREE_S after a driver accepted. Later (or once the driver is waiting at pickup)
 *    a cancellation fee is charged; the driver gets it less FUO's commission.
 *  - Driver, rider did not come: after NO_SHOW_WAIT_S at pickup the driver can cancel as a no-show; same fee.
 *  - Driver drops the trip for any other reason: the trip goes back to the search and another driver is found.
 */
export async function cancelRules(q: any) {
  return {
    feeCents: Number(await getSetting(q, 'cancel_fee_cents', 3000)),
    freeS: Number(await getSetting(q, 'cancel_free_s', 120)),
    noShowS: Number(await getSetting(q, 'no_show_wait_s', 300)),
  };
}
/**
 * Why a rider cancels (picked from a list in the app). Two reasons never cost a fee:
 *  - driver_asked: drivers must not ask riders to cancel (often to take the trip off the app for cash). FUO's help desk
 *    gets a ticket so the driver can be checked. Used more than twice in 30 days, the normal fee rules apply again.
 *  - safety: a safety ticket goes straight to the top of the help desk queue.
 */
export const RIDER_CANCEL_REASONS = ['mistake', 'too_long', 'driver_asked', 'plans_changed', 'wrong_pickup', 'other_ride', 'safety', 'other'] as const;
export type RiderCancelReason = typeof RIDER_CANCEL_REASONS[number];
const CANCEL_LABEL: Record<RiderCancelReason, string> = {
  mistake: 'Requested by mistake', too_long: 'Driver is taking too long', driver_asked: 'Driver asked me to cancel', plans_changed: 'My plans changed',
  wrong_pickup: 'Wrong pickup location', other_ride: 'Found another ride', safety: 'I felt unsafe', other: 'Other',
};

export async function cancel(ctx: Ctx, user: AuthUser, id: string, reason?: string, reasonCode?: RiderCancelReason) {
  const t0 = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [id]);
  if (!t0) throw notFound('Trip');
  const actor = actorFor(user, t0);
  const rules = await cancelRules(ctx.db);
  const now = ctx.now().getTime();
  let feeCents = 0, feeKind = '';
  if (actor === 'driver' && ['accepted', 'arrived'].includes(t0.status)) {
    if (reason === 'no_show') {
      if (t0.status !== 'arrived' || now - new Date(t0.arrived_at).getTime() < rules.noShowS * 1000)
        throw badRequest('no_show_too_early', `Wait ${Math.round(rules.noShowS / 60)} minutes at pickup before cancelling as a no-show`);
      feeCents = rules.feeCents; feeKind = 'no_show_fee';
    } else {
      // Not a no-show: find the rider another driver instead of cancelling their trip.
      await tx(ctx.db, async (c) => {
        const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [id]);
        assertTransition(t.status, 'requested', 'driver');
        await c.query(`UPDATE trip_offers SET status = 'declined', responded_at = now() WHERE trip_id = $1 AND driver_id = $2 AND status = 'accepted'`, [id, user.id]);
        await c.query(`UPDATE trips SET status = 'requested', driver_id = NULL, vehicle_id = NULL, accepted_at = NULL, arrived_at = NULL, requested_at = now() WHERE id = $1`, [id]);
        await c.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1, 'driver_dropped', $2, $3)`, [id, user.id, { reason: reason ?? null }]);
        await audit(c, user, 'trip.driver_dropped', 'trip', id, { reason });
      });
      await ctx.publish(ch.user(t0.rider_id), { type: 'trip_status', tripId: id, status: 'requested', note: 'Your driver could not come. We are finding you another driver.' });
      await dispatchTrip(ctx, id);
      return { id, status: 'requested', refound: true };
    }
  }
  let feeNote: string | null = null;
  if (actor === 'rider' && (t0.status === 'arrived' || (t0.status === 'accepted' && now - new Date(t0.accepted_at).getTime() > rules.freeS * 1000))) {
    feeCents = rules.feeCents; feeKind = 'late_cancellation_fee';
    if (reasonCode === 'safety') { feeCents = 0; feeNote = 'No fee: you told us you felt unsafe.'; }
    if (reasonCode === 'too_long' && (await lateness(ctx, t0))?.canSwap) { feeCents = 0; feeNote = 'No fee: your driver was late.'; }
    if (reasonCode === 'driver_asked') {
      const n = Number((await one(ctx.db, `SELECT count(*) n FROM trips WHERE rider_id = $1 AND cancel_reason = 'driver_asked' AND requested_at > $2::timestamptz - interval '30 days'`, [user.id, ctx.now()]))!.n);
      if (n < 2) { feeCents = 0; feeNote = 'No fee: drivers must not ask riders to cancel. Our team will look into it.'; }
    }
  }
  if (actor === 'rider' && reasonCode) reason = reasonCode;
  await move(ctx, user, id, 'cancelled', async (c, t) => {
    // The fee was decided from an earlier read: if the trip changed since (the driver dropped it a moment ago), no fee.
    if (t.status !== t0.status || t.driver_id !== t0.driver_id) feeCents = 0;
    await c.query('UPDATE trips SET cancelled_by = $2, cancel_reason = $3 WHERE id = $1', [id, user.id, reason ?? null]);
    if (t.status === 'in_progress') await audit(c, user, 'trip.force_cancelled', 'trip', id, { reason });
    return { reason, feeCents };
  });
  let fee: { cents: number; kind: string; status: string } | null = null;
  if (feeCents && t0.driver_id) {
    try {
      // Capture only the fee from the hold and release the rest; trips without a hold are charged the old way.
      const r = (await captureCancellationFee(ctx, id, feeCents, feeKind)) ?? await chargeRiderForDriver(ctx, t0.rider_id, t0.driver_id, feeCents, `${feeKind}:${id}`, `${t0.ref}-cancel`, feeKind, t0.platform_fee_bps, id);
      fee = { cents: feeCents, kind: feeKind, status: r.status };
    } catch (e) {
      fee = { cents: feeCents, kind: feeKind, status: 'failed' };
      await audit(ctx.db, 'system', 'cancel_fee.failed', 'trip', id, { reason: (e as Error).message });
    }
    await ctx.db.query('UPDATE trips SET cancel_fee_cents = $2 WHERE id = $1', [id, fee.status === 'succeeded' ? feeCents : 0]);
  }
  if (!fee || fee.status !== 'succeeded') await releaseTrip(ctx, id, fee ? 'fee_not_collected' : 'cancelled_no_fee');
  // Reward credit set aside for the ride goes back (a cancellation fee is never paid with promotional credit).
  await releaseReward(ctx, id, 'Ride cancelled');
  if (actor === 'rider' && t0.driver_id && (reasonCode === 'driver_asked' || reasonCode === 'safety')) {
    const label = CANCEL_LABEL[reasonCode];
    await createTicket(ctx, user, { asRole: 'rider', category: reasonCode === 'safety' ? 'safety' : 'driver', tripId: id,
      message: `Cancelled trip ${t0.ref}: ${label}.` }).catch((e) => audit(ctx.db, 'system', 'cancel_ticket.failed', 'trip', id, { reason: (e as Error).message }));
  }
  return { ...(await getTrip(ctx, user, id)), cancellationFee: fee, cancelReason: reasonCode ? CANCEL_LABEL[reasonCode] : reason ?? null, feeNote };
}

export async function rate(ctx: Ctx, user: AuthUser, id: string, stars: number, tags: string[], comment?: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (t.status !== 'completed') throw badRequest('not_completed', 'Rate after the trip');
  const to = t.rider_id === user.id ? t.driver_id : t.driver_id === user.id ? t.rider_id : null;
  if (!to) throw forbidden();
  await tx(ctx.db, async (c) => {
    await c.query('INSERT INTO ratings (trip_id, from_user, to_user, stars, tags, comment) VALUES ($1,$2,$3,$4,$5,$6)', [id, user.id, to, stars, tags, comment ?? null])
      .catch((e) => { if (e.code === '23505') throw conflict('already_rated', 'You already rated this trip'); throw e; });
    await c.query(`UPDATE users SET rating = (SELECT round(avg(stars)::numeric, 2) FROM (SELECT stars FROM ratings WHERE to_user = $1 ORDER BY created_at DESC LIMIT 500) x) WHERE id = $1`, [to]);
  });
  return { ok: true };
}

/**
 * Rider-driver chat stays open for 24 hours after the trip (forgot something, a question about the trip),
 * and for as long as a lost-item case is open. After that, Help reaches the driver through FUO.
 */
export async function chatOpen(ctx: Ctx, id: string, status?: string) {
  const t = await one(ctx.db, `SELECT t.status, t.completed_at, EXISTS (SELECT 1 FROM lost_items l WHERE l.trip_id = t.id AND l.status NOT IN ('returned','closed','not_found')) AS lost_open
    FROM trips t WHERE t.id = $1`, [id]);
  if (!t) return false;
  if (['accepted', 'arrived', 'in_progress'].includes(t.status)) return true;
  return t.status === 'completed' && (t.lost_open || ctx.now().getTime() - new Date(t.completed_at).getTime() < 24 * 3600_000);
}

/** Rider-driver chat. Typed or dictated (voice-to-text on the phone); translated for the reader when AI is on. */
export async function sendMessage(ctx: Ctx, user: AuthUser, id: string, body: string, opts: { viaVoice?: boolean } = {}) {
  const t = await one(ctx.db, 'SELECT rider_id, driver_id, status FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (![t.rider_id, t.driver_id].includes(user.id)) throw forbidden();
  if (!(await chatOpen(ctx, id, t.status))) throw badRequest('chat_closed', 'Chat is open during the trip and for 24 hours after it (longer while a lost item is being returned). After that, use Help.');
  const other = user.id === t.rider_id ? t.driver_id : t.rider_id;
  const reader = await one(ctx.db, 'SELECT coalesce(chat_lang, locale) AS lang FROM users WHERE id = $1', [other]);
  const tr = await ctx.ai.translate(body, reader?.lang ?? 'en');
  const m = await one(ctx.db, `INSERT INTO trip_messages (trip_id, sender_id, body, original_body, lang, via_voice, translated_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, sent_at`,
    [id, user.id, tr.translated ? tr.text : body, tr.translated ? body : null, tr.lang, !!opts.viaVoice, tr.translated ? tr.provider : null]);
  const out = { id: m!.id, tripId: id, from: user.id, body: tr.translated ? tr.text : body, original: tr.translated ? body : null, lang: tr.lang, viaVoice: !!opts.viaVoice, sentAt: m!.sent_at };
  await ctx.publish(ch.user(other), { type: 'message', ...out });
  return out;
}

export async function messages(ctx: Ctx, user: AuthUser, id: string) {
  const t = await one(ctx.db, 'SELECT rider_id, driver_id FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (![t.rider_id, t.driver_id].includes(user.id) && !user.roles.some((r) => r === 'security' || r === 'admin')) throw forbidden();
  return many(ctx.db, `SELECT id, sender_id AS "from", body, original_body AS original, lang, via_voice AS "viaVoice", sent_at AS "sentAt"
    FROM trip_messages WHERE trip_id = $1 ORDER BY id`, [id]);
}

/** One-tap replies, as in the prototype. */
export async function quickReplies(ctx: Ctx, user: AuthUser, id: string) {
  const t = await one(ctx.db, 'SELECT rider_id, driver_id, status FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (t.driver_id === user.id) return ["I'm outside", 'Running 2 min late', 'Which entrance are you at?', "I'm at the pickup point", 'Traffic is heavy, nearly there'];
  if (t.rider_id === user.id) return t.status === 'in_progress'
    ? ['Please drive slower', 'Can we stop briefly?', 'Please use the main entrance', 'Thank you!']
    : ["I'm coming out now", "I'm at the main entrance", 'Please wait 2 minutes', "I'm wearing a red jacket", 'Call me when you arrive'];
  throw forbidden();
}
