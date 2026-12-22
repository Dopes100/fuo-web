/**
 * FUO dynamic pricing: the server side. City and rule version for a pickup, the demand level of its H3 zone
 * (with overrides and emergency suspension), demand signals from riders, the 60-second demand job, and the
 * quote signature. The calculation itself is in dynamic.ts (pure, unit tested).
 *
 * Protections against manipulation:
 *  - prices are worked out here only; the app sends places, never amounts
 *  - each rider counts once per zone (asking for prices again, or for every class, is one request), and in one zone at a time
 *  - a driver who is online is never counted as a rider (drivers cannot create demand around themselves)
 *  - a rider whose phone position jumps faster than a car can travel, or is far from the pickup, is not counted as local demand
 *  - drivers with a bad GPS fix or a stale position are not counted as available
 *  - a sudden drop in drivers (for example drivers going offline together) is smoothed by the rolling average,
 *    and a zone moves one level at a time, at most every few minutes
 *  - fewer than demand.minRequests different riders can never raise a zone above normal
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { latLngToCell, gridDisk, cellToLatLng, cellToBoundary } from 'h3-js';
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, type Q } from '../../db/pool.js';
import { pointWkt, haversine, type LatLng } from '../../lib/geo.js';
import { getSetting } from '../../lib/settings.js';
import { GEO_KEY, lastSign } from '../location/service.js';
import { resolveRules, stepZone, isPeak, TIERS, tierIndex, type CityRules, type Tier } from './dynamic.js';

export interface City { key: string; name: string; country: string; currency: string; timezone: string }
export interface Pricing { city: City; versionId: number; version: number; rules: CityRules }

/** The city whose area contains the point (nearest centre first), else 'default'. */
export async function cityAt(q: Q, p: LatLng): Promise<City> {
  const r = await one(q, `SELECT key, name, country, currency, timezone FROM pricing_cities
    WHERE active AND center IS NOT NULL AND ST_DWithin(center, $1::geography, radius_m) ORDER BY ST_Distance(center, $1::geography) LIMIT 1`, [pointWkt(p)]);
  return r ?? (await one(q, `SELECT key, name, country, currency, timezone FROM pricing_cities WHERE key = 'default'`));
}

/** The published rules of a city, or of 'default' when the city has none of its own. */
export async function liveRules(q: Q, city: City): Promise<Pricing> {
  const v = await one(q, `SELECT id, version, rules FROM pricing_rule_versions WHERE status = 'published' AND city_key = ANY($1::text[])
    ORDER BY (city_key = $2) DESC LIMIT 1`, [[city.key, 'default'], city.key]);
  if (!v) throw new Error('No published pricing rules (migration 032 publishes the default version)');
  return { city, versionId: v.id, version: v.version, rules: resolveRules(v.rules) };
}

export async function rulesById(q: Q, id: number): Promise<CityRules> {
  const v = await one(q, 'SELECT rules FROM pricing_rule_versions WHERE id = $1', [id]);
  return resolveRules(v?.rules ?? {});
}

/** Standard commission for a city: its own rule, else the platform setting (20%). */
export async function cityCommissionBps(q: Q, rules: CityRules): Promise<number> {
  if (rules.commissionBps != null) return rules.commissionBps;
  const { platformFeeBps } = await import('../../lib/settings.js');
  return platformFeeBps(q);
}

export const cellOf = (p: LatLng, res: number) => latLngToCell(p.lat, p.lng, res);

export interface ZoneLevel { cell: string; tier: Tier; multiplier: number; source: 'live' | 'no_data' | 'stale' | 'override' | 'suspended' | 'disabled'; overrideId?: string }

/** Active overrides for a city and zone, newest first. */
async function overridesFor(q: Q, cityKey: string, cell: string, now: Date) {
  return many(q, `SELECT id, scope, action, tier FROM pricing_overrides WHERE cancelled_at IS NULL AND starts_at <= $3 AND ends_at > $3
    AND (scope = 'all' OR (scope = 'city' AND city_key = $1) OR (scope = 'zone' AND cell = $2)) ORDER BY created_at DESC`, [cityKey, cell, now]);
}

