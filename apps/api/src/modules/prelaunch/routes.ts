import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as s from './service.js';
import { signupVerified } from './signup-email.js';

/** International phone number in E.164 (+ country code), spaces and dashes allowed. The website's country picker adds the code. */
const IntlPhone = z.string().transform((v) => v.replace(/[\s().-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use the international format, e.g. +27 82 123 4567'));
const Name = z.string().trim().min(1).max(60);
const Short = z.string().trim().max(80);
const Services = z.array(z.enum(['rides', 'parcels', 'shuttle', 'executive', 'women', 'assist', 'pets', 'escort', 'holiday', 'drive_my_car'])).max(10).default([]);
const Driver = z.object({
  vehicle: z.enum(['own', 'fleet', 'none']),
  make: Short.optional(), model: Short.optional(), year: z.number().int().min(1990).max(2100).optional(),
  prdp: z.enum(['yes', 'applying', 'no']),     // professional driving permit (South Africa); other countries: the local equivalent
  services: Services, experience: z.enum(['new', 'under_1', '1_3', 'over_3']).optional(),
});
const Rider = z.object({ services: Services, business: z.boolean().default(false) });
const Partner = z.object({ type: z.enum(['fleet', 'security', 'corporate', 'other']), company: Short.min(1), size: Short.optional() });

const Signup = z.object({
  role: z.enum(['driver', 'rider', 'partner']),
  firstName: Name, lastName: Name, phone: IntlPhone, email: z.string().trim().email().max(200),
  country: z.string().trim().length(2), city: z.string().trim().min(1).max(80),
  locale: z.string().trim().max(10).optional(),
  consent: z.literal(true, { message: 'Please agree to the privacy notice' }),
  marketing: z.boolean().optional(),
  referralCode: z.string().trim().max(12).nullish(),
  website: z.string().max(200).optional(),     // honeypot: hidden on the form, must stay empty
  driver: Driver.optional(), rider: Rider.optional(), partner: Partner.optional(),
  utm: z.record(z.string().max(40), z.string().max(120)).optional(),
}).superRefine((b, c) => { if (!b.website && !b[b.role]) c.addIssue({ code: 'custom', path: [b.role], message: `Answer the ${b.role} questions` }); });

const Filter = z.object({ role: z.enum(['driver', 'rider', 'partner']).optional(), country: z.string().length(2).optional(), city: z.string().max(80).optional(), q: z.string().max(80).optional(),
  verified: z.enum(['true', 'false']).optional().transform((v) => (v ? v === 'true' : undefined)) });

export function prelaunchRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Pre-launch website'];
  route(app, ctx, { method: 'POST', url: '/v1/prelaunch/signups', auth: 'public', tags, rateLimit: { max: 10, timeWindow: '1 minute' },
    summary: 'Website: pre-register as a driver, rider or partner. Sends the "Verify your email" email; the button in it (24 hours) puts them on the list as verified. Send the same form again to send the email again', body: Signup },
  ({ body }) => { const { driver, rider, partner, ...b } = body; return s.signup(ctx, { ...b, details: (driver ?? rider ?? partner ?? {}) as Record<string, unknown> } as s.SignupIn); });
  // Asked every few seconds by each open "Check your email" page. Many phones share one address at a mobile network, so the limit is high.
  route(app, ctx, { method: 'GET', url: '/v1/prelaunch/verification', auth: 'public', tags, rateLimit: { max: 600, timeWindow: '1 minute' },
    summary: 'Website: has the link in the email been used? refs: the verification.ref of each email this page asked for, separated by commas',
    query: z.object({ refs: z.string().transform((v) => v.split(',')).pipe(z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(10)) }) },
  ({ query }) => signupVerified(ctx, query.refs));
  route(app, ctx, { method: 'POST', url: '/v1/prelaunch/withdraw', auth: 'public', tags, rateLimit: { max: 5, timeWindow: '1 minute' },
    summary: 'Website: remove my pre-registration (phone + the referral code shown after signing up)',
    body: z.object({ phone: IntlPhone, referralCode: z.string().trim().min(4).max(12) }) },
  ({ body }) => s.withdraw(ctx, body.phone, body.referralCode));

  route(app, ctx, { method: 'GET', url: '/v1/admin/prelaunch/summary', tags, roles: ['admin', 'analyst'], summary: 'Sign-up counts by role, country and city (no personal data)' },
    () => s.summary(ctx));
  route(app, ctx, { method: 'GET', url: '/v1/admin/prelaunch/signups', tags, roles: ['admin'], summary: 'List sign-ups (personal data; every view is audited)',
    query: Filter.extend({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }) },
  ({ user, query }) => s.list(ctx, user, query));
  route(app, ctx, { method: 'GET', url: '/v1/admin/prelaunch/export.csv', tags, roles: ['admin'], summary: 'Download sign-ups as CSV for launch invitations (audited)',
    query: Filter.extend({ marketingOnly: z.enum(['true', 'false']).optional().transform((v) => v === 'true') }) },
  async ({ user, query, reply }) => reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="fuo-prelaunch-signups.csv"')
    .header('cache-control', 'no-store').send(await s.exportCsv(ctx, user, query)));
  route(app, ctx, { method: 'POST', url: '/v1/admin/prelaunch/signups/:id/status', tags, roles: ['admin'], summary: 'Mark contacted / invited / joined', params: IdParam,
    body: z.object({ status: z.enum(['new', 'contacted', 'invited', 'joined']) }) },
  ({ user, params, body }) => s.setStatus(ctx, user, params.id, body.status));
  route(app, ctx, { method: 'DELETE', url: '/v1/admin/prelaunch/signups/:id', tags, roles: ['admin'], summary: 'Delete a sign-up (privacy request)', params: IdParam },
    ({ user, params }) => s.remove(ctx, user, params.id));
}
