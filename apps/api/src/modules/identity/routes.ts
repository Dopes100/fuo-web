import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as s from './service.js';
import * as pf from './profile.js';
import { Phone } from '../../http/route.js';
import { STEP_UP_HEADER } from '../../lib/stepup.js';

export function identityRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Verification & privacy'];
  route(app, ctx, { method: 'POST', url: '/v1/me/verification', tags,
    summary: 'Verify my identity (SA ID or passport + selfie). Needed for women-only rides and for drivers.',
    body: z.object({ idType: z.enum(['sa_id', 'passport']), idNumber: z.string().trim().min(6).max(20), documentKey: z.string().max(300), selfieKey: z.string().max(300), gender: z.enum(['female', 'male']).optional(), sessionId: z.string().uuid().optional() }),
    rateLimit: { max: 5, timeWindow: '1 hour' } },
  ({ user, body }) => s.submitVerification(ctx, user, body));
  route(app, ctx, { method: 'GET', url: '/v1/me/verification', tags, summary: 'My verification status' }, ({ user }) => s.myVerification(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/me/verification/session', tags, summary: 'Start identity verification (live selfie, liveness, ID). Test mode: liveness is simulated',
    rateLimit: { max: 10, timeWindow: '1 hour' } }, ({ user }) => s.startSession(ctx, user));
  route(app, ctx, { method: 'DELETE', url: '/v1/me/verification/session', tags, summary: '"Do this later": close an open verification session' }, ({ user }) => s.cancelSession(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/me/verification/assisted', tags, summary: 'Ask a FUO agent to help me verify (no camera, document problem, accessibility)',
    body: z.object({ reason: z.enum(['no_camera', 'document_problem', 'accessibility', 'scan_failed', 'other']), message: z.string().trim().max(500).optional() }),
    rateLimit: { max: 5, timeWindow: '1 day' } },
  ({ user, body }) => s.requestAssisted(ctx, user, body));

  const Gender = z.enum(['female', 'male', 'non_binary', 'self_describe', 'undisclosed']);
  route(app, ctx, { method: 'PUT', url: '/v1/me/profile', tags: ['Me'], summary: '"Tell us about yourself": required before using the app',
    body: z.object({
      firstName: z.string().trim().min(1).max(40), middleName: z.string().trim().max(40).nullish(), lastName: z.string().trim().min(1).max(40),
      dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), gender: Gender, genderDescription: z.string().trim().max(40).nullish(),
      country: z.string().regex(/^[A-Za-z]{2}$/), email: z.string().trim().email().max(200),
      acceptTerms: z.literal(true), acknowledgePrivacy: z.literal(true), termsVersion: z.string().min(1).max(20),
    }), rateLimit: { max: 20, timeWindow: '1 hour' } },
  ({ user, body }) => pf.saveProfile(ctx, user, body as pf.ProfileInput));
  route(app, ctx, { method: 'GET', url: '/v1/me/account', tags: ['Me'], summary: 'My account state (profile, identity, FUO Women), as the server enforces it' },
    ({ user }) => pf.accountView(ctx, ctx.db, user.id));

  route(app, ctx, { method: 'POST', url: '/v1/me/women-review', tags, summary: 'FUO Women: ask for a confidential review or a gender correction',
    body: z.object({ kind: z.enum(['appeal', 'gender_correction']), requestedGender: Gender.optional(), note: z.string().trim().max(500).optional() }),
    rateLimit: { max: 5, timeWindow: '1 day' } },
  ({ user, body }) => pf.requestWomenReview(ctx, user, body));
  route(app, ctx, { method: 'GET', url: '/v1/me/women-review', tags, summary: 'My FUO Women reviews' }, ({ user }) => pf.myWomenReviews(ctx, user));

  route(app, ctx, { method: 'POST', url: '/v1/me/phone', tags: ['Me'], summary: 'Change my phone number: sends a code to the new number (admins: step-up code "phone" first)',
    body: z.object({ phone: Phone }), rateLimit: { max: 5, timeWindow: '1 hour' } },
  ({ user, body, req }) => pf.requestPhoneChange(ctx, user, body.phone, req.ip, req.headers[STEP_UP_HEADER]));
  route(app, ctx, { method: 'POST', url: '/v1/me/phone/verify', tags: ['Me'], summary: 'Confirm the new number with the code (verified riders verify their identity again)',
    body: z.object({ challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/) }) },
  ({ user, body }) => pf.confirmPhoneChange(ctx, user, body.challengeId, body.code));

  route(app, ctx, { method: 'POST', url: '/v1/me/email/code', tags: ['Me'], summary: 'Send a code to confirm my email (also sent when the email changes). Only a confirmed email can sign in',
    rateLimit: { max: 5, timeWindow: '1 hour' } },
  ({ user }) => pf.requestEmailCode(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/me/email/verify', tags: ['Me'], summary: 'Confirm my email with the code sent to it',
    body: z.object({ code: z.string().regex(/^\d{6}$/) }), rateLimit: { max: 10, timeWindow: '15 minutes' } },
  ({ user, body }) => pf.confirmEmail(ctx, user, body.code));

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
  route(app, ctx, { method: 'GET', url: '/v1/admin/women-reviews', tags, roles: staff, summary: 'FUO Women reviews and gender corrections (confidential)' }, () => pf.womenReviewQueue(ctx));
  route(app, ctx, { method: 'POST', url: '/v1/admin/women-reviews/:id/decide', tags, roles: staff, summary: 'Approve or decline a FUO Women review (not your own)', params: IdParam,
    body: z.object({ approve: z.boolean(), note: z.string().max(500).optional() }) },
  ({ user, params, body }) => pf.decideWomenReview(ctx, user, params.id, body.approve, body.note));
  route(app, ctx, { method: 'POST', url: '/v1/admin/users/:id/reverify', tags, roles: staff, summary: 'Ask a rider to verify their identity again (risk signal)', params: IdParam,
    body: z.object({ reason: z.string().trim().min(3).max(300) }) },
  ({ user, params, body }) => pf.flagReverify(ctx, user, params.id, body.reason));
}
