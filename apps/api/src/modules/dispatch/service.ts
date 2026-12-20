/**
 * Dispatcher: one offer at a time, nearest suitable driver first, OFFER_TIMEOUT_S to answer.
 * The search widens in circles (DISPATCH_RINGS_M, e.g. 1.5 → 3 → 5 → 8 → 12 km): a further driver is only asked
 * when no suitable driver in a closer circle is free or every one of them has declined or ignored the trip.
 * Declined or expired -> next driver. 'no_driver' after SEARCH_TIMEOUT_S, or once MAX_DISPATCH_ATTEMPTS drivers declined / ignored it.
 * Favourite drivers: a free, suitable favourite of the rider who would reach the pickup at most favourite_extra_s after
 * the driver who would be asked anyway is asked first (at most favourite_max_asks of them per trip).
 * Safe with several API instances: trip rows are locked (FOR UPDATE / SKIP LOCKED) and the
 * database allows only one pending offer per trip and per driver.
 */
import { riderCard } from '../trips/rider-card.js';
import type { Ctx } from '../../context.js';
import { driverLaunchOffer } from '../../lib/settings.js';
import { riderNeedsView } from '../trips/access.js';
import { ch } from '../../context.js';
import { one, many, tx, Tx, type Q } from '../../db/pool.js';
import { splitFare } from '../../lib/money.js';
import { recordUnfulfilled } from '../pricing/engine.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { ESCORT_OK_SQL } from '../escort/service.js';
import { rankCandidates, isNight, etaSeconds, Candidate } from './eligibility.js';
import { assertTransition, newPin } from '../trips/stateMachine.js';
import { nearby, positionsOf } from '../location/service.js';
import { favouritesFor } from '../favourites/service.js';
import { getSetting } from '../../lib/settings.js';
import { zoneAt, recordDemand } from '../hotspots/service.js';
import { randomInt } from 'node:crypto';
import { shareTrip } from '../trips/share.js';
import { readyForDispatch, releaseTrip } from '../payments/holds.js';

// Falls back to the launch list if the setting is missing, so a missing row can never let undocumented drivers through.
const REQUIRED_DOCS = `coalesce((SELECT value FROM platform_settings WHERE key = 'required_driver_documents'), '["licence","pdp","vehicle_registration","bank_confirmation"]'::jsonb)`;

/** The search circles, capped at DISPATCH_RADIUS_M. */
export function rings(ctx: Ctx) {
  const l = ctx.cfg.DISPATCH_RINGS_M.filter((r) => r <= ctx.cfg.DISPATCH_RADIUS_M);
  return l.length ? l : [ctx.cfg.DISPATCH_RADIUS_M];
}
const maxRadius = (ctx: Ctx) => rings(ctx)[rings(ctx).length - 1];

