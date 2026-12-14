import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as s from './service.js';

const Body = z.string().trim().min(1).max(4000);

export function supportRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Help desk'], staff = ['support' as const, 'admin' as const];
  route(app, ctx, { method: 'POST', url: '/v1/support/tickets', tags, summary: 'Ask for help (lost item, fare, safety, account ...). A person replies in the app.',
    body: z.object({
      asRole: z.enum(['rider', 'driver']).default('rider'),
      category: z.enum([...new Set([...s.RIDER_CATEGORIES, ...s.DRIVER_CATEGORIES])] as [string, ...string[]]),
      tripId: z.string().uuid().nullish(), message: Body, item: z.string().trim().max(120).optional(), attachmentKey: z.string().max(300).optional(),
    }) },
  ({ user, body }) => s.createTicket(ctx, user, body));
  route(app, ctx, { method: 'GET', url: '/v1/support/tickets', tags, summary: 'My help conversations' }, ({ user }) => s.myTickets(ctx, user));
  route(app, ctx, { method: 'GET', url: '/v1/support/tickets/:id', tags, summary: 'A help conversation with its messages', params: IdParam },
    ({ user, params }) => s.getTicket(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/support/tickets/:id/messages', tags, summary: 'Reply (rider, driver or FUO staff)', params: IdParam,
    body: z.object({ body: Body, attachmentKey: z.string().max(300).optional() }) },
  ({ user, params, body }) => s.reply(ctx, user, params.id, body.body, body.attachmentKey));

  route(app, ctx, { method: 'GET', url: '/v1/support/queue', tags, roles: staff, summary: 'Staff inbox: open conversations, most urgent first',
    query: z.object({ status: z.string().default('open,waiting_on_user') }) },
  ({ query }) => s.queue(ctx, query.status.split(',')));
  route(app, ctx, { method: 'POST', url: '/v1/support/tickets/:id/status', tags, roles: staff, summary: 'Reopen, resolve or close; optionally assign', params: IdParam,
    body: z.object({ status: z.enum(['open', 'resolved', 'closed']), assignTo: z.string().uuid().nullish() }) },
  ({ user, params, body }) => s.setStatus(ctx, user, params.id, body.status, body.assignTo));

  route(app, ctx, { method: 'GET', url: '/v1/lost-items/:id', tags, summary: 'Lost item case', params: IdParam }, ({ user, params }) => s.lostItem(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/lost-items/:id/answer', tags, roles: ['driver'], summary: 'Driver: I have it / I could not find it', params: IdParam,
    body: z.object({ found: z.boolean() }) },
  ({ user, params, body }) => s.driverAnswer(ctx, user, params.id, body.found));
  route(app, ctx, { method: 'POST', url: '/v1/lost-items/:id/return', tags, summary: 'Rider: collect at a FUO Help Point (free) or delivery (R40, all to the driver)', params: IdParam,
    body: z.object({ method: z.enum(['help_point', 'delivery']) }) },
  ({ user, params, body }) => s.arrangeReturn(ctx, user, params.id, body.method));
  route(app, ctx, { method: 'POST', url: '/v1/lost-items/:id/returned', tags, summary: 'Driver or staff: the item is back with the rider', params: IdParam },
    ({ user, params }) => s.markReturned(ctx, user, params.id));
}
