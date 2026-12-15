import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam, LatLng } from '../../http/route.js';
import * as d from './service.js';
import { respond } from '../dispatch/service.js';
import { ingest } from '../location/service.js';

export function driverRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Driver'], roles = ['driver' as const];
  route(app, ctx, { method: 'GET', url: '/v1/driver/me', tags, roles, summary: 'Driver profile and go-online checklist' }, ({ user }) => d.profile(ctx, user));
  route(app, ctx, { method: 'PUT', url: '/v1/driver/vehicle', tags, roles, summary: 'Register or change my vehicle',
    body: z.object({ rideClass: z.string(), makeModel: z.string().min(2).max(60), colour: z.string().min(2).max(30), plate: z.string().min(4).max(15), year: z.number().int().min(1995).max(2100).optional(), seats: z.number().int().min(1).max(16) }) },
  ({ user, body }) => d.setVehicle(ctx, user, body));
  route(app, ctx, { method: 'POST', url: '/v1/driver/documents', tags, roles, summary: 'Submit a document (upload the file to storage first, then send its key)',
    body: z.object({ kind: z.enum(['licence', 'pdp', 'vehicle_registration', 'roadworthy', 'insurance', 'bank_confirmation', 'id_document', 'police_clearance', 'psira_officer']), storageKey: z.string().min(3).max(300), expiresOn: z.string().date().optional() }) },
  ({ user, body }) => d.addDocument(ctx, user, body));
  route(app, ctx, { method: 'PATCH', url: '/v1/driver/preferences', tags, roles, summary: 'Women riders only, avoid red zones at night, child seat, pets, wheelchair',
    body: z.object({ womenRidersOnly: z.boolean().optional(), avoidRedZonesAtNight: z.boolean().optional(), offersChildSeat: z.boolean().optional(), acceptsPets: z.boolean().optional(), wheelchairAccessible: z.boolean().optional(), drivesManual: z.boolean().optional() }) },
  ({ user, body }) => d.setPreferences(ctx, user, body));
  route(app, ctx, { method: 'PUT', url: '/v1/driver/heading-home', tags, roles, summary: 'Heading home: only get trips that end closer to this place (twice a day)',
    body: LatLng.extend({ address: z.string().trim().min(1).max(200) }) }, ({ user, body }) => d.setHeadingHome(ctx, user, body));
  route(app, ctx, { method: 'DELETE', url: '/v1/driver/heading-home', tags, roles, summary: 'Stop heading home: get every trip again' }, ({ user }) => d.setHeadingHome(ctx, user, null));
  route(app, ctx, { method: 'POST', url: '/v1/driver/online', tags, roles, summary: 'Go online (only if every check passes)', body: LatLng },
    ({ user, body }) => d.goOnline(ctx, user, body));
  route(app, ctx, { method: 'POST', url: '/v1/driver/offline', tags, roles, summary: 'Go offline' }, ({ user }) => d.goOffline(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/driver/location', tags, roles, summary: 'GPS fix (also accepted over the WebSocket)',
    body: LatLng.extend({ heading: z.number().min(0).max(360).optional(), speedKmh: z.number().min(0).max(300).optional(), accuracyM: z.number().min(0).optional() }) },
  ({ user, body }) => ingest(ctx, user.id, body));
  route(app, ctx, { method: 'GET', url: '/v1/driver/offer', tags, roles, summary: 'The trip currently offered to me, if any' }, ({ user }) => d.currentOffer(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/offers/:id/accept', tags, roles, summary: 'Accept an offer', params: IdParam }, ({ user, params }) => respond(ctx, user.id, params.id, true));
  route(app, ctx, { method: 'POST', url: '/v1/offers/:id/decline', tags, roles, summary: 'Decline an offer', params: IdParam }, ({ user, params }) => respond(ctx, user.id, params.id, false));
  route(app, ctx, { method: 'GET', url: '/v1/driver/earnings', tags, roles, summary: 'Today, balance owed and payouts' }, ({ user }) => d.earnings(ctx, user));
}
