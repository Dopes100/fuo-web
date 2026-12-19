import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam, LatLng } from '../../http/route.js';
import * as s from './service.js';
import * as hz from '../hotspots/service.js';
import { one, many } from '../../db/pool.js';
import { notFound } from '../../lib/errors.js';

export function safetyRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Safety'];
  route(app, ctx, { method: 'POST', url: '/v1/safety/sos', tags, summary: 'EMERGENCY. Saved before it returns. Retry with the same clientRef is safe.',
    body: z.object({ kind: z.enum(['sos', 'unsafe', 'crash', 'harassment']).default('sos'), tripId: z.string().uuid().nullish(), location: LatLng.nullish(),
      accuracyM: z.number().min(0).optional(), clientRef: z.string().min(6).max(64), description: z.string().max(500).optional() }) },
  ({ user, body }) => s.raiseIncident(ctx, user, { ...body, silent: false, fromApp: true }));
  route(app, ctx, { method: 'GET', url: '/v1/safety/safe-places', tags, summary: 'Nearest police stations and 24h fuel stations', query: z.object({ lat: z.coerce.number(), lng: z.coerce.number() }) },
    ({ query }) => s.nearestSafePlaces(ctx, query));
  route(app, ctx, { method: 'GET', url: '/v1/safety/zone', tags, summary: 'Is this point in a red, amber or green zone?', query: z.object({ lat: z.coerce.number(), lng: z.coerce.number() }) },
    ({ query }) => hz.zoneAt(ctx.db, query));
  route(app, ctx, { method: 'GET', url: '/v1/safety/zones', tags, summary: 'Published hotspot polygons (GeoJSON) for the map' }, () => hz.publishedZones(ctx.db));
  route(app, ctx, { method: 'POST', url: '/v1/safety/reports', tags, summary: 'Report a danger (smash-and-grab, hijacking, ...) for analyst review',
    body: z.object({ category: z.enum(['smash_and_grab', 'hijacking', 'robbery', 'roadblock', 'unsafe_area', 'other']), note: z.string().max(500).optional(), location: LatLng }) },
  ({ user, body }) => hz.report(ctx, user, body));

  const cr = ['Control room'], roles = ['security' as const, 'admin' as const];
  route(app, ctx, { method: 'GET', url: '/v1/control/incidents', tags: cr, roles, summary: 'Open incidents, most severe first' }, () => s.openIncidents(ctx));
  route(app, ctx, { method: 'GET', url: '/v1/control/incidents/:id', tags: cr, roles, summary: 'Incident with timeline and trip GPS trail', params: IdParam },
  async ({ params }) => {
    const i = await one(ctx.db, `SELECT i.*, ST_Y(i.location::geometry) AS lat, ST_X(i.location::geometry) AS lng FROM incidents i WHERE id = $1`, [params.id]);
    if (!i) throw notFound('Incident');
    const events = await many(ctx.db, 'SELECT type, actor_id, data, at FROM incident_events WHERE incident_id = $1 ORDER BY id', [params.id]);
    const trail = i.trip_id ? await many(ctx.db, `SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, speed_kmh, recorded_at FROM trip_routes WHERE trip_id = $1 ORDER BY recorded_at DESC LIMIT 200`, [i.trip_id]) : [];
    return { ...i, location: undefined, events, trail };
  });
  route(app, ctx, { method: 'POST', url: '/v1/control/incidents/:id/:action', tags: cr, roles, summary: 'acknowledge | resolve | false_alarm',
    params: z.object({ id: z.string().uuid(), action: z.enum(['acknowledge', 'resolve', 'false_alarm']) }), body: z.object({ note: z.string().max(1000).optional() }) },
  ({ user, params, body }) => s.updateIncident(ctx, user, params.id, params.action, body.note));
  route(app, ctx, { method: 'POST', url: '/v1/control/incidents/:id/dispatch', tags: cr, roles, summary: 'Send the nearest (or a chosen) response unit',
    params: IdParam, body: z.object({ unitId: z.string().uuid().optional() }) },
  async ({ user, params, body }) => {
    const i = await one(ctx.db, 'SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM incidents WHERE id = $1', [params.id]);
    if (!i?.lat) throw notFound('Incident location');
    return (await s.dispatchNearestUnit(ctx, params.id, i, user, body.unitId)) ?? { dispatched: false, reason: 'No available unit' };
  });
  route(app, ctx, { method: 'GET', url: '/v1/control/units', tags: cr, roles, summary: 'Response units and status' },
    () => many(ctx.db, 'SELECT id, callsign, kind, provider, status, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, updated_at FROM response_units ORDER BY callsign'));
  route(app, ctx, { method: 'POST', url: '/v1/control/units/:callsign', tags: cr, roles, summary: 'Update a unit position or status',
    params: z.object({ callsign: z.string() }), body: z.object({ location: LatLng.optional(), status: z.enum(['available', 'offline']).optional() }) },
  ({ params, body }) => s.updateUnit(ctx, params.callsign, body));
  route(app, ctx, { method: 'GET', url: '/v1/control/live-trips', tags: cr, roles, summary: 'Trips on the road now with last position' },
    () => many(ctx.db, `SELECT t.id, t.ref, t.status, t.ride_class, ST_Y(p.location::geometry) AS lat, ST_X(p.location::geometry) AS lng, p.updated_at
      FROM trips t LEFT JOIN driver_presence p ON p.driver_id = t.driver_id WHERE t.status IN ('accepted','arrived','in_progress') ORDER BY t.requested_at`));
}
