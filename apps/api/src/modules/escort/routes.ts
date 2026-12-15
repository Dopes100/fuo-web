import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as e from './service.js';

const Day = z.string().date();
const Plate = z.string().trim().min(4).max(15);

export function escortRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Security companies (VIP Escort)'];
  route(app, ctx, { method: 'POST', url: '/v1/security-companies', tags, summary: 'Register a security company for FUO VIP Escort (PSIRA licence needed; FUO checks it)',
    body: z.object({ name: z.string().trim().min(2).max(100), regNo: z.string().trim().min(4).max(30), psiraNo: z.string().trim().min(4).max(30), psiraExpiresOn: Day,
      licenceKey: z.string().min(3).max(300), phone: z.string().max(20).optional(), email: z.string().email().max(120).optional() }) },
  ({ user, body }) => e.register(ctx, user!, body));
  route(app, ctx, { method: 'GET', url: '/v1/security-companies', tags, summary: 'Approved security companies a driver can join' }, () => e.approvedCompanies(ctx));
  route(app, ctx, { method: 'GET', url: '/v1/security-companies/mine', tags, summary: 'My security company: status, fleet and drivers' }, ({ user }) => e.mine(ctx, user!));
  route(app, ctx, { method: 'PUT', url: '/v1/security-companies/:id/licence', tags, summary: 'Renew the PSIRA licence (new expiry and certificate)', params: IdParam,
    body: z.object({ psiraExpiresOn: Day, licenceKey: z.string().min(3).max(300) }) },
  ({ user, params, body }) => e.renewLicence(ctx, user!, params.id, body));
  route(app, ctx, { method: 'POST', url: '/v1/security-companies/:id/vehicles', tags, summary: 'Load an escort vehicle into the company fleet', params: IdParam,
    body: z.object({ plate: Plate, makeModel: z.string().trim().min(2).max(60), colour: z.string().trim().min(2).max(30), seats: z.number().int().min(1).max(16) }) },
  ({ user, params, body }) => e.addVehicle(ctx, user!, params.id, body));
  route(app, ctx, { method: 'DELETE', url: '/v1/security-companies/:id/vehicles/:vehicleId', tags, summary: 'Take a vehicle out of the fleet (its driver stops getting escort trips)',
    params: z.object({ id: z.string().uuid(), vehicleId: z.string().uuid() }) },
  ({ user, params }) => e.removeVehicle(ctx, user!, params.id, params.vehicleId));
  route(app, ctx, { method: 'POST', url: '/v1/security-companies/:id/drivers/:driverId', tags, summary: 'Confirm, refuse or remove an escort driver',
    params: z.object({ id: z.string().uuid(), driverId: z.string().uuid() }), body: z.object({ decision: z.enum(['approved', 'rejected', 'removed']) }) },
  ({ user, params, body }) => e.decideDriver(ctx, user!, params.id, params.driverId, body.decision));

  route(app, ctx, { method: 'GET', url: '/v1/security-companies/:id/vip-requests', tags, summary: 'VIP bookings waiting for a provider (armed, convoy, armoured, custom quotation)', params: IdParam },
    ({ user, params }) => e.vipRequests(ctx, user!, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/security-companies/:id/vip-requests/:tripId', tags, summary: 'Approve, decline or quote a waiting VIP booking',
    params: z.object({ id: z.string().uuid(), tripId: z.string().uuid() }),
    body: z.object({ decision: z.enum(['approve', 'decline']), quotedCents: z.number().int().min(100).max(100_000_000).optional(), note: z.string().max(300).optional() }) },
  ({ user, params, body }) => e.decideVip(ctx, user!, params.id, params.tripId, body));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/vip/accept-quote', tags, summary: 'Accept the security provider\'s quotation', params: IdParam },
    ({ user, params }) => e.acceptVipQuote(ctx, user!, params.id));

  const roles = ['driver' as const];
  route(app, ctx, { method: 'GET', url: '/v1/driver/escort', tags, roles, summary: 'My VIP Escort status and what is still missing' }, ({ user }) => e.myEscort(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/driver/escort', tags, roles, summary: 'Ask to escort for a security company (the company must confirm you)',
    body: z.object({ companyId: z.string().uuid(), psiraOfficerNo: z.string().trim().min(4).max(30) }) },
  ({ user, body }) => e.requestToJoin(ctx, user, body));

  const admin = ['admin' as const];
  route(app, ctx, { method: 'GET', url: '/v1/admin/security-companies', tags, roles: admin, summary: 'Security companies to check (PSIRA licence)',
    query: z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional() }) },
  ({ query }) => e.listForAdmin(ctx, query.status));
  route(app, ctx, { method: 'POST', url: '/v1/admin/security-companies/:id/review', tags, roles: admin, summary: 'Approve, reject or suspend a security company',
    params: IdParam, body: z.object({ decision: z.enum(['approved', 'rejected', 'suspended']), note: z.string().max(300).optional() }) },
  ({ user, params, body }) => e.review(ctx, user, params.id, body.decision, body.note));
}