/**
 * Demand level for a pickup. Emergency suspension wins over everything (no price above normal; "low" stays allowed,
 * it only ever lowers a fare). Then a manual level set by an admin; then the live zone state, if fresh.
 */
export async function zoneLevel(q: Q, pr: Pricing, p: LatLng, now: Date): Promise<ZoneLevel> {
  const d = pr.rules.demand, m = d.multipliers;
  const cell = cellOf(p, d.h3Res);
  const ov = await overridesFor(q, pr.city.key, cell, now);
  const suspend = ov.find((o) => o.action === 'suspend_surge');
  const set = ov.find((o) => o.action === 'set_tier');
  let lvl: ZoneLevel;
  if (set) lvl = { cell, tier: set.tier, multiplier: m[set.tier as Tier], source: 'override', overrideId: set.id };
  else if (!d.enabled) lvl = { cell, tier: 'normal', multiplier: 1, source: 'disabled' };
  else {
    const z = await one(q, 'SELECT tier, updated_at FROM demand_zones WHERE cell = $1', [cell]);
    if (!z) lvl = { cell, tier: 'normal', multiplier: 1, source: 'no_data' };
    else if (now.getTime() - new Date(z.updated_at).getTime() > d.staleAfterS * 1000) lvl = { cell, tier: 'normal', multiplier: 1, source: 'stale' };
    else lvl = { cell, tier: z.tier, multiplier: m[z.tier as Tier], source: 'live' };
  }
  if (suspend && lvl.multiplier > 1) return { cell, tier: 'normal', multiplier: 1, source: 'suspended', overrideId: suspend.id };
  return lvl;
}

// ---- Demand signals --------------------------------------------------------------------------------------------

const reqKey = (cell: string) => `dz:req:${cell}`;
const nfKey = (cell: string) => `dz:nf:${cell}`;
const CELLS = 'dz:cells';
const riderKey = (id: string) => `dz:rider:${id}`;
const riderLoc = (id: string) => `dz:loc:${id}`;

export interface DeviceFix extends LatLng { accuracyM?: number }

/**
 * Count a rider asking for a price at a pickup. Returns whether it was counted and, if not, why (kept in the
 * quote's pricing audit trail). Never throws: demand signals must not stop a rider from getting a price.
 */
export async function recordRiderDemand(ctx: Ctx, user: AuthUser, pr: Pricing, pickup: LatLng, device?: DeviceFix | null): Promise<{ counted: boolean; reason?: string }> {
  try {
    const d = pr.rules.demand;
    if (!d.enabled) return { counted: false, reason: 'demand_off' };
    if (user.roles.includes('driver') && (await ctx.redis.exists(`driver:${user.id}:state`))) return { counted: false, reason: 'driver_online' };
    const now = ctx.now().getTime();
    if (device) {
      const prev = await ctx.redis.hgetall(riderLoc(user.id));
      await ctx.redis.multi().hset(riderLoc(user.id), { lat: device.lat, lng: device.lng, at: now }).expire(riderLoc(user.id), 3600).exec();
      if (prev?.at) {
        const dist = haversine({ lat: Number(prev.lat), lng: Number(prev.lng) }, device);
        const dt = Math.max(1, (now - Number(prev.at)) / 1000);
        const maxKmh = Number(await getSetting(ctx.db, 'gps_max_kmh', 220));
        if (dist > 2000 && (dist / dt) * 3.6 > maxKmh) {
          await ctx.redis.hincrby('dz:stats', 'gps_suspect', 1);
          return { counted: false, reason: 'gps_implausible' };
        }
      }
      // Booking for somewhere else (a pickup far from the phone) is fine, but it is not demand at that place now.
      if (haversine(device, pickup) > 3000) return { counted: false, reason: 'not_at_pickup' };
    }
    const cell = cellOf(pickup, d.h3Res);
    const old = await ctx.redis.get(riderKey(user.id));
    const m = ctx.redis.multi();
    if (old && old !== cell) m.zrem(reqKey(old), user.id);   // one zone per rider
    m.zadd(reqKey(cell), now, user.id).expire(reqKey(cell), d.windowS * 2)
      .set(riderKey(user.id), cell, 'EX', d.windowS).sadd(CELLS, cell);
    await m.exec();
    return { counted: true };
  } catch (e) {
    ctx.log.warn({ err: e }, 'demand signal not recorded');
    return { counted: false, reason: 'error' };
  }
}

