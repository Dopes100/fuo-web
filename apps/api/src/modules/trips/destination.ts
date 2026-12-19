/**
 * Change destination during a trip (as riders know it from other apps). The fare is priced again with the same rules,
 * class, options and commission as the booking, from the pickup through any stops to the new drop-off.
 * The driver is told at once; the new price shows on the rider's screen and receipt.
 * Not for deliveries (the receiver and drop-off code are tied to the address), VIP Escort (the security company must approve)
 * or day hire (priced by time).
 */
import { fareChanged } from '../payments/holds.js';
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { pointWkt } from '../../lib/geo.js';
import { priceRules, getSetting } from '../../lib/settings.js';
import { quote as priceQuote } from '../pricing/rules.js';
import { audit } from '../../lib/audit.js';
import { relock } from './routelock.js';
import { priceCore } from '../pricing/dynamic.js';
import { rulesById } from '../pricing/engine.js';

export async function changeDestination(ctx: Ctx, user: AuthUser, id: string, to: { lat: number; lng: number; address: string }) {
  const r = await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [id]);
    if (!t) throw notFound('Trip');
    if (t.rider_id !== user.id) throw forbidden();
    if (!['accepted', 'arrived', 'in_progress'].includes(t.status)) throw badRequest('destination_not_now', 'You can change the destination once a driver is on the way');
    if (t.parcel) throw badRequest('destination_parcel', 'Deliveries go to the receiver you chose. Cancel and book again to change it.');
    if (t.ride_class === 'escort') throw badRequest('destination_vip', 'VIP routes are approved by the security company. Call them through the app to change it.');
    if (t.options?.hire) throw badRequest('destination_hire', 'Day hire is priced by time: tell your driver where to go');
    const cls = await one(c, 'SELECT * FROM ride_classes WHERE key = $1', [t.ride_class]);
    const stops = await many(c, 'SELECT seq, ST_Y(location::geometry) lat, ST_X(location::geometry) lng, address FROM trip_stops WHERE trip_id = $1 ORDER BY seq', [id]);
    const via = stops.slice(0, -1).map((s) => ({ lat: s.lat, lng: s.lng, address: s.address }));
    // During the ride the road already driven still counts: price from the pickup to where the car is now, then on to the new drop-off.
    const car = t.status === 'in_progress' ? await one(c, 'SELECT ST_Y(location::geometry) lat, ST_X(location::geometry) lng FROM driver_presence WHERE driver_id = $1 AND location IS NOT NULL', [t.driver_id]) : null;
    const route = await ctx.router.route(car ? [via[0], { lat: car.lat, lng: car.lng }, ...via.slice(1), to] : [...via, to]);
    const airport = await one(c, `SELECT 1 FROM zones WHERE kind = 'airport' AND active AND (ST_Covers(area, $1::geography) OR ST_Covers(area, $2::geography))`, [pointWkt(stops[0]), pointWkt(to)]);
    const rider = await one(c, 'SELECT pass_active_until FROM rider_profiles WHERE user_id = $1', [t.rider_id]);
    // Same rule version and the demand level locked at booking: today's demand never changes the price of this trip.
    const core = t.rule_version_id ? priceCore({ cls, rules: await rulesById(c, t.rule_version_id), distanceM: route.distanceM, durationS: route.durationS, pax: t.pax,
      multiplier: Number(t.demand_multiplier ?? 1), commissionBps: Number(t.standard_fee_bps ?? t.platform_fee_bps) }) : null;
    const q = priceQuote({ cls, distanceM: route.distanceM, pax: t.pax, options: t.options ?? {}, isAirport: !!airport,
      passActive: !!rider?.pass_active_until && new Date(rider.pass_active_until) > ctx.now(), hire: null, platformFeeBps: t.platform_fee_bps,
      core: core ? { cents: core.cents, label: `${cls.name} · ${(route.distanceM / 1000).toFixed(1)} km` } : null, floorCents: core?.detail.floorCents }, await priceRules(c));
    const minPay = Number(await getSetting(c, 'promo_min_charge_cents', 1000));
    const discount = Math.min(t.discount_cents ?? 0, Math.max(0, q.fareCents - minPay));
    await c.query(`UPDATE trips SET dropoff = $2::geography, dropoff_address = $3, distance_m = $4, fare_cents = $5, discount_cents = $6 WHERE id = $1`,
      [id, pointWkt(to), to.address, route.distanceM, q.fareCents, discount]);
    if (discount !== (t.discount_cents ?? 0)) await c.query('UPDATE promo_redemptions SET cents = $2 WHERE trip_id = $1', [id, discount]);
    await c.query('UPDATE trip_stops SET location = $3::geography, address = $4 WHERE trip_id = $1 AND seq = $2', [id, stops[stops.length - 1].seq, pointWkt(to), to.address]);
    const data = { from: t.dropoff_address, to: to.address, oldFareCents: t.fare_cents, newFareCents: q.fareCents };
    await c.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1,'destination_changed',$2,$3)`, [id, user.id, data]);
    await audit(c, user, 'trip.destination_changed', 'trip', id, data);
    // A new drop-off needs a new road: the rider's choice (fastest / medium / slowest) is kept, the watch starts again.
    if (t.route_choice) await relock(c, ctx, { ...t, dropoff: to }, t.route_choice);
    return { driverId: t.driver_id as string, data, pinVerified: t.status === 'in_progress' };
  });
  // Before the PIN the driver only sees the area, as with every booking.
  await ctx.publish(`user:${r.driverId}`, { type: 'destination_changed', tripId: id, fareCents: r.data.newFareCents, ...(r.pinVerified ? { address: r.data.to } : {}) });
  await ctx.publish(`user:${user.id}`, { type: 'destination_changed', tripId: id, fareCents: r.data.newFareCents });
  // A higher fare than the hold: tell the rider now and raise the hold where the gateway allows it.
  const rise = await fareChanged(ctx, id);
  return { id, dropoff: r.data.to, oldFareCents: r.data.oldFareCents, fareCents: r.data.newFareCents, ...(rise ? { fareIncrease: rise } : {}) };
}
