import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as s from './service.js';

export function identityRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Verification & privacy'];
  route(app, ctx, { method: 'POST', url: '/v1/me/verification', tags,
    summary: 'Verify my identity (SA ID or passport + selfie). Needed for women-only rides and for drivers.',
    body: z.object({ idType: z.enum(['sa_id', 'passport']), idNumber: z.string().trim().min(6).max(20), documentKey: z.string().max(300), selfieKey: z.string().max(300), gender: z.enum(['female', 'male']).optional() }),
    rateLimit: { max: 5, timeWindow: '1 hour' } },
  ({ user, body }) => s.submitVerification(ctx, user, body));
  route(app, ctx, { method: 'GET', url: '/v1/me/verification', tags, summary: 'My verification status' }, ({ user }) => s.myVerification(ctx, user));

  route(app, ctx, { method: 'POST', url: '/v1/me/devices', tags: ['Me'], summary: 'Register this phone for push notifications',
    body: z.object({ platform: z.enum(['android', 'ios', 'web']), pushToken: z.string().max(300).nullish(), label: z.string().max(80).optional() }) },
  ({ user, body }) => s.registerDevice(ctx, user, body));

  route(app, ctx, { method: 'GET', url: '/v1/me/consents', tags, summary: 'What I have agreed to (terms, privacy, location, marketing, recording)' }, ({ user }) => s.myConsents(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/me/consents', tags, summary: 'Give or withdraw a consent',
    body: z.object({ kind: z.enum(['terms', 'privacy', 'location', 'marketing', 'recording']), version: z.string().min(1).max(20), granted: z.boolean() }) },
  ({ user, body }) => s.setConsent(ctx, user, body));
  route(app, ctx, { method: 'GET', url: '/v1/me/export', tags, summary: 'POPIA: download a copy of my personal information', rateLimit: { max: 3, timeWindow: '1 hour' } },
    ({ user }) => s.exportMyData(ctx, user));
  route(app, ctx, { method: 'DELETE', url: '/v1/me', tags, summary: 'POPIA: delete my account (personal details are removed; trip and payment records kept as the law requires)' },
    ({ user }) => s.deleteMyAccount(ctx, user));

  const staff = ['admin' as const, 'support' as const];
  route(app, ctx, { method: 'GET', url: '/v1/admin/verifications', tags, roles: staff, summary: 'Identity checks waiting for a person to review' }, () => s.reviewQueue(ctx));
  route(app, ctx, { method: 'POST', url: '/v1/admin/verifications/:id/decide', tags, roles: staff, summary: 'Approve or reject an identity check (not your own)', params: IdParam,
    body: z.object({ approve: z.boolean(), note: z.string().max(500).optional() }) },
  ({ user, params, body }) => s.decide(ctx, user, params.id, body.approve, body.note));
}