async function loadCandidates(ctx: Ctx, c: Tx, trip: any, favourites: string[] = []): Promise<Candidate[]> {
  // Look past busy drivers: in a busy area the nearest 100 may all be on a trip or holding an offer, while free
  // drivers wait a little further out. Take up to 400 from Redis, drop the busy ones, then check the nearest 100 fully.
  let near = await nearby(ctx, { lat: trip.plat, lng: trip.plng }, maxRadius(ctx), 400);
  if (near.length > 100) {
    const busy = new Set((await many(c, `SELECT driver_id FROM trips WHERE driver_id = ANY($1::uuid[]) AND status IN ('accepted','arrived','in_progress')
      UNION SELECT driver_id FROM trip_offers WHERE driver_id = ANY($1::uuid[]) AND status = 'pending'`, [near.map((n) => n.driverId)])).map((r) => r.driver_id));
    // Phones that went quiet go to the back (still nearest first within each group), so they cannot fill the list
    // and hide a live driver a little further out.
    const quiet = (n: { ageS: number }) => Number(n.ageS > ctx.cfg.LOCATION_STALE_S);
    near = near.filter((n) => !busy.has(n.driverId)).sort((a, b) => quiet(a) - quiet(b)).slice(0, 100);
  }
  // The rider's favourite drivers are looked up directly, so one a little further out than that list can still be asked first.
  const have = new Set(near.map((n) => n.driverId));
  const fav = await positionsOf(ctx, favourites.filter((id) => !have.has(id)), { lat: trip.plat, lng: trip.plng });
  near = near.concat(fav.filter((n) => n.distanceM <= maxRadius(ctx)));
  if (!near.length) return [];
  // Busy drivers and approved documents are read once for the whole list (not once per driver), so the search stays
  // fast even when the tables have just grown and Postgres has no fresh statistics yet.
  const rows = await many(c, `
    WITH busy AS (
      SELECT driver_id FROM trips WHERE driver_id = ANY($1::uuid[]) AND status IN ('accepted','arrived','in_progress')
      UNION SELECT driver_id FROM trip_offers WHERE driver_id = ANY($1::uuid[]) AND status = 'pending'
    ), docs AS (
      SELECT driver_id, array_agg(DISTINCT kind) AS kinds FROM driver_documents
      WHERE driver_id = ANY($1::uuid[]) AND status = 'approved' AND (expires_on IS NULL OR expires_on >= current_date) GROUP BY driver_id
    )
    SELECT u.id, u.status, u.gender, u.gender_verified, dp.approval_status, dp.women_riders_only, dp.avoid_red_zones_at_night,
           dp.offers_child_seat, dp.accepts_pets, dp.wheelchair_accessible, v.ride_class, v.seats, v.checked_at IS NOT NULL AS vehicle_checked,
           dp.support_partner, dp.drives_manual, dp.dmc_insurance_ref,
           CASE WHEN dp.escort_status = 'approved' THEN ${ESCORT_OK_SQL} ELSE false END AS escort_ok, dp.escort_company_id,
           CASE WHEN dp.heading_home IS NULL THEN NULL ELSE (SELECT ST_Distance(dp.heading_home, t.dropoff) < ST_Distance(dp.heading_home, t.pickup) FROM trips t WHERE t.id = $2) END AS towards_home,
           coalesce(docs.kinds, '{}') @> ARRAY(SELECT jsonb_array_elements_text(${REQUIRED_DOCS})) AS docs_ok,
           busy.driver_id IS NOT NULL AS busy
    FROM users u JOIN driver_profiles dp ON dp.user_id = u.id
    LEFT JOIN vehicles v ON v.driver_id = u.id AND v.active
    LEFT JOIN docs ON docs.driver_id = u.id
    LEFT JOIN busy ON busy.driver_id = u.id
    WHERE u.id = ANY($1::uuid[])`, [near.map((n) => n.driverId), trip.id]);
  return rows.map((r) => {
    const n = near.find((x) => x.driverId === r.id)!;
    return {
      driverId: r.id, rideClass: r.ride_class ?? '', online: true, locationAgeS: n.ageS, distanceM: n.distanceM,
      userStatus: r.status, approvalStatus: r.approval_status, docsOk: r.docs_ok, vehicleChecked: !!r.vehicle_checked, busy: r.busy, seats: r.seats ?? 0,
      gender: r.gender, genderVerified: !!r.gender_verified, womenRidersOnly: r.women_riders_only, avoidRedZonesAtNight: r.avoid_red_zones_at_night,
      wheelchair: r.wheelchair_accessible, childSeat: r.offers_child_seat, pets: r.accepts_pets,
      dmc: { supportPartner: !!r.support_partner, drivesManual: !!r.drives_manual, insured: !!r.dmc_insurance_ref },
      escortOk: !!r.escort_ok, escortCompanyId: r.escort_company_id ?? null, towardsHome: r.towards_home ?? null,
    };
  });
}

