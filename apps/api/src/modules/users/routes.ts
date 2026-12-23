import type { FastifyInstance } from 'fastify';
import * as pm from '../payments/methods.js';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam, LatLng, Phone } from '../../http/route.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { pointWkt } from '../../lib/geo.js';
import { walletBalance, topUp } from '../payments/service.js';
import { evaluate, myReferral } from '../payments/promos.js';
import { LANGUAGES } from '../../providers/ai.js';
import { requireUpload, removeStored } from '../uploads/service.js';
import { audit } from '../../lib/audit.js';
import { accountView, setEmail } from '../identity/profile.js';
import { sendVerificationEmail } from '../email/verify.js';

/** What a rider can tell the driver before pickup. */
export const AccessNeeds = z.object({
  blind: z.boolean().optional(),      // blind or low vision
  guideDog: z.boolean().optional(),
  hearing: z.boolean().optional(),    // deaf or hard of hearing
}).strict();

export function userRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Me'];
  route(app, ctx, { method: 'GET', url: '/v1/me', tags, summary: 'My account, roles and rider preferences' }, async ({ user }) => {
    const u = await one(ctx.db, `SELECT u.id, u.phone, u.email, u.email_verified_at IS NOT NULL AS email_verified, u.full_name, u.gender, u.status, u.locale, u.chat_lang, u.access_needs, u.id_verified, u.gender_verified, u.rating,
        rp.women_only_pref, rp.wait_until_inside, rp.record_audio, rp.chat_pref, rp.pass_active_until, rp.loyalty_points, rp.favourites_first
      FROM users u LEFT JOIN rider_profiles rp ON rp.user_id = u.id WHERE u.id = $1`, [user.id]);
    if (!u) throw notFound('User');
    const pk = (await one(ctx.db, 'SELECT photo_key FROM users WHERE id = $1', [user.id]))?.photo_key;
    // accountState, profile, identity (badge) and women (FUO Women eligibility) are decided here, never in the app.
    return { ...u, roles: user.roles, photoUrl: pk ? (await ctx.storage.signDownload(pk, 3600)).url : null, ...(await accountView(ctx, ctx.db, user.id)) };
  });

  // Profile photo. Drivers: riders see it, with the car photo and plate, once you accept their trip.
  route(app, ctx, { method: 'PUT', url: '/v1/me/photo', tags, summary: 'Set my profile photo (upload it first, purpose profile_photo). Riders see a driver\'s photo once the driver accepts their trip',
    body: z.object({ key: z.string().max(300) }) },
  async ({ user, body }) => {
    await requireUpload(ctx, body.key, user.id, ['profile_photo']);
    const old = (await one(ctx.db, 'SELECT photo_key FROM users WHERE id = $1', [user.id]))?.photo_key;
    await ctx.db.query('UPDATE users SET photo_key = $2 WHERE id = $1', [user.id, body.key]);
    if (old && old !== body.key) { await ctx.db.query(`UPDATE uploads SET status = 'deleted' WHERE key = $1`, [old]); await removeStored(ctx, [old]); }
    await audit(ctx.db, user, 'profile.photo_set', 'user', user.id);
    return { photoUrl: (await ctx.storage.signDownload(body.key, 3600)).url };
  });
  route(app, ctx, { method: 'DELETE', url: '/v1/me/photo', tags, summary: 'Remove my profile photo' }, async ({ user }) => {
    const old = (await one(ctx.db, 'SELECT photo_key FROM users WHERE id = $1', [user.id]))?.photo_key;
    await ctx.db.query('UPDATE users SET photo_key = NULL WHERE id = $1', [user.id]);
    if (old) { await ctx.db.query(`UPDATE uploads SET status = 'deleted' WHERE key = $1`, [old]); await removeStored(ctx, [old]); }
    return { photoUrl: null };
  });

  route(app, ctx, { method: 'PATCH', url: '/v1/me', tags, summary: 'Update my name, language, gender and ride preferences',
    body: z.object({
      fullName: z.string().trim().min(2).max(80).optional(), locale: z.enum(['en', 'zu', 'af', 'st', 'xh']).optional(),
      gender: z.enum(['female', 'male', 'non_binary', 'self_describe', 'other', 'undisclosed']).optional(), email: z.string().email().optional(),
      womenOnlyPref: z.boolean().optional(), waitUntilInside: z.boolean().optional(), recordAudio: z.boolean().optional(),
      // Offer my trips to my favourite drivers first (when one is free and not much further away).
      favouritesFirst: z.boolean().optional(),
      chatPref: z.enum(['any', 'quiet', 'chatty']).optional(),
      // Messages from the driver are translated into this language (null = same as the app language).
      chatLang: z.string().refine((v) => v in LANGUAGES, 'Unknown language').nullable().optional(),
      access: AccessNeeds.optional(),
    }) },
  async ({ user, body: b }) => {
    if (b.gender) {
      const cur = await one(ctx.db, 'SELECT gender, gender_verified, profile_completed_at FROM users WHERE id = $1', [user.id]);
      if (cur?.gender_verified && cur.gender !== b.gender) throw badRequest('gender_locked', 'Your gender was confirmed from your ID. Contact FUO Support to change it.');
      // After "Tell us about yourself", gender changes go through a confidential review (POST /v1/me/women-review).
      if (cur?.profile_completed_at && cur.gender !== b.gender) throw badRequest('gender_change_support', 'To change your gender, ask for a confidential review. Our Support team will help you.');
    }
    if (b.fullName) {
      // A verified person's name is the one their ID was checked against. Changing it asks for verification again,
      // as changing the legal name on "Tell us about yourself" does, so the Identity Verified badge never shows another name.
      const renamed = await ctx.db.query(`UPDATE users SET identity_status = 'reverify_required', id_verified = false
        WHERE id = $1 AND identity_status = 'verified' AND lower(regexp_replace(full_name, '\\s+', ' ', 'g')) <> lower(regexp_replace($2, '\\s+', ' ', 'g'))`, [user.id, b.fullName]);
      if (renamed.rowCount) await audit(ctx.db, user, 'identity.reverify_required', 'user', user.id, { reason: 'name_changed' });
    }
    await ctx.db.query(`UPDATE users SET full_name = coalesce($2, full_name), locale = coalesce($3, locale), gender = coalesce($4, gender) WHERE id = $1`,
      [user.id, b.fullName ?? null, b.locale ?? null, b.gender ?? null]);
    // A new email is not a way to sign in until the button in the email sent to it is used.
    const email = b.email;
    if (email && await tx(ctx.db, (c) => setEmail(c, user.id, email))) await sendVerificationEmail(ctx, user.id);
    if (b.chatLang !== undefined) await ctx.db.query('UPDATE users SET chat_lang = $2 WHERE id = $1', [user.id, b.chatLang]);
    if (b.access) {
      // Only the needs that are switched on are kept.
      const on = Object.fromEntries(Object.entries(b.access).filter(([, v]) => v));
      await ctx.db.query('UPDATE users SET access_needs = $2 WHERE id = $1', [user.id, on]);
    }
    await ctx.db.query(`UPDATE rider_profiles SET women_only_pref = coalesce($2, women_only_pref), wait_until_inside = coalesce($3, wait_until_inside),
      record_audio = coalesce($4, record_audio), chat_pref = coalesce($5, chat_pref), favourites_first = coalesce($6, favourites_first) WHERE user_id = $1`,
      [user.id, b.womenOnlyPref ?? null, b.waitUntilInside ?? null, b.recordAudio ?? null, b.chatPref ?? null, b.favouritesFirst ?? null]);
    return { ok: true };
  });

  route(app, ctx, { method: 'GET', url: '/v1/languages', tags, summary: 'Languages for chat translation (the app itself is in en, zu, af, st, xh)' },
    async () => ({ translation: ctx.ai.name !== 'none', languages: Object.entries(LANGUAGES).map(([code, name]) => ({ code, name })) }));

  route(app, ctx, { method: 'GET', url: '/v1/me/contacts', tags, summary: 'Trusted contacts (get an SMS when I press SOS)' },
    ({ user }) => many(ctx.db, 'SELECT id, name, phone, notify_on_sos, share_trips FROM trusted_contacts WHERE user_id = $1 ORDER BY created_at', [user.id]));
  route(app, ctx, { method: 'POST', url: '/v1/me/contacts', tags, summary: 'Add a trusted contact',
    body: z.object({ name: z.string().trim().min(1).max(80), phone: Phone, notifyOnSos: z.boolean().default(true), shareTrips: z.boolean().default(false) }) },
  async ({ user, body }) => {
    const n = await one(ctx.db, 'SELECT count(*)::int AS n FROM trusted_contacts WHERE user_id = $1', [user.id]);
    if (n.n >= 5) throw badRequest('limit', 'You can have up to 5 trusted contacts');
    return one(ctx.db, 'INSERT INTO trusted_contacts (user_id, name, phone, notify_on_sos, share_trips) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, phone, notify_on_sos, share_trips',
      [user.id, body.name, body.phone, body.notifyOnSos, body.shareTrips]);
  });
  route(app, ctx, { method: 'DELETE', url: '/v1/me/contacts/:id', tags, summary: 'Remove a trusted contact', params: IdParam },
    async ({ user, params }) => { await ctx.db.query('DELETE FROM trusted_contacts WHERE id = $1 AND user_id = $2', [params.id, user.id]); });

  route(app, ctx, { method: 'GET', url: '/v1/me/places', tags, summary: 'Saved places (Home, Work, ...)' },
    ({ user }) => many(ctx.db, 'SELECT id, label, address, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM saved_places WHERE user_id = $1 ORDER BY created_at', [user.id]));
  route(app, ctx, { method: 'POST', url: '/v1/me/places', tags, summary: 'Save a place',
    body: LatLng.extend({ label: z.string().trim().min(1).max(40), address: z.string().trim().min(1).max(200) }) },
  ({ user, body }) => one(ctx.db, 'INSERT INTO saved_places (user_id, label, address, location) VALUES ($1,$2,$3,$4::geography) RETURNING id, label, address',
    [user.id, body.label, body.address, pointWkt(body)]));
  route(app, ctx, { method: 'DELETE', url: '/v1/me/places/:id', tags, summary: 'Delete a saved place', params: IdParam },
    async ({ user, params }) => { await ctx.db.query('DELETE FROM saved_places WHERE id = $1 AND user_id = $2', [params.id, user.id]); });

  const pay = ['Payments'];
  route(app, ctx, { method: 'GET', url: '/v1/me/payment-methods', tags: pay, summary: 'My cards, wallet balance, and whether cash is offered' }, ({ user }) => pm.listMethods(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/me/payment-methods', tags: pay,
    summary: 'Save a card / Apple Pay / Google Pay TOKEN from the gateway SDK (FUO never receives card numbers, CVV or PIN)',
    body: z.object({ token: z.string().min(4).max(200), kind: z.enum(['card', 'apple_pay', 'google_pay']).default('card'), brand: z.string().max(20), last4: z.string().regex(/^\d{4}$/),
      expMonth: z.number().int().min(1).max(12), expYear: z.number().int().min(2024).max(2100), funding: z.enum(['credit', 'debit', 'prepaid', 'unknown']).optional(), makeDefault: z.boolean().default(true) }),
    rateLimit: { max: 10, timeWindow: '1 hour' } },
  ({ user, body }) => pm.addMethod(ctx, user, body));
  route(app, ctx, { method: 'POST', url: '/v1/me/payment-methods/:id/default', tags: pay, summary: 'Make this my default payment method', params: IdParam },
    ({ user, params }) => pm.setDefault(ctx, user, params.id));
  route(app, ctx, { method: 'DELETE', url: '/v1/me/payment-methods/:id', tags: pay, summary: 'Remove a card (not while a trip payment on it is in progress)', params: IdParam },
    ({ user, params }) => pm.removeMethod(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/me/wallet/top-up', tags: pay, summary: 'Top up the FUO Wallet from my card',
    body: z.object({ cents: z.number().int(), idempotencyKey: z.string().min(8).max(64) }) },
  ({ user, body }) => topUp(ctx, user, body.cents, body.idempotencyKey));
  route(app, ctx, { method: 'POST', url: '/v1/promos/check', tags: pay, summary: 'Check a promo or refer-a-friend code against a quote before booking',
    body: z.object({ code: z.string().trim().min(4).max(24), quoteId: z.string().uuid() }) },
  async ({ user, body }) => {
    const q = await one(ctx.db, 'SELECT breakdown FROM quotes WHERE id = $1 AND rider_id = $2', [body.quoteId, user.id]);
    if (!q) throw notFound('Quote');
    const e = await evaluate(ctx.db, user.id, body.code, q.breakdown.fareCents, ctx.now());
    return { code: e.code, centsOff: e.centsOff, description: e.description, youPayCents: q.breakdown.fareCents + (q.breakdown.waitingFeeCents ?? 0) - e.centsOff };
  });
  route(app, ctx, { method: 'GET', url: '/v1/me/referral', tags: pay, summary: 'My refer-a-friend code: friends get money off their first trip, I get wallet credit when they ride' },
  ({ user }) => myReferral(ctx, user));
  route(app, ctx, { method: 'GET', url: '/v1/me/receipts/:id', tags: pay, summary: 'Receipt for a trip, with the full fare split', params: IdParam },
  async ({ user, params }) => {
    const r = await one(ctx.db, 'SELECT number, data, issued_at FROM invoices i JOIN trips t ON t.id = i.trip_id WHERE i.trip_id = $1 AND (t.rider_id = $2 OR t.driver_id = $2)', [params.id, user.id]);
    if (!r) throw notFound('Receipt');
    return r;
  });
}
