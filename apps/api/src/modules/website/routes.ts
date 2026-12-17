import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as s from './service.js';

const Phone = z.string().transform((v) => v.replace(/[\s().-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use the international format, e.g. +27 82 123 4567'));
const Contact = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(200).nullish(),
  phone: Phone.nullish(),
  topic: z.enum(['rider', 'driver', 'partner', 'media', 'careers', 'other']),
  message: z.string().trim().min(5).max(2000),
  locale: z.string().trim().max(10).optional(),
  website: z.string().max(200).optional(),   // honeypot
}).refine((b) => b.email || b.phone, { message: 'Add an email address or a phone number so we can reply', path: ['email'] });
const Chat = z.object({
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().trim().min(1).max(800) })).min(1).max(20),
});

export function websiteRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Public website'];
  route(app, ctx, { method: 'POST', url: '/v1/website/contact', auth: 'public', tags, rateLimit: { max: 10, timeWindow: '10 minutes' },
    summary: 'Website "Contact us": send FUO a message (email or phone needed for the reply)', body: Contact },
  ({ body }) => s.contact(ctx, body));
  route(app, ctx, { method: 'POST', url: '/v1/website/assistant', auth: 'public', tags, rateLimit: { max: 20, timeWindow: '1 minute' },
    summary: 'FUO Assistant: answers questions about FUO from published facts (Claude when AI is switched on, built-in answers otherwise). Not stored.', body: Chat },
  ({ body }) => s.assistant(ctx, body.messages));

  route(app, ctx, { method: 'GET', url: '/v1/admin/website/messages', tags, roles: ['admin', 'support'], summary: 'Website contact messages (audited)',
    query: z.object({ status: z.enum(['new', 'answered', 'closed']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }) },
  ({ user, query }) => s.list(ctx, user, query));
  route(app, ctx, { method: 'POST', url: '/v1/admin/website/messages/:id/status', tags, roles: ['admin', 'support'], summary: 'Mark a website message answered or closed', params: IdParam,
    body: z.object({ status: z.enum(['new', 'answered', 'closed']) }) },
  ({ user, params, body }) => s.setStatus(ctx, user, params.id, body.status));
}