/** Try to offer a 'requested' trip to the best driver. Returns the offer, or null. */
export async function dispatchTrip(ctx: Ctx, tripId: string) {
  // Drivers this booking is offering right now. A short Redis claim lets other bookings skip a driver who is being
  // offered a trip, instead of queueing on the database's one-pending-offer rule (which still has the final say).
  const claims: string[] = [];
  // No driver sees a card or wallet trip before its payment hold is confirmed by the gateway.
  if (!(await readyForDispatch(ctx, tripId))) return null;
  try {
    return await offerOnce(ctx, tripId, claims);
  } finally {
    if (claims.length) await ctx.redis.del(...claims).catch(() => {});
  }
}

async function offerOnce(ctx: Ctx, tripId: string, claims: string[]) {
  const res = await tx(ctx.db, async (c) => {
    // Only the booker's gender is verified: for a ride booked for someone else it is unknown.
    const trip = await one(c, `SELECT t.*, ST_Y(t.pickup::geometry) AS plat, ST_X(t.pickup::geometry) AS plng, CASE WHEN u.gender_verified AND t.booked_for IS NULL THEN u.gender ELSE 'undisclosed' END AS rider_gender, u.access_needs AS rider_needs,
      u.full_name AS rider_name, u.rating AS rider_rating, u.photo_key AS rider_photo_key, u.identity_status AS rider_identity
      FROM trips t JOIN users u ON u.id = t.rider_id WHERE t.id = $1 FOR UPDATE OF t SKIP LOCKED`, [tripId]);
    if (!trip || trip.status !== 'requested') return null;
    const declined = (await many(c, `SELECT driver_id FROM trip_offers WHERE trip_id = $1 AND status IN ('declined','expired')`, [tripId])).map((r) => r.driver_id);
    const zone = await zoneAt(c, { lat: trip.plat, lng: trip.plng });
    const favs = new Set(await favouritesFor(c, trip.rider_id));   // empty when the rider turned "favourites first" off
    const cands = await loadCandidates(ctx, c, trip, [...favs]);
    const needs = {
      rideClass: trip.ride_class, pax: trip.pax, riderGender: trip.rider_gender, womenOnly: !!trip.options.womenOnly,
      declined, pickupZone: zone.zone, isNight: isNight(ctx.now(), ctx.cfg.TIMEZONE), options: trip.options,
      dmc: trip.ride_class === 'dmc' && trip.dmc ? { gearbox: trip.dmc.gearbox } : null,
      escortCompanyId: trip.escort?.vip?.companyId ?? null,
    };
    // Smallest circle with at least one suitable, free driver who has not already said no.
    let eligible: Candidate[] = [], skipped: { driverId: string; reasons: string[] }[] = [], ringM = maxRadius(ctx);
    for (const r of rings(ctx)) {
      ({ eligible, skipped } = rankCandidates(cands, needs, { maxLocationAgeS: ctx.cfg.LOCATION_STALE_S, radiusM: r }));
      ringM = r;
      if (eligible.length) break;
    }
    // Favourites first: free, suitable favourites who would reach the pickup at most favourite_extra_s after the driver
    // who would be asked anyway (anywhere in the search area when nobody else is free), nearest first. Only
    // favourite_max_asks of them per trip go ahead of the others, so a rider with many favourites never waits long.
    let first: Candidate[] = [];
    if (favs.size) {
      const asked = (await one(c, 'SELECT count(*)::int AS n FROM trip_offers WHERE trip_id = $1 AND favourite', [tripId])).n as number;
      const maxAsks = Number(await getSetting(c, 'favourite_max_asks', 2));
      if (asked < maxAsks) {
        const limitS = eligible.length ? etaSeconds(eligible[0].distanceM) + Number(await getSetting(c, 'favourite_extra_s', 300)) : Infinity;
        first = rankCandidates(cands.filter((x) => favs.has(x.driverId)), needs, { maxLocationAgeS: ctx.cfg.LOCATION_STALE_S, radiusM: maxRadius(ctx) }).eligible
          .filter((x) => etaSeconds(x.distanceM) <= limitS).sort((a, b) => a.distanceM - b.distanceM).slice(0, maxAsks - asked);
      }
    }
    const order = [...first, ...eligible.filter((e) => !first.some((f) => f.driverId === e.driverId))];

    if (!order.length) {
      // Keep searching until SEARCH_TIMEOUT_S has passed or MAX_DISPATCH_ATTEMPTS drivers declined / ignored the trip.
      const attempts = trip.dispatch_attempts + 1;
      const searchingS = (ctx.now().getTime() - new Date(trip.requested_at).getTime()) / 1000;
      if (declined.length >= ctx.cfg.MAX_DISPATCH_ATTEMPTS || searchingS >= ctx.cfg.SEARCH_TIMEOUT_S) {
        assertTransition('requested', 'no_driver', 'system');
        await c.query(`UPDATE trips SET status = 'no_driver', dispatch_attempts = $2 WHERE id = $1`, [tripId, attempts]);
        await c.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'no_driver',$2)`, [tripId, { skipped: skipped.slice(0, 20) }]);
        await recordDemand(ctx, { lat: trip.plat, lng: trip.plng }, ctx.now(), true);
        await recordUnfulfilled(ctx, { lat: trip.plat, lng: trip.plng }, tripId);
        return { kind: 'no_driver' as const, trip };
      }
      await c.query('UPDATE trips SET dispatch_attempts = $2 WHERE id = $1', [tripId, attempts]);
      return null;
    }
    for (const d of order) {
      const key = `dispatch:claim:${d.driverId}`;
      if (!(await ctx.redis.set(key, tripId, 'PX', 5000, 'NX'))) continue;   // another booking is offering this driver
      claims.push(key);
      try {
        await c.query('SAVEPOINT offer');
        // Timed by the same clock that expires it (sweep, respond, the driver's offer screen).
        const favourite = favs.has(d.driverId);
        const offer = await one(c, `INSERT INTO trip_offers (trip_id, driver_id, distance_m, eta_s, expires_at, favourite)
          VALUES ($1,$2,$3,$4, $6::timestamptz + $5 * interval '1 second', $7) RETURNING *`,
          [tripId, d.driverId, d.distanceM, etaSeconds(d.distanceM), ctx.cfg.OFFER_TIMEOUT_S, ctx.now(), favourite]);
        await c.query('RELEASE SAVEPOINT offer');
        assertTransition('requested', 'offered', 'system');
        await c.query(`UPDATE trips SET status = 'offered' WHERE id = $1`, [tripId]);
        await c.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'offered',$2)`,
          [tripId, { driverId: d.driverId, distanceM: d.distanceM, searchRadiusM: ringM, ...(favourite ? { favourite: true } : {}) }]);
        return { kind: 'offer' as const, trip, offer };
      } catch (e: any) {
        await c.query('ROLLBACK TO SAVEPOINT offer');
        if (e.code !== '23505') throw e;   // driver got another offer a moment ago: try the next one
      }
    }
    return null;
  });
  if (res?.kind === 'offer') {
    const t = res.trip;
    await ctx.publish(ch.user(res.offer.driver_id), {
      type: 'offer', offerId: res.offer.id, tripId, expiresAt: res.offer.expires_at, distanceM: res.offer.distance_m, etaS: res.offer.eta_s,
      favourite: !!res.offer.favourite,   // this rider saved the driver as a favourite
      pickup: { lat: t.plat, lng: t.plng, address: t.pickup_address }, rideClass: t.ride_class, pax: t.pax,
      fareCents: t.fare_cents, waitingFeeCents: t.waiting_fee_cents, platformFeeBps: t.platform_fee_bps, options: t.options,
      earnings: await offerEarnings(ctx.db, res.offer.driver_id, t),
      riderNeeds: riderNeedsView(t.rider_needs),
      rider: await riderCard(ctx, t),
      ...(t.dmc ? { dmc: { car: t.dmc.car, registration: t.dmc.registration, gearbox: t.dmc.gearbox } } : {}),
    });
    await ctx.publish(ch.user(t.rider_id), { type: 'trip_status', tripId, status: 'offered' });
    return res.offer;
  }
  if (res?.kind === 'no_driver') {
    await releaseTrip(ctx, tripId, 'no_driver');   // nobody could take it: the whole hold goes back
    await ctx.publish(ch.user(res.trip.rider_id), { type: 'trip_status', tripId, status: 'no_driver' });
  }
  return null;
}

