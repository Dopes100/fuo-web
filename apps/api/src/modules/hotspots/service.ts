/**
 * Crime and demand hotspots (prototype: HOTS, zoneOf, avoidZone, AMB).
 * Zones are PostGIS polygons in published versions. Analysts draft; a DIFFERENT person publishes.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { pointWkt, circleWkt, LatLng, geohash } from '../../lib/geo.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';

export type ZoneColour = 'red' | 'amber' | 'green';
export interface ZoneCheck { zone: ZoneColour; zoneId?: string; label?: string; distanceM?: number }

const PUBLISHED = `(SELECT id FROM zone_versions WHERE status = 'published' ORDER BY published_at DESC LIMIT 1)`;

/** red = inside a crime zone, amber = within its buffer (default 1.5 km), green = clear. */
export async function zoneAt(q: Q, p: LatLng): Promise<ZoneCheck> {
  const r = await one(q, `
    SELECT id, label, ST_Distance(area, $1::geography) AS d, amber_buffer_m
    FROM risk_zones WHERE kind = 'crime' AND version_id = ${PUBLISHED}
      AND ST_DWithin(area, $1::geography, amber_buffer_m)
    ORDER BY d LIMIT 1`, [pointWkt(p)]);
  if (!r) return { zone: 'green' };
  return { zone: r.d <= 0 ? 'red' : 'amber', zoneId: r.id, label: r.label, distanceM: Math.round(r.d) };
}

/** Crime zones a route passes through (for "avoid zone" rerouting and rider warnings). */
export async function routeRisk(q: Q, points: LatLng[]) {
  if (points.length < 2) return [];
  const line = `SRID=4326;LINESTRING(${points.map((p) => `${p.lng} ${p.lat}`).join(',')})`;
  return many(q, `SELECT id, key, label, severity FROM risk_zones
    WHERE kind = 'crime' AND version_id = ${PUBLISHED} AND ST_Intersects(area, $1::geography)`, [line]);
}

export async function publishedZones(q: Q) {
  return many(q, `SELECT id, key, label, kind, severity, amber_buffer_m, report_count, night_only,
      ST_AsGeoJSON(area)::json AS geometry FROM risk_zones WHERE version_id = ${PUBLISHED}`);
}

export async function createDraft(ctx: Ctx, user: AuthUser, notes?: string) {
  // A draft starts as a copy of the published zones so analysts edit, not retype.
  return tx(ctx.db, async (c) => {
    const v = await one(c, `INSERT INTO zone_versions (status, notes, created_by) VALUES ('draft',$1,$2) RETURNING *`, [notes ?? null, user.id]);
    await c.query(`INSERT INTO risk_zones (version_id, key, label, kind, severity, area, amber_buffer_m, report_count, night_only)
      SELECT $1, key, label, kind, severity, area, amber_buffer_m, report_count, night_only FROM risk_zones WHERE version_id = ${PUBLISHED}`, [v.id]);
    await audit(c, user, 'zones.draft_created', 'zone_version', String(v.id));
    return v;
  });
}

export interface ZoneInput { key: string; label: string; kind: 'crime' | 'demand'; severity: number; amberBufferM: number; nightOnly: boolean;
  circle?: { center: LatLng; radiusM: number }; polygon?: [number, number][] }

export async function upsertZone(ctx: Ctx, user: AuthUser, versionId: number, z: ZoneInput) {
  const v = await one(ctx.db, 'SELECT status FROM zone_versions WHERE id = $1', [versionId]);
  if (!v) throw notFound('Zone version');
  if (v.status !== 'draft') throw badRequest('not_draft', 'Only draft versions can be edited');
  let wkt: string;
  if (z.circle) wkt = circleWkt(z.circle.center, z.circle.radiusM);
  else if (z.polygon && z.polygon.length >= 3) {
    const ring = [...z.polygon, z.polygon[0]].map(([lng, lat]) => `${lng} ${lat}`).join(',');
    wkt = `SRID=4326;POLYGON((${ring}))`;
  } else throw badRequest('zone_shape', 'Give a circle or a polygon of at least 3 [lng,lat] points');
  const r = await one(ctx.db, `INSERT INTO risk_zones (version_id, key, label, kind, severity, area, amber_buffer_m, night_only)
    VALUES ($1,$2,$3,$4,$5,$6::geography,$7,$8)
    ON CONFLICT (version_id, key) DO UPDATE SET label = EXCLUDED.label, kind = EXCLUDED.kind, severity = EXCLUDED.severity,
      area = EXCLUDED.area, amber_buffer_m = EXCLUDED.amber_buffer_m, night_only = EXCLUDED.night_only RETURNING id`,
    [versionId, z.key, z.label, z.kind, z.severity, wkt, z.amberBufferM, z.nightOnly]);
  await audit(ctx.db, user, 'zones.zone_saved', 'risk_zone', r.id, { versionId, key: z.key });
  return r;
}

export async function publish(ctx: Ctx, user: AuthUser, versionId: number) {
  return tx(ctx.db, async (c) => {
    const v = await one(c, 'SELECT * FROM zone_versions WHERE id = $1 FOR UPDATE', [versionId]);
    if (!v) throw notFound('Zone version');
    if (v.status !== 'draft') throw badRequest('not_draft', 'Only a draft can be published');
    if (v.created_by === user.id) throw forbidden('A different person must publish (four-eyes rule)');
    await c.query(`UPDATE zone_versions SET status = 'retired' WHERE status = 'published'`);
    await c.query(`UPDATE zone_versions SET status = 'published', published_by = $2, published_at = now() WHERE id = $1`, [versionId, user.id]);
    await audit(c, user, 'zones.published', 'zone_version', String(versionId));
    return { published: versionId };
  });
}

export async function report(ctx: Ctx, user: AuthUser, r: { category: string; note?: string; location: LatLng }) {
  return one(ctx.db, `INSERT INTO risk_reports (reporter_id, category, note, location) VALUES ($1,$2,$3,$4::geography) RETURNING id, status, created_at`,
    [user.id, r.category, r.note ?? null, pointWkt(r.location)]);
}

/** Count a ride request in its ~600 m cell and 15-min window (demand heat map). */
export async function recordDemand(q: Q, p: LatLng, at: Date, unfulfilled = false) {
  const w = new Date(Math.floor(at.getTime() / 900000) * 900000);
  await q.query(`INSERT INTO demand_cells (cell, window_start, requests, unfulfilled) VALUES ($1,$2,$3,$4)
    ON CONFLICT (cell, window_start) DO UPDATE SET requests = demand_cells.requests + EXCLUDED.requests,
      unfulfilled = demand_cells.unfulfilled + EXCLUDED.unfulfilled`, [geohash(p, 6), w, unfulfilled ? 0 : 1, unfulfilled ? 1 : 0]);
}