/** A request that found no driver. */
export async function recordUnfulfilled(ctx: Ctx, pickup: LatLng, tripId: string) {
  try {
    const pr = await liveRules(ctx.db, await cityAt(ctx.db, pickup));
    const cell = cellOf(pickup, pr.rules.demand.h3Res);
    await ctx.redis.multi().zadd(nfKey(cell), ctx.now().getTime(), tripId).expire(nfKey(cell), pr.rules.demand.windowS * 2).sadd(CELLS, cell).exec();
  } catch (e) { ctx.log.warn({ err: e }, 'unfulfilled signal not recorded'); }
}

// ---- The demand job (every 60 s) ---------------------------------------------------------------------------------

/** Free drivers per H3 cell: online, fresh position, good GPS, not on a trip and not holding an offer. */
async function freeDriversByCell(ctx: Ctx, res: number, maxAgeS: number) {
  const ids = await ctx.redis.zrange(GEO_KEY, 0, -1);
  const out = new Map<string, number>();
  if (!ids.length) return out;
  const pos = await ctx.redis.geopos(GEO_KEY, ...ids);
  const pipe = ctx.redis.pipeline();
  // A parked driver whose app is running sends no fix but is free: count them as dispatch does (newer of fix and sign of life).
  for (const id of ids) { pipe.hmget(`driver:${id}:state`, 'at', 'seen'); pipe.exists(`driver:${id}:gpsbad`); }
  const st = (await pipe.exec()) ?? [];
  const busy = new Set((await many(ctx.db, `SELECT driver_id FROM trips WHERE driver_id = ANY($1::uuid[]) AND status IN ('accepted','arrived','in_progress')
    UNION SELECT driver_id FROM trip_offers WHERE driver_id = ANY($1::uuid[]) AND status = 'pending'`, [ids])).map((r) => r.driver_id));
  const now = ctx.now().getTime();
  ids.forEach((id, i) => {
    const p = pos[i];
    const at = lastSign(st[i * 2]?.[1]), bad = Number(st[i * 2 + 1]?.[1] ?? 0);
    if (!p || busy.has(id) || bad || now - at > maxAgeS * 1000) return;
    const c = latLngToCell(Number(p[1]), Number(p[0]), res);
    out.set(c, (out.get(c) ?? 0) + 1);
  });
  return out;
}

/** Average offered pickup time (s) per pickup cell over the window. */
async function etaByCell(ctx: Ctx, res: number, windowS: number) {
  const rows = await many(ctx.db, `SELECT ST_Y(t.pickup::geometry) AS lat, ST_X(t.pickup::geometry) AS lng, o.eta_s FROM trip_offers o JOIN trips t ON t.id = o.trip_id
    WHERE o.offered_at > $1::timestamptz - $2 * interval '1 second' AND o.eta_s IS NOT NULL`, [ctx.now(), windowS]);
  const out = new Map<string, { sum: number; n: number }>();
  for (const r of rows) {
    const c = latLngToCell(r.lat, r.lng, res);
    const v = out.get(c) ?? { sum: 0, n: 0 }; v.sum += Number(r.eta_s); v.n++; out.set(c, v);
  }
  return out;
}

