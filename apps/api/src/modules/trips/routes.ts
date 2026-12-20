import { CHOICES, lockAtBooking } from './routelock.js';
import * as rel from './reliability.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { changeDestination } from './destination.js';
import { classPhotos } from '../vehiclelib/service.js';
import type { Ctx } from '../../context.js';
import { route, IdParam, LatLng, Phone } from '../../http/route.js';
import * as trips from './service.js';
import { track, trackCall, trackPage } from './share.js';
import { confirmHandover, stillOk } from './parcelguard.js';
import { notFound, forbidden } from '../../lib/errors.js';
import { tip } from '../payments/service.js';
import { many, one } from '../../db/pool.js';

const Stop = LatLng.extend({ address: z.string().trim().min(1).max(200) });
/** The phone's own position, if the rider allows it: only used to judge real demand at the pickup (anti-spoofing). */
const DeviceLoc = LatLng.extend({ accuracyM: z.number().min(0).max(100000).optional() });
const Options = z.object({
  childSeats: z.number().int().min(0).max(3).optional(), pet: z.boolean().optional(), wheelchair: z.boolean().optional(), assist: z.boolean().optional(),
  womenOnly: z.boolean().optional(), waitUntilInside: z.boolean().optional(), recordAudio: z.boolean().optional(),
  escortVehicles: z.number().int().min(1).max(3).optional(),
  vip: z.object({
    service: z.enum(['vehicle_escort', 'protection_officer', 'chauffeur_protection', 'executive_convoy']),
    purpose: z.enum(['personal', 'airport', 'business', 'delegation', 'event', 'holiday', 'long_distance', 'other']),
    bookingType: z.enum(['point_to_point', 'return', 'hourly', 'half_day', 'full_day', 'multi_day']),
    hours: z.number().int().optional(), days: z.number().int().optional(),
    returnMode: z.enum(['immediate', 'standby', 'scheduled', 'different_date']).optional(),
    returnAt: z.string().datetime().optional(),
    waitHours: z.number().int().optional(),
    officers: z.object({ unarmed: z.number().int().min(0).max(20), armed: z.number().int().min(0).max(20) }),
    vehicles: z.number().int().min(0).max(3),
    extras: z.array(z.enum(['discreet', 'meet_greet', 'standby', 'overnight', 'armoured', 'luggage', 'chauffeur'])).max(7).default([]),
    passengers: z.number().int().min(1).max(20).optional(),
    specialRequirements: z.string().trim().max(500).optional(),
    confidential: z.boolean().optional(),
  }).optional(),
}).default({});
const Hire = z.object({ days: z.number().int().min(1).max(30), hoursPerDay: z.number().int().min(1).max(14), overnight: z.boolean().default(false) });

