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
import { pointWkt, LatLng, haversine } from '../../lib/geo.js';
import { getSetting } from '../../lib/settings.js';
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
  // Postgres first: a GPS fix arriving meanwhile must not put the driver back from Postgres (see ingest).
  await ctx.db.query('UPDATE driver_presence SET online = false, updated_at = now() WHERE driver_id = $1', [driverId]);
  await ctx.redis.multi().zrem(GEO_KEY, driverId).del(stateKey(driverId)).exec();
  await ctx.db.query(`INSERT INTO driver_status_log (driver_id, status) VALUES ($1,'offline')`, [driverId]);
}

const badKey = (id: string) => `driver:${id}:gpsbad`;

/**
 * GPS errors. A fix is not used (car not moved, no route check) when the phone says it is less accurate than
 * gps_max_accuracy_m (100 m), or when it jumps further than a car can drive since the last good fix (over
 * gps_max_kmh, 220 km/h, and more than 300 m). This stops a bad fix from moving the car on the rider's map or
 * starting a false "the car left the route" alarm. If a trip gets no good fix for gps_poor_after_s (60 s),
 * the rider is told the car's position is approximate; when good fixes come back, they are told again.
 * Jump checks need the phone's accuracy figure (every phone sends it), so tools that send bare positions are not filtered.
 */
async function judgeFix(ctx: Ctx, driverId: string, f: Fix): Promise<'ok' | 'low_accuracy' | 'jump'> {
  const maxAcc = Number(await getSetting(ctx.db, 'gps_max_accuracy_m', 100));
  if (f.accuracyM != null && f.accuracyM > maxAcc) return 'low_accuracy';
  if (f.accuracyM == null) return 'ok';
  const prev = await ctx.redis.hgetall(stateKey(driverId));
  if (!prev?.at || prev.lat == null || prev.lat === '') return 'ok';
  const dist = haversine({ lat: Number(prev.lat), lng: Number(prev.lng) }, f);
  const dt = Math.max(1, (ctx.now().getTime() - Number(prev.at)) / 1000);
  const maxKmh = Number(await getSetting(ctx.db, 'gps_max_kmh', 220));
  return dist > 300 && (dist / dt) * 3.6 > maxKmh ? 'jump' : 'ok';
}