export async function demandTick(ctx: Ctx) {
  const now = ctx.now();
  const def = await liveRules(ctx.db, (await one(ctx.db, `SELECT key, name, country, currency, timezone FROM pricing_cities WHERE key = 'default'`))!);
  const d0 = def.rules.demand;
  const res = d0.h3Res;   // one resolution for the whole network keeps zones comparable
  const windowMs = d0.windowS * 1000;
  const freeByCell = await freeDriversByCell(ctx, res, ctx.cfg.LOCATION_STALE_S);
  const etas = await etaByCell(ctx, res, d0.windowS);

  // Zones to look at: where riders asked or requests failed recently, where free drivers are, and zones that are
  // not at normal yet (so they come back down when it is quiet).
  const cells = new Set<string>(await ctx.redis.smembers(CELLS));
  for (const c of freeByCell.keys()) cells.add(c);
  for (const r of await many(ctx.db, `SELECT cell FROM demand_zones WHERE tier <> 'normal' OR updated_at > $1::timestamptz - interval '15 minutes'`, [now])) cells.add(r.cell);

  // Unique riders and failed requests per cell, in the window.
  const ridersIn = new Map<string, string[]>(), nfIn = new Map<string, number>();
  const pipe = ctx.redis.pipeline();
  const list = [...cells];
  for (const c of list) {
    pipe.zremrangebyscore(reqKey(c), 0, now.getTime() - windowMs); pipe.zrange(reqKey(c), 0, -1);
    pipe.zremrangebyscore(nfKey(c), 0, now.getTime() - windowMs); pipe.zcard(nfKey(c));
  }
  const out = (await pipe.exec()) ?? [];
  list.forEach((c, i) => { ridersIn.set(c, (out[i * 4 + 1]?.[1] as string[]) ?? []); nfIn.set(c, Number(out[i * 4 + 3]?.[1] ?? 0)); });

  const prevRows = await many(ctx.db, 'SELECT * FROM demand_zones WHERE cell = ANY($1::text[])', [list]);
  const prev = new Map(prevRows.map((r) => [r.cell, r]));
  const cityCache = new Map<string, Pricing>();
  let changed = 0, written = 0;
  for (const c of list) {
    const [lat, lng] = cellToLatLng(c);
    const city = await cityAt(ctx.db, { lat, lng });
    const pr = cityCache.get(city.key) ?? (await liveRules(ctx.db, city));
    cityCache.set(city.key, pr);
    const d = pr.rules.demand;
    // The zone and its neighbours: a rider at the edge of a zone is served by drivers next door.
    const disk = gridDisk(c, d.ringK);
    const riders = new Set<string>(); let drivers = 0, unfulfilled = 0, etaSum = 0, etaN = 0;
    for (const n of disk) {
      for (const r of ridersIn.get(n) ?? []) riders.add(r);
      drivers += freeByCell.get(n) ?? 0; unfulfilled += nfIn.get(n) ?? 0;
      const e = etas.get(n); if (e) { etaSum += e.sum; etaN += e.n; }
    }
    const reading = { requests: riders.size, drivers, unfulfilled, pickupEtaS: etaN ? Math.round(etaSum / etaN) : null };
    const p = prev.get(c);
    if (!p && !reading.requests && !reading.unfulfilled && reading.drivers < d.lowMinDrivers) continue;   // nothing to say
    const s = stepZone(p ? { tier: p.tier, pressureAvg: Number(p.pressure_avg), tierChangedAt: new Date(p.tier_changed_at), updatedAt: new Date(p.updated_at) } : null, reading, d, now);
    const forecast = { peakNow: isPeak(pr.rules, now, city.timezone), ...(await forecastFor(ctx, c, now)) };
    const reach = (ridersIn.get(c)?.length ?? 0) + (nfIn.get(c) ?? 0);
    await ctx.db.query(`INSERT INTO demand_zones (cell, city_key, requests, drivers, unfulfilled, pickup_eta_s, pressure, pressure_avg, tier, multiplier, tier_changed_at, guards, forecast, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (cell) DO UPDATE SET city_key = EXCLUDED.city_key, requests = EXCLUDED.requests, drivers = EXCLUDED.drivers, unfulfilled = EXCLUDED.unfulfilled,
        pickup_eta_s = EXCLUDED.pickup_eta_s, pressure = EXCLUDED.pressure, pressure_avg = EXCLUDED.pressure_avg, tier = EXCLUDED.tier, multiplier = EXCLUDED.multiplier,
        tier_changed_at = EXCLUDED.tier_changed_at, guards = EXCLUDED.guards, forecast = EXCLUDED.forecast, updated_at = EXCLUDED.updated_at`,
      [c, city.key, reading.requests, reading.drivers, reading.unfulfilled, reading.pickupEtaS, Math.min(99999, s.pressureAvg === 0 && !reading.requests ? 0 : (reading.requests + d.unfulfilledWeight * reading.unfulfilled) / Math.max(1, reading.drivers)),
       Math.min(99999, s.pressureAvg), s.tier, d.multipliers[s.tier], s.changed ? now : (p?.tier_changed_at ?? new Date(0)), s.guards, forecast, now]);
    await ctx.db.query(`INSERT INTO demand_zone_history (cell, at, requests, drivers, unfulfilled, pickup_eta_s, pressure, tier, multiplier) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT DO NOTHING`, [c, now, reading.requests, reading.drivers, reading.unfulfilled, reading.pickupEtaS, Math.min(99999, s.pressureAvg), s.tier, d.multipliers[s.tier]]);
    written++; if (s.changed) changed++;
    if (!reach && s.tier === 'normal') await ctx.redis.srem(CELLS, c);
  }
  // Zones not seen for a while go back to normal; history older than 35 days is removed.
  await ctx.db.query(`UPDATE demand_zones SET tier = 'normal', multiplier = 1, requests = 0, unfulfilled = 0, tier_changed_at = $1 WHERE updated_at < $1::timestamptz - interval '15 minutes' AND tier <> 'normal'`, [now]);
  await ctx.db.query(`DELETE FROM demand_zone_history WHERE at < $1::timestamptz - interval '35 days'`, [now]);
  return { zones: written, changed };
}