export async function respond(ctx: Ctx, driverId: string, offerId: string, accept: boolean) {
  const out = await tx(ctx.db, async (c) => {
    // Lock the trip first, then the offer: the same order as cancel and the dispatcher, so an accept and a
    // cancel at the same moment wait for each other instead of deadlocking.
    const o0 = await one(c, 'SELECT trip_id, driver_id FROM trip_offers WHERE id = $1', [offerId]);
    if (!o0) throw notFound('Offer');
    if (o0.driver_id !== driverId) throw forbidden();
    const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [o0.trip_id]);
    const o = await one(c, 'SELECT * FROM trip_offers WHERE id = $1 FOR UPDATE', [offerId]);
    if (o.status !== 'pending') throw conflict('offer_closed', 'This offer is no longer available');
    if (new Date(o.expires_at) < ctx.now()) {
      await c.query(`UPDATE trip_offers SET status = 'expired', responded_at = now() WHERE id = $1`, [offerId]);
      if (t.status === 'offered') await c.query(`UPDATE trips SET status = 'requested' WHERE id = $1`, [t.id]);
      return { expired: true as const, trip: t };
    }
    if (!accept) {
      await c.query(`UPDATE trip_offers SET status = 'declined', responded_at = now() WHERE id = $1`, [offerId]);
      assertTransition(t.status, 'requested', 'driver');
      await c.query(`UPDATE trips SET status = 'requested' WHERE id = $1`, [t.id]);
      await c.query(`INSERT INTO trip_events (trip_id, type, actor_id) VALUES ($1,'declined',$2)`, [t.id, driverId]);
      return { declined: true as const, trip: t };
    }
    assertTransition(t.status, 'accepted', 'driver');
    const v = await one(c, 'SELECT id, checked_at FROM vehicles WHERE driver_id = $1 AND active', [driverId]);
    // The car the rider is told to look for must be one FUO has checked (the vehicle may have changed since the offer).
    if (v && !v.checked_at) throw conflict('vehicle_not_checked', 'FUO has not checked your new vehicle yet');
    await c.query(`UPDATE trip_offers SET status = 'accepted', responded_at = now() WHERE id = $1`, [offerId]);
    await c.query(`UPDATE trips SET status = 'accepted', driver_id = $2, vehicle_id = $3, accepted_at = now() WHERE id = $1`, [t.id, driverId, v?.id ?? null]);
    // Launch offer: a lower commission on this driver's first rides, fixed on the trip now. A trip that moved
    // from another driver goes back to the standard rate first, so the offer never carries over.
    await c.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [driverId]);
    const std = t.standard_fee_bps ?? t.platform_fee_bps;
    const lo = await driverLaunchOffer(c, driverId);
    const useOffer = lo.active && lo.feeBps < std;
    await c.query('UPDATE trips SET platform_fee_bps = $2, launch_offer = $3, standard_fee_bps = $4 WHERE id = $1',
      [t.id, useOffer ? lo.feeBps : std, useOffer, useOffer ? std : t.standard_fee_bps]);
    // A trip that moved to a new driver (the first one cancelled or was late) gets a fresh PIN.
    await c.query(`INSERT INTO pins (trip_id, pin) VALUES ($1,$2)
      ON CONFLICT (trip_id) DO UPDATE SET pin = EXCLUDED.pin, attempts = 0, verified_at = NULL, duress_at = NULL`, [t.id, newPin(randomInt)]);
    await c.query(`INSERT INTO trip_events (trip_id, type, actor_id) VALUES ($1,'accepted',$2)`, [t.id, driverId]);
    return { accepted: true as const, trip: t };
  });
  if ('expired' in out) { await dispatchTrip(ctx, out.trip.id); throw badRequest('offer_expired', 'This offer expired'); }
  if ('declined' in out) { await dispatchTrip(ctx, out.trip.id); return { status: 'declined' }; }
  await ctx.publish(ch.user(out.trip.rider_id), { type: 'trip_status', tripId: out.trip.id, status: 'accepted', driverId });
  // Parcel receiver/sender, or the person a ride is for: driver details, plate and the tracking link, automatically.
  await shareTrip(ctx, out.trip.id).catch((e) => ctx.log.error({ err: e, tripId: out.trip.id }, 'share failed'));
  return { status: 'accepted', tripId: out.trip.id };
}

