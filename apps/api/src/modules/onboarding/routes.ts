import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route } from '../../http/route.js';
import * as o from './service.js';

export function onboardingRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Onboarding'], roles = ['driver' as const];
  route(app, ctx, { method: 'POST', url: '/v1/me/drive', tags, summary: 'Apply to drive with this account (adds the driver role; refresh tokens after)' },
    ({ user }) => o.becomeDriver(ctx, user));
  route(app, ctx, { method: 'GET', url: '/v1/driver/application', tags, roles, summary: 'Driver application: the 5 stages and what is still missing' },
    ({ user }) => o.application(ctx, user));
  route(app, ctx, { method: 'PATCH', url: '/v1/driver/application', tags, roles, summary: 'Save application details (progress is kept)',
    body: z.object({
      dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), country: z.string().regex(/^[A-Z]{2}$/).optional(),
      city: z.string().trim().min(2).max(60).optional(),
      vehicleOwnership: z.enum(['own', 'financed', 'family', 'fleet_owner', 'rental']).optional(),
      payoutMethod: z.enum(['bank_weekly', 'bank_instant']).optional(),
    }) },
  ({ user, body }) => o.saveApplication(ctx, user, body));
  route(app, ctx, { method: 'POST', url: '/v1/driver/application/submit', tags, roles, summary: 'Submit for FUO review (does not approve)' },
    ({ user }) => o.submitApplication(ctx, user));
}