/** Expected requests in the next hour: the average of the same hour on the same weekday over the last 4 weeks. */
async function forecastFor(ctx: Ctx, cell: string, now: Date) {
  const r = await one(ctx.db, `SELECT avg(n)::float AS expected, count(*)::int AS weeks FROM (
      SELECT date_trunc('week', at) w, sum(requests) / 60.0 AS n FROM demand_zone_history
      WHERE cell = $1 AND at > $2::timestamptz - interval '28 days' AND at < $2::timestamptz - interval '6 days'
        AND extract(dow FROM at) = extract(dow FROM $2::timestamptz + interval '1 hour')
        AND extract(hour FROM at) = extract(hour FROM $2::timestamptz + interval '1 hour')
      GROUP BY 1) x`, [cell, now]);
  return { expectedRequestsNextHour: r?.weeks ? Math.round(r.expected * 10) / 10 : null, basedOnWeeks: r?.weeks ?? 0 };
}

// ---- Quote signature ----------------------------------------------------------------------------------------------

/** HMAC over everything that decides what the rider pays, checked again when the rider books. */
export function signQuote(secret: string, q: { id: string; totalCents: number; fareCents: number; waitingFeeCents: number; platformFeeBps: number; expiresAt: Date | string }) {
  const msg = [q.id, q.totalCents, q.fareCents, q.waitingFeeCents, q.platformFeeBps, new Date(q.expiresAt).toISOString()].join('|');
  return createHmac('sha256', `fuo-quote:${secret}`).update(msg).digest('base64url');
}
export function checkQuote(secret: string, row: any): boolean {
  if (!row.price_sig) return false;
  const want = signQuote(secret, { id: row.id, totalCents: Number(row.total_cents), fareCents: Number(row.breakdown?.fareCents), waitingFeeCents: Number(row.breakdown?.waitingFeeCents), platformFeeBps: Number(row.platform_fee_bps), expiresAt: row.expires_at });
  const a = Buffer.from(want), b = Buffer.from(String(row.price_sig));
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---- Heat map helper ---------------------------------------------------------------------------------------------
export function cellGeometry(cell: string) {
  const [lat, lng] = cellToLatLng(cell);
  return { center: { lat, lng }, boundary: cellToBoundary(cell).map(([la, ln]) => [ln, la]) };
}
export { TIERS, tierIndex };
