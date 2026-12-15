/**
 * Live driver positions.
 *   Redis  drivers:geo           GEO set of ONLINE drivers (fast nearest search)
 *   Redis  driver:{id}:state     hash {lat,lng,heading,speed,at}
 *   PG     driver_presence       mirror so dispatch can rebuild Redis after a restart
 *   PG     trip_routes           breadcrumbs while on a trip (evidence + fare disputes)
 */
import type { Ctx } from '../../context.js';
import { ch } from '../../context.js';
import { one, many } from '../../db/pool.js';
import { pointWkt, LatLng } from '../../lib/geo.js';
import { zoneAt } from '../hotspots/service.js';
import { position as routeWatch } from '../trips/routelock.js';

export const GEO_KEY = 'drivers:geo';
const stateKey = (id: string) => `driver:${id}:state`;

export interface Fix extends LatLng { heading?: number; speedKmh?: number; accuracyM?: number }

export async function setOnline(ctx: Ctx, driverId: string, p: LatLng) {
  await ctx.redis.multi()
    .geoadd(GEO_KEY, p.lng, p.lat, driverId)
    .hset(stateKey(driverId), { lat: p.lat, lng: p.lng, at: ctx.now().getTime() })
    .exec();
  await ctx.db.query(`INSERT INTO driver_presence (driver_id, online, location, updated_at) VALUES ($1, true, $2::geography, now())
    ON CONFLICT (driver_id) DO UPDATE SET online = true, location = EXCLUDED.location, updated_at = now()`, [driverId, pointWkt(p)]);
  await ctx.db.query(`INSERT INTO driver_status_log (driver_id, status, location) VALUES ($1,'online',$2::geography)`, [driverId, pointWkt(p)]);
}

export async function setOffline(ctx: Ctx, driverId: string) {
  await ctx.redis.multi().zrem(GEO_KEY, driverId).del(stateKey(driverId)).exec();
  await ctx.db.query('UPDATE driver_presence SET online = false, updated_at = now() WHERE driver_id = $1', [driverId]);
  await ctx.db.query(`INSERT INTO driver_status_log (driver_id, status) VALUES ($1,'offline')`, [driverId]);
}

/** Called for every GPS fix from the driver app (HTTP or WebSocket), every 3-5 s on a trip. */
export async function ingest(ctx: Ctx, driverId: string, f: Fix) {
  const online = await ctx.redis.exists(stateKey(driverId));
  if (online) {
    await ctx.redis.multi()
      .geoadd(GEO_KEY, f.lng, f.lat, driverId)
      .hset(stateKey(driverId), { lat: f.lat, lng: f.lng, heading: f.heading ?? '', speed: f.speedKmh ?? '', at: ctx.now().getTime() })
      .exec();
  }
  await ctx.db.query('UPDATE driver_presence SET location = $2::geography, heading = $3, updated_at = now() WHERE driver_id = $1',
    [driverId, pointWkt(f), f.heading ?? null]);

  const trip = await one(ctx.db, `SELECT id, rider_id, status FROM trips WHERE driver_id = $1 AND status IN ('accepted','arrived','in_progress')`, [driverId]);
  if (!trip) return { trip: null };
  await ctx.db.query('INSERT INTO trip_routes (trip_id, driver_id, location, speed_kmh, heading) VALUES ($1,$2,$3::geography,$4,$5)',
    [trip.id, driverId, pointWkt(f), f.speedKmh ?? null, f.heading ?? null]);
  const zone = trip.status === 'in_progress' ? await zoneAt(ctx.db, f) : undefined;
  const ev = { type: 'driver_location', tripId: trip.id, lat: f.lat, lng: f.lng, heading: f.heading ?? null, zone: zone?.zone, zoneLabel: zone?.label };
  await ctx.publish(ch.user(trip.rider_id), ev);
  await ctx.publish(ch.user(driverId), ev);
  if (trip.status === 'in_progress') await routeWatch(ctx, trip.id, f, 'driver').catch((e) => ctx.log.error(e, 'route watch failed'));
  return { trip: trip.id, zone };
}

export interface Nearby { driverId: string; distanceM: number; ageS: number }

export async function nearby(ctx: Ctx, p: LatLng, radiusM: number, count = 50): Promise<Nearby[]> {
  const res = (await ctx.redis.geosearch(GEO_KEY, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST')) as [string, string][];
  const now = ctx.now().getTime();
  const out: Nearby[] = [];
  for (const [id, dist] of res) {
    const at = Number(await ctx.redis.hget(stateKey(id), 'at'));
    out.push({ driverId: id, distanceM: Math.round(Number(dist)), ageS: at ? Math.round((now - at) / 1000) : 99999 });
  }
  return out;
}

/** Rebuild Redis from Postgres after a Redis restart (called at API start-up). */
export async function rehydrate(ctx: Ctx, maxAgeS: number) {
  const rows = await many(ctx.db, `SELECT driver_id, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, extract(epoch FROM updated_at)*1000 AS at
    FROM driver_presence WHERE online AND location IS NOT NULL AND updated_at > now() - $1 * interval '1 second'`, [maxAgeS]);
  for (const r of rows) {
    await ctx.redis.multi().geoadd(GEO_KEY, r.lng, r.lat, r.driver_id).hset(stateKey(r.driver_id), { lat: r.lat, lng: r.lng, at: Math.round(r.at) }).exec();
  }
  return rows.length;
}