/**
 * Periodic sweep (every 2 s): expire unanswered offers, release scheduled trips 15 min before
 * pickup, and (re)dispatch every trip that is waiting for a driver.
 */
export async function sweep(ctx: Ctx) {
  // Trips are locked before their offers (the same order as accept and cancel); a trip busy elsewhere waits for the next sweep.
  const expired = await many(ctx.db, `
    WITH due AS MATERIALIZED (SELECT t.id FROM trips t
               WHERE t.id IN (SELECT trip_id FROM trip_offers WHERE status = 'pending' AND expires_at < $1::timestamptz) FOR UPDATE OF t SKIP LOCKED),
         x AS (UPDATE trip_offers o SET status = 'expired', responded_at = now() FROM due
               WHERE o.trip_id = due.id AND o.status = 'pending' AND o.expires_at < $1::timestamptz RETURNING o.trip_id, o.driver_id)
    UPDATE trips t SET status = 'requested' FROM x WHERE t.id = x.trip_id AND t.status = 'offered' RETURNING t.id`, [ctx.now()]);
  // Scheduled trips go to the search one at a time. A rider who is still on another trip keeps the scheduled one
  // until that trip ends (one live trip per rider), and one trip that cannot move never stops the sweep for everyone.
  const due = await many(ctx.db, `SELECT s.id FROM trips s WHERE s.status = 'scheduled' AND s.scheduled_for <= $1::timestamptz + interval '15 minutes'
      AND NOT EXISTS (SELECT 1 FROM trips l WHERE l.rider_id = s.rider_id AND l.status IN ('requested','offered','accepted','arrived','in_progress'))
    ORDER BY s.scheduled_for LIMIT 200`, [ctx.now()]);
  for (const s of due) {
    await ctx.db.query(`UPDATE trips SET status = 'requested', requested_at = $2 WHERE id = $1 AND status = 'scheduled'`, [s.id, ctx.now()])
      .catch((e) => { if (e.code !== '23505') ctx.log.error({ err: e, tripId: s.id }, 'scheduled trip not released'); });
  }
  const waiting = await many(ctx.db, `SELECT id FROM trips WHERE status = 'requested' ORDER BY requested_at LIMIT 200`);
  let offers = 0;
  for (const w of waiting) {
    if (await dispatchTrip(ctx, w.id).catch((e) => { ctx.log.error({ err: e, tripId: w.id }, 'dispatch failed'); return null; })) offers++;
  }
  return { expired: expired.length, waiting: waiting.length, offers };
}

/**
 * What the driver will earn, shown before they accept: the fare minus FUO's commission (the launch offer's 10%
 * where it applies, else the standard 20%), plus 100% of the waiting fee. Tips and tolls are added in full later.
 */
export async function offerEarnings(q: Q, driverId: string, t: { fare_cents: number | string; waiting_fee_cents: number | string; platform_fee_bps: number | string; standard_fee_bps?: number | string | null }) {
  const std = Number(t.standard_fee_bps ?? t.platform_fee_bps);
  const lo = await driverLaunchOffer(q, driverId);
  const fee = lo.active && lo.feeBps < std ? lo.feeBps : std;
  const s = splitFare(Number(t.fare_cents), fee, Number(t.waiting_fee_cents));
  return { estimatedCents: s.driverTotal, commissionBps: fee, commissionCents: s.platformFee, launchOffer: fee < std, note: 'Tips and tolls go to you in full.' };
}
