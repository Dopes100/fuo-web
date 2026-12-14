import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, Phone } from '../../http/route.js';
import * as auth from './service.js';

export function authRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Auth'];
  route(app, ctx, { method: 'POST', url: '/v1/auth/otp/request', auth: 'public', tags, summary: 'Send a 6-digit sign-in code by SMS',
    body: z.object({ phone: Phone }) },
  ({ body, req }) => auth.requestOtp(ctx, body.phone, req.ip));

  route(app, ctx, { method: 'POST', url: '/v1/auth/otp/verify', auth: 'public', tags, summary: 'Check the code; creates the account on first sign-in',
    body: z.object({
      challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/),
      fullName: z.string().trim().min(2).max(80).optional(),
      signUpAs: z.enum(['rider', 'driver']).optional(),
      device: z.object({ platform: z.enum(['android', 'ios', 'web']), label: z.string().max(80).optional(), pushToken: z.string().max(400).optional() }).optional(),
    }) },
  ({ body, req }) => auth.verifyOtp(ctx, body, req.ip, req.headers['user-agent']));

  route(app, ctx, { method: 'POST', url: '/v1/auth/password/login', auth: 'public', tags, summary: 'Staff sign-in (admin, security, corporate)',
    body: z.object({ email: z.string().email(), password: z.string().min(1).max(200) }), rateLimit: { max: 10, timeWindow: '1 minute' } },
  ({ body, req }) => auth.passwordLogin(ctx, body.email.toLowerCase(), body.password, req.ip, req.headers['user-agent']));

  route(app, ctx, { method: 'POST', url: '/v1/auth/refresh', auth: 'public', tags, summary: 'Swap a refresh token for new tokens (rotation)',
    body: z.object({ refreshToken: z.string().min(20) }) },
  ({ body, req }) => auth.refresh(ctx, body.refreshToken, req.ip, req.headers['user-agent']));

  route(app, ctx, { method: 'POST', url: '/v1/auth/logout', tags, summary: 'Sign out this device' },
  async ({ user }) => { await auth.logout(ctx, user.sid); });
}