/** Called for every GPS fix from the driver app (HTTP or WebSocket), every 3-5 s on a trip. */
export async function ingest(ctx: Ctx, driverId: string, f: Fix) {
  const verdict = await judgeFix(ctx, driverId, f);
  if (verdict !== 'ok') return badFix(ctx, driverId, verdict, f);
  if (await ctx.redis.exists(badKey(driverId))) {
    const was = await ctx.redis.hget(badKey(driverId), 'told');
    await ctx.redis.del(badKey(driverId));
    if (was) {
      const t = await one(ctx.db, `SELECT id, rider_id FROM trips WHERE driver_id = $1 AND status IN ('accepted','arrived','in_progress')`, [driverId]);
      if (t) await ctx.publish(ch.user(t.rider_id), { type: 'gps_ok', tripId: t.id });
    }
  }
  let online = await ctx.redis.exists(stateKey(driverId));
  // Redis lost its data (restart, failover) while the driver stayed online: Postgres still knows, so put them back.
  if (!online) online = (await one(ctx.db, `SELECT 1 FROM driver_presence p JOIN driver_profiles d ON d.user_id = p.driver_id
    WHERE p.driver_id = $1 AND p.online AND d.approval_status = 'approved'`, [driverId])) ? 1 : 0;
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

async function badFix(ctx: Ctx, driverId: string, why: 'low_accuracy' | 'jump', f: Fix) {
  const k = badKey(driverId), now = ctx.now().getTime();
  await ctx.redis.hsetnx(k, 'since', now); await ctx.redis.hincrby(k, 'n', 1); await ctx.redis.expire(k, 3600);
  const st = await ctx.redis.hgetall(k);
  const trip = await one(ctx.db, `SELECT id, rider_id, status FROM trips WHERE driver_id = $1 AND status IN ('accepted','arrived','in_progress')`, [driverId]);
  // Not used as a position, but it shows the driver's phone is on: the route watch must not count it as silent.
  if (trip?.status === 'in_progress') await routeWatch(ctx, trip.id, f, 'driver', true).catch((e) => ctx.log.error(e, 'route watch failed'));
  const afterS = Number(await getSetting(ctx.db, 'gps_poor_after_s', 60));
  if (trip && !st.told && now - Number(st.since) >= afterS * 1000) {
    await ctx.redis.hset(k, 'told', 1);
    await ctx.db.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1, 'gps_poor', $2, $3)`, [trip.id, driverId, { why, fixes: Number(st.n) }]);
    await ctx.publish(ch.user(trip.rider_id), { type: 'gps_poor', tripId: trip.id });
  }
  return { trip: trip?.id ?? null, accepted: false, reason: why };
}

/**
 * The driver's app is still running: any request from it, or its WebSocket answering a ping. The app sends a fix only
 * after the car moved about 20 m, so a running app that sent no fix means the car is still where the last fix says.
 * Only for drivers who are online (the state hash exists); it never puts an offline driver back.
 */
export async function seen(ctx: Ctx, driverId: string) {
  await ctx.redis.eval(`if redis.call('exists', KEYS[1]) == 1 then redis.call('hset', KEYS[1], 'seen', ARGV[1]) end return 0`,
    1, stateKey(driverId), ctx.now().getTime());
}

/** Last sign of life in ms: the newer of the last GPS fix and the last time the app was seen (from hmget 'at', 'seen'). */
export const lastSign = (r: unknown) => { const [at, s] = (r as (string | null)[] | null) ?? []; return Math.max(Number(at ?? 0) || 0, Number(s ?? 0) || 0); };

export interface Nearby { driverId: string; distanceM: number; ageS: number }

export async function nearby(ctx: Ctx, p: LatLng, radiusM: number, count = 50): Promise<Nearby[]> {
  const res = (await ctx.redis.geosearch(GEO_KEY, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST')) as [string, string][];
  const now = ctx.now().getTime();
  if (!res.length) return [];
  // One round trip for every driver's last fix and last sign of life (not one per driver).
  const pipe = ctx.redis.pipeline();
  for (const [id] of res) pipe.hmget(stateKey(id), 'at', 'seen');
  const ats = (await pipe.exec()) ?? [];
  return res.map(([id, dist], i) => {
    const at = lastSign(ats[i]?.[1]);
    return { driverId: id, distanceM: Math.round(Number(dist)), ageS: at ? Math.round((now - at) / 1000) : 99999 };
  });
}

/** These drivers, if they are online (in the search set): distance to p and seconds since their last sign of life. */
export async function positionsOf(ctx: Ctx, ids: string[], p: LatLng): Promise<Nearby[]> {
  if (!ids.length) return [];
  const pos = (await ctx.redis.geopos(GEO_KEY, ...ids)) as ([string, string] | null)[];
  const pipe = ctx.redis.pipeline();
  for (const id of ids) pipe.hmget(stateKey(id), 'at', 'seen');
  const ats = (await pipe.exec()) ?? [];
  const now = ctx.now().getTime();
  const out: Nearby[] = [];
  ids.forEach((id, i) => {
    const xy = pos[i];
    if (!xy) return;
    const at = lastSign(ats[i]?.[1]);
    out.push({ driverId: id, distanceM: Math.round(haversine(p, { lat: Number(xy[1]), lng: Number(xy[0]) })), ageS: at ? Math.round((now - at) / 1000) : 99999 });
  });
  return out;
}

/**
 * Stale-driver cleanup (background job): drivers with no fix and no sign of life for silentS (app closed, battery,
 * no signal) leave the search set, so they cannot crowd out live drivers. Their state stays, so the next fix
 * from the phone puts them straight back.
 */
export async function dropSilent(ctx: Ctx, silentS: number) {
  const ids = await ctx.redis.zrange(GEO_KEY, 0, -1);
  if (!ids.length) return 0;
  const pipe = ctx.redis.pipeline();
  for (const id of ids) pipe.hmget(stateKey(id), 'at', 'seen');
  const st = (await pipe.exec()) ?? [];
  const now = ctx.now().getTime();
  const gone = ids.filter((_, i) => now - lastSign(st[i]?.[1]) > silentS * 1000);
  if (gone.length) await ctx.redis.zrem(GEO_KEY, ...gone);
  return gone.length;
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
