import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam, Phone } from '../../http/route.js';
import { many } from '../../db/pool.js';
import * as g from './service.js';
import { CATEGORIES, ARRANGEMENT_INFO } from './pricing.js';

const Place = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), address: z.string().min(2).max(200) });
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Plan = z.object({
  pickup: Place, destination: Place, stops: z.array(Place).max(4).default([]),
  departAt: z.string().datetime({ offset: true }), returnAt: z.string().datetime({ offset: true }).nullish(),
  adults: z.number().int().min(1).max(30), children: z.number().int().min(0).max(30).default(0),
  bags: z.number().int().min(0).max(40).default(0), childSeats: z.number().int().min(0).max(10).default(0),
  specialLuggage: z.string().max(300).optional(), instructions: z.string().max(1000).optional(),
});
const Arr = z.enum(['dedicated', 'stay_park', 'drop_collect', 'one_way']);
const Extras = { accommodation: z.enum(['included', 'customer']).default('included'), localKm: z.number().min(0).max(20000).optional(),
  extraServiceDays: z.number().int().min(0).max(60).optional(), extraKm: z.number().min(0).max(20000).optional() };
const Person = z.object({ name: z.string().min(1).max(80), phone: Phone.optional(), email: z.string().email().optional(), passengers: z.number().int().min(0).max(30).optional(),
  amountCents: z.number().int().min(0).optional(), percentBps: z.number().int().min(0).max(10000).optional() });
const Cid = z.object({ id: z.string().uuid(), cid: z.string().uuid() });
const Tok = z.object({ token: z.string().min(16).max(64) });

