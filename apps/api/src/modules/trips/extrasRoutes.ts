import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam, LatLng } from '../../http/route.js';
import * as x from './extras.js';

export function tripExtraRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Trips'];
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/call', tags, summary: 'Call the other person through a FUO number (numbers stay hidden)', params: IdParam,
    rateLimit: { max: 10, timeWindow: '10 minutes' } },
  ({ user, params }) => x.maskedCall(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/photos', tags, roles: ['driver'], summary: 'Drive My Car: photo of the car before pickup or after drop-off', params: IdParam,
    body: z.object({ stage: z.enum(['before', 'after']), uploadKey: z.string().max(300) }) },
  ({ user, params, body }) => x.addPhoto(ctx, user, params.id, body.stage, body.uploadKey));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/recordings', tags: ['Safety'], summary: 'Attach an audio/video recording to the trip (kept 30 days, longer if there is an incident)', params: IdParam,
    body: z.object({ uploadKey: z.string().max(300), kind: z.enum(['audio', 'video']), sha256: z.string().regex(/^[a-f0-9]{64}$/) }) },
  ({ user, params, body }) => x.addRecording(ctx, user, params.id, body));
  route(app, ctx, { method: 'GET', url: '/v1/trips/:id/recordings', tags: ['Safety'], summary: 'Recordings for a trip (my own; staff see all)', params: IdParam },
    ({ user, params }) => x.listRecordings(ctx, user, params.id));

  route(app, ctx, { method: 'GET', url: '/v1/flights/:number', tags: ['Airport'], summary: 'Flight status and suggested pickup time',
    params: z.object({ number: z.string().trim().regex(/^[A-Za-z0-9]{2}\s?\d{1,4}$/) }), query: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }) },
  ({ params, query }) => x.flightStatus(ctx, params.number.replace(/\s/g, '').toUpperCase(), query.date));
  route(app, ctx, { method: 'POST', url: '/v1/flights/departure-pickup', tags: ['Airport'], summary: 'Catching a flight? When the driver should collect me',
    body: z.object({ departAt: z.string().datetime({ offset: true }), international: z.boolean().default(false), from: LatLng }) },
  ({ body }) => x.departurePickup(ctx, body));

  route(app, ctx, { method: 'GET', url: '/v1/places/search', tags: ['Places'], summary: 'Search places by name (typo-tolerant)',
    query: z.object({ q: z.string().trim().min(2).max(80), lat: z.coerce.number().optional(), lng: z.coerce.number().optional() }) },
  ({ user, query }) => x.searchPlaces(ctx, user, query.q, query.lat != null && query.lng != null ? { lat: query.lat, lng: query.lng } : null, 5));
  route(app, ctx, { method: 'POST', url: '/v1/places/match', tags: ['Places'], summary: 'Voice booking: turn what the rider said into places and a ride class',
    body: z.object({ text: z.string().trim().min(2).max(500), near: LatLng.nullish() }) },
  ({ user, body }) => x.matchSpoken(ctx, user, body.text, body.near));
}