export function tripRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Trips'];
  route(app, ctx, { method: 'GET', url: '/v1/ride-classes', auth: 'public', tags, summary: 'Ride classes with base fare and per-km rate (cents)' },
    async () => {
      // photo: the example car for the class from the vehicle library (null until staff pick one).
      const [rows, photos] = await Promise.all([many(ctx.db, 'SELECT key, name, grp, seats, bags, max_kg, base_cents, per_km_cents, description, example FROM ride_classes WHERE active ORDER BY sort'), classPhotos(ctx)]);
      return rows.map((r: any) => ({ ...r, photo: photos[r.key] ?? null }));
    });
  route(app, ctx, { method: 'GET', url: '/v1/places', auth: 'public', tags, summary: 'Search known places',
    query: z.object({ q: z.string().max(80).default('') }) },
  // Every word typed must appear somewhere in the name, area or keywords, in any order ("cape town airport").
  ({ query }) => {
    const words = query.q.toLowerCase().split(/[^\p{L}\p{N}&]+/u).filter((w) => w.length > 0).slice(0, 8);
    return many(ctx.db, `SELECT key, name, area, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM places
      WHERE (cardinality($1::text[]) = 0 AND featured) OR (cardinality($1::text[]) > 0 AND NOT EXISTS (
        SELECT 1 FROM unnest($1::text[]) w WHERE (name || ' ' || coalesce(area, '') || ' ' || coalesce(keywords, '')) NOT ILIKE '%' || w || '%'))
      ORDER BY featured DESC, name LIMIT 10`, [words]);
  });

  route(app, ctx, { method: 'POST', url: '/v1/quotes', tags, summary: 'Upfront price for one class, worked out on the server (dynamic pricing). Valid for 120 seconds; locked when booked',
    body: z.object({ rideClass: z.string(), stops: z.array(Stop).min(2).max(6), pax: z.number().int().min(1).max(13).default(1), options: Options, hire: Hire.nullish(), deviceLocation: DeviceLoc.nullish() }) },
  ({ user, body }) => trips.createQuote(ctx, user, body));
  route(app, ctx, { method: 'POST', url: '/v1/quotes/all', tags, summary: 'Prices for every class (booking screen list)',
    body: z.object({ stops: z.array(Stop).min(2).max(6), pax: z.number().int().min(1).max(13).default(1), options: Options, deviceLocation: DeviceLoc.nullish() }) },
  ({ user, body }) => trips.quoteAll(ctx, user, body));

  route(app, ctx, { method: 'POST', url: '/v1/trips', tags, summary: 'Book a trip from a quote (now, scheduled, for someone else, company, split)',
    body: z.object({
      quoteId: z.string().uuid(), paymentMethodId: z.string().uuid().nullish(), useWallet: z.boolean().optional(),
      /** FUO is cashless: sending true is always refused (error code cashless). Kept so older app builds get a clear message. */
      payCash: z.boolean().optional(),
      bookedFor: z.object({ name: z.string().min(1).max(80), phone: Phone }).nullish(),
      scheduledFor: z.string().datetime().nullish(), orgId: z.string().uuid().nullish(), costCentreId: z.string().uuid().nullish(),
      splitWith: z.array(Phone).max(4).optional(),
      dmc: z.object({ car: z.string().trim().min(2).max(60), registration: z.string().trim().min(4).max(15), gearbox: z.enum(['automatic', 'manual']), why: z.enum(['Tired', 'Had a drink', 'Not well', 'Just relax']).optional() }).nullish(),
      flight: z.object({ number: z.string().trim().min(3).max(8), date: z.string().date() }).nullish(),
      escort: z.object({ car: z.string().trim().min(2).max(60), registration: z.string().trim().min(4).max(15) }).nullish(),
      /** FUO VIP: Book Now, Schedule for Later, or Request Custom Quotation */
      vipMode: z.enum(['now', 'scheduled', 'quote']).optional(),
      /** Promo or refer-a-friend code; FUO pays the discount. */
      promoCode: z.string().trim().min(4).max(24).optional(),
      /** Founding Riders: pay with unlocked reward credit first (FUO pays it); the card or FUO Wallet pays any rest. */
      useReward: z.boolean().optional(),
      parcel: z.object({ role: z.enum(['sending', 'receiving']), name: z.string().trim().min(1).max(80), phone: Phone,
        share: z.array(z.enum(['sms', 'whatsapp'])).min(1).max(2).default(['sms', 'whatsapp']) }).nullish(),
      /** Route lock: the road the rider chose (POST /v1/routes/options). Leaving it raises the alarm. Fare is unchanged. */
      routeChoice: z.enum(CHOICES).default('fastest'),
    }) },
  async ({ user, body }) => {
    const r: any = await trips.requestTrip(ctx, user, body);
    // Day hire has no fixed road (lockAtBooking says false): the rider tells the driver where to go.
    const locked = r?.id ? await lockAtBooking(ctx, r.id, body.routeChoice).catch((e) => { ctx.log.error(e, 'route lock failed'); return false; }) : false;
    return locked ? { ...r, routeChoice: body.routeChoice } : r;
  });
  route(app, ctx, { method: 'GET', url: '/v1/trips', tags, summary: 'My trips (rider or driver)' }, ({ user }) => trips.myTrips(ctx, user));
  route(app, ctx, { method: 'GET', url: '/v1/track/:token', auth: 'public', tags, summary: 'Live tracking for the parcel receiver/sender or the person a ride is for (from the shared link)',
    params: z.object({ token: z.string().min(10).max(40) }) }, ({ params }) => track(ctx, params.token));
  route(app, ctx, { method: 'POST', url: '/v1/track/:token/call', auth: 'public', tags, summary: 'Call the driver from the tracking link: FUO rings the phone the link was sent to (numbers stay private)',
    params: z.object({ token: z.string().min(10).max(40) }), rateLimit: { max: 5, timeWindow: '10 minutes' } }, ({ params }) => trackCall(ctx, params.token));
  const Check = z.object({ ok: z.boolean(), note: z.string().max(200).optional() });
  route(app, ctx, { method: 'POST', url: '/v1/track/:token/parcel-check', auth: 'public', tags, summary: 'Sender (from the tracking link): the pickup photo is / is not my parcel',
    params: z.object({ token: z.string().min(10).max(40) }), body: Check, rateLimit: { max: 10, timeWindow: '10 minutes' } },
  async ({ params, body }) => {
    const t = await one(ctx.db, 'SELECT id FROM trips WHERE track_token = $1', [params.token]);
    if (!t) throw notFound('Tracking link');
    return confirmHandover(ctx, t.id, body.ok, 'sender', body.note);
  });
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/parcel-check', tags, summary: 'Rider (sending): the pickup photo is / is not my parcel', params: IdParam, body: Check },
  async ({ user, params, body }) => {
    const t = await one(ctx.db, 'SELECT rider_id FROM trips WHERE id = $1', [params.id]);
    if (!t) throw notFound('Trip');
    if (t.rider_id !== user.id) throw forbidden();
    return confirmHandover(ctx, params.id, body.ok, 'rider', body.note);
  });
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/still-ok', tags, roles: ['driver'], summary: "Driver: answer FUO's \"Are you still OK?\" on a late delivery",
    params: IdParam, body: z.object({ note: z.string().max(200).optional() }) },
  ({ user, params, body }) => stillOk(ctx, user, params.id, body.note));
  // The link itself (PUBLIC_URL/t/<token>): a small page that any phone browser can open.
  app.get<{ Params: { token: string } }>('/t/:token', async (req, reply) => {
    if (!/^[\w-]{10,40}$/.test(req.params.token)) return reply.code(404).send('Not found');
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(trackPage(req.params.token));
  });
  route(app, ctx, { method: 'GET', url: '/v1/trips/:id', tags, summary: 'Trip details (PIN shown to the rider only)', params: IdParam },
    ({ user, params }) => trips.getTrip(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/cancel', tags, summary: 'Cancel', params: IdParam, body: z.object({ reason: z.string().max(200).optional(),
      /** Rider: why (picked from the list in the app). driver_asked and safety never cost a fee and open a help desk ticket. */
      reasonCode: z.enum(trips.RIDER_CANCEL_REASONS).optional() }) },
    ({ user, params, body }) => trips.cancel(ctx, user, params.id, body.reason, body.reasonCode));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/new-driver', tags, summary: 'Rider: my driver is late, find me another one (free; allowed once the driver is late_grace_s late)', params: IdParam },
    ({ user, params }) => rel.newDriver(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/pay', tags, summary: 'Rider: pay a finished trip again after the payment failed, with another card or the wallet', params: IdParam,
    body: z.object({ paymentMethodId: z.string().uuid().nullish(), useWallet: z.boolean().optional() }) },
    ({ user, params, body }) => rel.payAgain(ctx, user, params.id, body));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/destination', tags, summary: 'Rider: change the drop-off during the trip (fare priced again, driver told)', params: IdParam, body: Stop },
    ({ user, params, body }) => changeDestination(ctx, user, params.id, body));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/arrived', tags, roles: ['driver'], summary: 'Driver: I am at the pickup', params: IdParam },
    ({ user, params }) => trips.arrive(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/start', tags, roles: ['driver'], summary: "Driver: enter the rider's PIN to start",
    params: IdParam, body: z.object({ pin: z.string().regex(/^\d{4}$/), location: LatLng.optional() }) },
  ({ user, params, body }) => trips.verifyPin(ctx, user, params.id, body.pin, body.location));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/complete', tags, roles: ['driver', 'admin'], summary: 'Driver: trip finished (charges the rider)',
    params: IdParam, body: z.object({ waitedUntilInside: z.boolean().default(false), deliveryCode: z.string().regex(/^\d{4}$/).optional() }) },
  ({ user, params, body }) => trips.complete(ctx, user, params.id, body.waitedUntilInside, body.deliveryCode));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/rating', tags, summary: 'Rate the other person',
    params: IdParam, body: z.object({ stars: z.number().int().min(1).max(5), tags: z.array(z.string().max(30)).max(6).default([]), comment: z.string().max(500).optional() }) },
  ({ user, params, body }) => trips.rate(ctx, user, params.id, body.stars, body.tags, body.comment));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/tip', tags, summary: 'Tip the driver (100% goes to the driver)',
    params: IdParam, body: z.object({ cents: z.number().int() }) },
  ({ user, params, body }) => tip(ctx, user, params.id, body.cents));
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/messages', tags, summary: 'In-trip chat (masked). Translated for the reader when AI is on.', params: IdParam,
    body: z.object({ body: z.string().trim().min(1).max(1000), viaVoice: z.boolean().default(false) }) },
  ({ user, params, body }) => trips.sendMessage(ctx, user, params.id, body.body, { viaVoice: body.viaVoice }));
  route(app, ctx, { method: 'GET', url: '/v1/trips/:id/messages', tags, summary: 'Chat history for this trip', params: IdParam },
    ({ user, params }) => trips.messages(ctx, user, params.id));
  route(app, ctx, { method: 'GET', url: '/v1/trips/:id/quick-replies', tags, summary: 'One-tap replies for the rider or driver', params: IdParam },
    ({ user, params }) => trips.quickReplies(ctx, user, params.id));
}