export function getawayRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['FUO Getaway'];
  route(app, ctx, { method: 'GET', url: '/v1/getaway/catalogue', tags, auth: 'public', summary: 'Getaway vehicle categories and driver arrangements (shuttle vehicles only)' },
    async () => ({ vehicles: CATEGORIES, arrangements: Object.entries(ARRANGEMENT_INFO).map(([key, v]) => ({ key, ...v })), rules: await g.rules(ctx.db) }));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/quote', tags, summary: 'Plan a holiday: distances, nights, vehicles that fit, and all four arrangements priced',
    body: Plan.extend({ category: z.string().optional(), arrangement: Arr.optional(), ...Extras }) },
  ({ body }) => g.getQuote(ctx, body as any));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings', tags, summary: 'Book a holiday package (at least 5 days ahead). Offers it to eligible shuttle drivers.',
    body: Plan.extend({ category: z.string(), arrangement: Arr, serviceHours: z.object({ start: Time, end: Time }).nullish(), ...Extras }) },
  ({ user, body }) => g.createBooking(ctx, user, body as any));
  route(app, ctx, { method: 'GET', url: '/v1/getaway/bookings', tags, summary: 'My holidays' }, ({ user }) => g.myBookings(ctx, user));
  route(app, ctx, { method: 'GET', url: '/v1/getaway/bookings/:id', tags, summary: 'My Getaway dashboard', params: IdParam }, ({ user, params }) => g.dashboard(ctx, user, params.id));

  route(app, ctx, { method: 'PUT', url: '/v1/getaway/bookings/:id/split', tags, summary: 'Pay in full or split the fare (equal, custom amounts or percentages, or by passengers)', params: IdParam,
    body: z.object({ mode: z.enum(['full', 'equal', 'custom', 'group']), organiser: Person.partial().optional(), others: z.array(Person).max(19).default([]) }) },
  ({ user, params, body }) => g.setSplit(ctx, user, params.id, body as any));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/split/adjust', tags, summary: 'Move amounts between unpaid shares (total unchanged)', params: IdParam,
    body: z.object({ shares: z.array(z.object({ contributorId: z.string().uuid(), amountCents: z.number().int().min(0) })).min(2) }) },
  ({ user, params, body }) => g.adjustShares(ctx, user, params.id, body.shares));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/contributors/:cid/replace', tags, summary: 'Replace an unpaid contributor', params: Cid,
    body: Person.pick({ name: true, phone: true, email: true, passengers: true }) },
  ({ user, params, body }) => g.replaceContributor(ctx, user, params.id, params.cid, body));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/contributors/:cid/invite', tags, summary: 'Send a payment link by WhatsApp, SMS, email, FUO app, link or QR code', params: Cid,
    body: z.object({ channels: z.array(z.enum(['whatsapp', 'sms', 'email', 'app', 'link', 'qr'])).min(1) }) },
  ({ user, params, body }) => g.invite(ctx, user, params.id, params.cid, body.channels));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/pay', tags, summary: 'Pay my own share with my saved card or wallet', params: IdParam },
    ({ user, params }) => g.payMine(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/cover', tags, summary: 'Organiser pays every unpaid share', params: IdParam },
    ({ user, params }) => g.coverBalance(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/cancel', tags, summary: 'Cancel. Refund follows the published cancellation scale.', params: IdParam,
    body: z.object({ reason: z.string().max(300).optional() }) },
  ({ user, params, body }) => g.cancelBooking(ctx, user, params.id, body.reason));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/changes', tags, summary: 'Ask for an extra stop, a longer holiday, a new collection time or extra chauffeur service (priced first)', params: IdParam,
    body: z.object({ kind: z.enum(['add_stop', 'extend', 'collection_time', 'extra_service']), stop: Place.optional(), newReturnAt: z.string().datetime({ offset: true }).optional(), date: z.string().optional(), km: z.number().min(0).max(2000).optional() }) },
  ({ user, params, body }) => g.requestChange(ctx, user, params.id, body));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/changes/:cid/approve', tags, summary: 'Approve the price of a change and send it to the driver', params: Cid },
    ({ user, params }) => g.approveChange(ctx, user, params.id, params.cid));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/expenses', tags, summary: 'Add an extra holiday expense: pay it myself or ask the group', params: IdParam,
    body: z.object({ description: z.string().min(2).max(120), amountCents: z.number().int().min(100).max(10_000_000), mode: z.enum(['self', 'group']) }) },
  ({ user, params, body }) => g.addExpense(ctx, user, params.id, body));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/bookings/:id/rate', tags, summary: 'Rate the driver (or the driver rates the customer) after the holiday', params: IdParam,
    body: z.object({ stars: z.number().int().min(1).max(5), comment: z.string().max(500).optional() }) },
  ({ user, params, body }) => g.rate(ctx, user, params.id, body.stars, body.comment));

  // Contributors pay from a link, without the app or an account. The token is the secret.
  route(app, ctx, { method: 'GET', url: '/v1/getaway/pay/:token', tags, auth: 'public', summary: 'A contributor\'s share, trip summary and deadline', params: Tok, rateLimit: { max: 30, timeWindow: '1 minute' } },
    ({ params }) => g.publicShare(ctx, params.token));
  route(app, ctx, { method: 'POST', url: '/v1/getaway/pay/:token', tags, auth: 'public', summary: 'Pay a share with a card token from the gateway\'s hosted form', params: Tok,
    body: z.object({ cardToken: z.string().min(3).max(200) }), rateLimit: { max: 10, timeWindow: '1 minute' } },
  ({ params, body }) => g.payByLink(ctx, params.token, body.cardToken));

  const dtags = ['FUO Getaway · drivers'], droles = ['driver' as const];
  route(app, ctx, { method: 'GET', url: '/v1/driver/getaway/offers', tags: dtags, roles: droles, summary: 'Holiday requests for my vehicle, with full itinerary and payout' },
    ({ user }) => g.driverOffers(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/driver/getaway/offers/:id/accept', tags: dtags, roles: droles, summary: 'Accept the whole holiday. Reserves my dates.', params: IdParam },
    ({ user, params }) => g.acceptOffer(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/driver/getaway/offers/:id/decline', tags: dtags, roles: droles, summary: 'Decline the holiday', params: IdParam,
    body: z.object({ reason: z.string().max(300).optional() }) },
  ({ user, params, body }) => g.declineOffer(ctx, user, params.id, body.reason));
  route(app, ctx, { method: 'POST', url: '/v1/driver/getaway/bookings/:id/withdraw', tags: dtags, roles: droles, summary: 'Emergency, breakdown or illness: hand the holiday to a replacement driver', params: IdParam,
    body: z.object({ reason: z.string().min(3).max(300) }) },
  ({ user, params, body }) => g.replaceDriver(ctx, user, params.id, body.reason));
  route(app, ctx, { method: 'POST', url: '/v1/driver/getaway/bookings/:id/start', tags: dtags, roles: droles, summary: 'Start the holiday (departure day)', params: IdParam },
    ({ user, params }) => g.setTripStatus(ctx, user, params.id, 'in_progress'));
  route(app, ctx, { method: 'POST', url: '/v1/driver/getaway/bookings/:id/complete', tags: dtags, roles: droles, summary: 'Finish the holiday. Pays the driver.', params: IdParam },
    ({ user, params }) => g.setTripStatus(ctx, user, params.id, 'completed'));
  route(app, ctx, { method: 'POST', url: '/v1/driver/getaway/changes/:id/:decision', tags: dtags, roles: droles, summary: 'Accept or decline a change the customer approved',
    params: z.object({ id: z.string().uuid(), decision: z.enum(['accept', 'decline']) }) },
  ({ user, params }) => g.decideChange(ctx, user, params.id, params.decision === 'accept'));

  const atags = ['FUO Getaway · staff'], aroles = ['admin' as const, 'support' as const];
  route(app, ctx, { method: 'GET', url: '/v1/admin/getaway/bookings', tags: atags, roles: aroles, summary: 'All holiday bookings',
    query: z.object({ status: z.string().optional() }) },
  ({ query }) => many(ctx.db, `SELECT b.id, b.ref, b.status, b.category, b.arrangement, b.destination_address, b.depart_at, b.return_at, b.total_cents, b.driver_id,
      (SELECT coalesce(sum(paid_cents),0) FROM getaway_contributors c WHERE c.booking_id = b.id AND c.expense_id IS NULL) AS paid_cents
    FROM getaway_bookings b WHERE ($1::text IS NULL OR b.status = $1) ORDER BY b.depart_at LIMIT 200`, [query.status ?? null]));
  route(app, ctx, { method: 'POST', url: '/v1/admin/getaway/bookings/:id/replace-driver', tags: atags, roles: aroles, summary: 'Replace the driver and vehicle (emergency, breakdown, cancellation)', params: IdParam,
    body: z.object({ reason: z.string().min(3).max(300) }) },
  ({ user, params, body }) => g.replaceDriver(ctx, user, params.id, body.reason));
  route(app, ctx, { method: 'PUT', url: '/v1/admin/vehicles/:id/getaway', tags: atags, roles: ['admin'], summary: 'Approve a vehicle for a Getaway category after inspection', params: IdParam,
    body: z.object({ category: z.enum(['bakkie_4x4', 'suv_4x4', 'exec_shuttle', 'vip_vclass']).nullable(), hasCanopy: z.boolean().default(false), aircon: z.boolean().default(true) }) },
  async ({ params, body }) => (await ctx.db.query('UPDATE vehicles SET getaway_category = $2, has_canopy = $3, aircon = $4 WHERE id = $1 RETURNING id, make_model, plate, getaway_category, has_canopy, aircon',
    [params.id, body.category, body.hasCanopy, body.aircon])).rows[0] ?? null);
}
