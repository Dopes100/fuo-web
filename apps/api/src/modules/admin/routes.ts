import type { FastifyInstance } from 'fastify';
import { STEP_UP_HEADER, startStepUp, finishStepUp, requireStepUp } from '../../lib/stepup.js';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { ch } from '../../context.js';
import { route, IdParam, LatLng } from '../../http/route.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { accountChanged } from '../../lib/sessions.js';
import { platformFeeBps, launchOffer } from '../../lib/settings.js';
import * as pay from '../payments/service.js';
import * as hz from '../hotspots/service.js';

export function adminRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Admin'], roles = ['admin' as const];

  route(app, ctx, { method: 'GET', url: '/v1/admin/drivers', tags, roles, summary: 'Drivers by approval status, with document status',
    query: z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional() }) },
  ({ query }) => many(ctx.db, `SELECT u.id, u.full_name, u.phone, u.status, u.rating, dp.approval_status, dp.support_partner, dp.dmc_insurance_ref, dp.drives_manual, v.make_model, v.plate, v.ride_class,
      v.id AS vehicle_id, v.checked_at AS vehicle_checked_at,
      (SELECT json_agg(json_build_object('id', d.id, 'kind', d.kind, 'status', d.status, 'expiresOn', d.expires_on, 'key', d.storage_key) ORDER BY d.kind) FROM driver_documents d WHERE d.driver_id = u.id) AS documents
    FROM users u JOIN driver_profiles dp ON dp.user_id = u.id LEFT JOIN vehicles v ON v.driver_id = u.id AND v.active
    WHERE $1::text IS NULL OR dp.approval_status = $1 ORDER BY dp.created_at DESC LIMIT 200`, [query.status ?? null]));

  route(app, ctx, { method: 'PUT', url: '/v1/admin/drivers/:id/dmc', tags, roles, summary: 'Drive My Car: set the support partner and insurance reference (both needed to get DMC trips)',
    params: IdParam, body: z.object({ supportPartner: z.object({ name: z.string().trim().min(2).max(80), phone: z.string().max(20), vehicle: z.string().max(80), plate: z.string().max(20) }).nullable(), insuranceRef: z.string().trim().max(80).nullable() }) },
  async ({ user, params, body }) => {
    const r = await one(ctx.db, 'UPDATE driver_profiles SET support_partner = $2, dmc_insurance_ref = $3 WHERE user_id = $1 RETURNING user_id, support_partner, dmc_insurance_ref, drives_manual',
      [params.id, body.supportPartner, body.insuranceRef]);
    if (!r) throw notFound('Driver');
    await audit(ctx.db, user, 'driver.dmc_updated', 'user', params.id, { hasPartner: !!body.supportPartner, hasInsurance: !!body.insuranceRef });
    return r;
  });

  route(app, ctx, { method: 'POST', url: '/v1/admin/documents/:id/review', tags, roles, summary: 'Approve or reject a driver document',
    params: IdParam, body: z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().max(300).optional() }) },
  async ({ user, params, body }) => {
    const d = await one(ctx.db, `UPDATE driver_documents SET status = $2, note = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1 RETURNING id, driver_id, kind, status`,
      [params.id, body.decision, body.note ?? null, user.id]);
    if (!d) throw notFound('Document');
    await audit(ctx.db, user, 'driver.document_reviewed', 'driver_document', d.id, { decision: body.decision, kind: d.kind, driverId: d.driver_id });
    return d;
  });

  route(app, ctx, { method: 'POST', url: '/v1/admin/drivers/:id/status', tags, roles, summary: 'Approve, reject or suspend a driver',
    params: IdParam, body: z.object({ status: z.enum(['approved', 'rejected', 'suspended']), reason: z.string().max(300).optional() }) },
  async ({ user, params, body }) => {
    const r = await one(ctx.db, `UPDATE driver_profiles SET approval_status = $2, approved_by = CASE WHEN $2 = 'approved' THEN $3::uuid ELSE approved_by END,
      approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE approved_at END WHERE user_id = $1 RETURNING user_id, approval_status`, [params.id, body.status, user.id]);
    if (!r) throw notFound('Driver');
    // Approving (or approving again) is FUO's check of the driver's current vehicle, including a new or changed one.
    if (body.status === 'approved') await ctx.db.query('UPDATE vehicles SET checked_at = now(), checked_by = $2 WHERE driver_id = $1 AND active AND checked_at IS NULL', [params.id, user.id]);
    if (body.status !== 'approved') await ctx.redis.multi().zrem('drivers:geo', params.id).del(`driver:${params.id}:state`).exec();
    await audit(ctx.db, user, `driver.${body.status}`, 'user', params.id, { reason: body.reason });
    return r;
  });

  route(app, ctx, { method: 'GET', url: '/v1/admin/users', tags, roles, summary: 'Search users', query: z.object({ q: z.string().max(80).default('') }) },
    ({ query }) => many(ctx.db, `SELECT u.id, u.full_name, u.phone, u.email, u.status, u.rating, u.created_at, array_agg(r.role ORDER BY r.role) AS roles
      FROM users u LEFT JOIN user_roles r ON r.user_id = u.id
      WHERE $1 = '' OR u.full_name ILIKE '%' || $1 || '%' OR u.phone LIKE '%' || $1 || '%' OR u.email::text ILIKE '%' || $1 || '%'
      GROUP BY u.id ORDER BY u.created_at DESC LIMIT 100`, [query.q.trim()]));

  route(app, ctx, { method: 'POST', url: '/v1/admin/users/:id/status', tags, roles, summary: 'Activate, suspend or ban an account (signs them out)',
    params: IdParam, body: z.object({ status: z.enum(['active', 'suspended', 'banned']), reason: z.string().min(3).max(300) }) },
  async ({ user, params, body }) => {
    if (params.id === user.id) throw badRequest('self', 'You cannot change your own status');
    const r = await one(ctx.db, 'UPDATE users SET status = $2 WHERE id = $1 RETURNING id, status', [params.id, body.status]);
    if (!r) throw notFound('User');
    if (body.status !== 'active') await ctx.db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [params.id]);
    await audit(ctx.db, user, `user.${body.status}`, 'user', params.id, { reason: body.reason });
    await accountChanged(ctx, params.id);   // their access tokens and live connections stop now, not in 15 minutes
    return r;
  });

  route(app, ctx, { method: 'POST', url: '/v1/admin/users/:id/roles', tags, roles, summary: 'Grant (step-up code "role") or remove a staff role',
    params: IdParam, body: z.object({ role: z.enum(['admin', 'security', 'corporate_admin', 'support', 'analyst']), grant: z.boolean() }) },
  async ({ user, params, body, req }) => {
    if (body.grant) {
      // A signed-in admin session alone cannot hand out staff access.
      await requireStepUp(ctx, user, 'role', req.headers[STEP_UP_HEADER]);
      // Admins sign in with a staff password only (an SMS code alone is refused), so an admin needs one.
      if (body.role === 'admin' && !(await one(ctx.db, 'SELECT 1 FROM credentials WHERE user_id = $1', [params.id])))
        throw badRequest('password_required', 'Only a staff account with a password can be an admin.');
      await ctx.db.query('INSERT INTO user_roles (user_id, role, granted_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [params.id, body.role, user.id]);
    } else await ctx.db.query('DELETE FROM user_roles WHERE user_id = $1 AND role = $2', [params.id, body.role]);
    await audit(ctx.db, user, body.grant ? 'role.granted' : 'role.removed', 'user', params.id, { role: body.role });
    await accountChanged(ctx, params.id);
    return { ok: true, note: body.grant ? 'Takes effect at the user’s next token refresh (max 15 minutes)' : 'Removed now, including on open sessions' };
  });

  route(app, ctx, { method: 'GET', url: '/v1/admin/trips', tags, roles, summary: 'Recent trips', query: z.object({ status: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }) },
    ({ query }) => many(ctx.db, `SELECT t.id, t.ref, t.status, t.ride_class, t.fare_cents, t.waiting_fee_cents, t.tip_cents, t.platform_fee_bps, t.requested_at, t.completed_at,
      (SELECT json_agg(json_build_object('id', p.id, 'status', p.status, 'amountCents', p.amount_cents, 'gateway', p.gateway) ORDER BY p.created_at) FROM payment_intents p WHERE p.trip_id = t.id) AS payments,
      r.full_name AS rider, d.full_name AS driver FROM trips t JOIN users r ON r.id = t.rider_id LEFT JOIN users d ON d.id = t.driver_id
      WHERE $1::text IS NULL OR t.status = $1 ORDER BY t.requested_at DESC LIMIT $2`, [query.status ?? null, query.limit]));

  route(app, ctx, { method: 'GET', url: '/v1/admin/audit', tags, roles, summary: 'Audit log', query: z.object({ entity: z.string().optional(), entityId: z.string().optional(), limit: z.coerce.number().int().max(500).default(100) }) },
    ({ query }) => many(ctx.db, `SELECT a.*, u.full_name AS actor FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
      WHERE ($1::text IS NULL OR a.entity = $1) AND ($2::text IS NULL OR a.entity_id = $2) ORDER BY a.id DESC LIMIT $3`, [query.entity ?? null, query.entityId ?? null, query.limit]));

  // Commission
  route(app, ctx, { method: 'POST', url: '/v1/admin/promos', tags, roles, summary: 'Create a promo code (FUO pays the discount; drivers are paid on the full fare)',
    body: z.object({ code: z.string().trim().regex(/^[A-Za-z0-9]{4,20}$/), description: z.string().max(120).default(''),
      centsOff: z.number().int().positive().optional(), pctOff: z.number().int().min(1).max(100).optional(), maxOffCents: z.number().int().positive().optional(),
      firstTripOnly: z.boolean().default(false), usesLeft: z.number().int().min(1).optional(), perUser: z.number().int().min(1).default(1), expiresAt: z.string().datetime().optional() })
      .refine((b) => !!b.centsOff !== !!b.pctOff, 'Give centsOff or pctOff') },
  async ({ user, body }) => {
    const p = await one(ctx.db, `INSERT INTO promo_codes (code, description, cents_off, pct_off, max_off_cents, first_trip_only, uses_left, per_user, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *`, [body.code.toUpperCase(), body.description, body.centsOff ?? null, body.pctOff ?? null,
      body.maxOffCents ?? null, body.firstTripOnly, body.usesLeft ?? null, body.perUser, body.expiresAt ?? null]);
    if (!p) throw conflict('promo_exists', 'That code already exists');
    await audit(ctx.db, user, 'promo.create', 'promo', p.code, {});
    return p;
  });
  route(app, ctx, { method: 'GET', url: '/v1/admin/settings/platform-fee', tags, roles, summary: 'Current platform fee (basis points: 2000 = 20%)' },
    async () => { const bps = await platformFeeBps(ctx.db); return { platformFeeBps: bps, platformPercent: bps / 100, driverPercent: 100 - bps / 100 }; });
  route(app, ctx, { method: 'PUT', url: '/v1/admin/settings/platform-fee', tags, roles, summary: 'Change the platform fee. Applies to NEW quotes only; audited.',
    body: z.object({ platformFeeBps: z.number().int().min(0).max(5000), reason: z.string().min(5).max(300) }) },
  async ({ user, body, req }) => { await requireStepUp(ctx, user, 'commission', req.headers[STEP_UP_HEADER]); return tx(ctx.db, async (c) => {
    const old = await platformFeeBps(c);
    await c.query(`INSERT INTO platform_settings (key, value, description, updated_by, updated_at) VALUES ('platform_fee_bps', $1, 'FUO commission in basis points', $2, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [JSON.stringify(body.platformFeeBps), user.id]);
    await audit(c, user, 'settings.platform_fee_changed', 'platform_settings', 'platform_fee_bps', { from: old, to: body.platformFeeBps, reason: body.reason });
    return { platformFeeBps: body.platformFeeBps, previous: old };
  }); });

  route(app, ctx, { method: 'GET', url: '/v1/admin/settings/launch-offer', tags, roles, summary: 'Launch offer for new drivers: commission on their first rides (default 10% on 20 rides)' },
    async () => launchOffer(ctx.db));
  route(app, ctx, { method: 'PUT', url: '/v1/admin/settings/launch-offer', tags, roles, summary: 'Change or stop the launch offer. Applies to trips accepted from now on; audited.',
    body: z.object({ active: z.boolean(), feeBps: z.number().int().min(0).max(5000), rides: z.number().int().min(0).max(1000), reason: z.string().min(5).max(300) }) },
  async ({ user, body, req }) => { await requireStepUp(ctx, user, 'commission', req.headers[STEP_UP_HEADER]); return tx(ctx.db, async (c) => {
    const old = await launchOffer(c);
    const next = { active: body.active, feeBps: body.feeBps, rides: body.rides };
    await c.query(`INSERT INTO platform_settings (key, value, description, updated_by, updated_at) VALUES ('launch_offer', $1, 'Launch offer for new drivers', $2, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [JSON.stringify(next), user.id]);
    await audit(c, user, 'settings.launch_offer_changed', 'platform_settings', 'launch_offer', { from: old, to: next, reason: body.reason });
    return { ...next, previous: old };
  }); });

  // Money
  route(app, ctx, { method: 'GET', url: '/v1/admin/finance/summary', tags, roles, summary: 'Ledger totals: FUO revenue, owed to drivers, wallets; checks the ledger balances' },
    () => pay.financeSummary(ctx.db));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payouts/run', tags, roles, summary: 'Create payouts for every driver owed at least R100', body: z.object({ minCents: z.number().int().min(100).default(10000) }) },
    ({ user, body, req }) => pay.createPayouts(ctx, user, body.minCents, req.headers[STEP_UP_HEADER]));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payouts/:id/paid', tags, roles, summary: 'Mark a payout as paid after the bank transfer', params: IdParam, body: z.object({ providerRef: z.string().min(2).max(100) }) },
    ({ user, params, body }) => pay.markPayoutPaid(ctx, user, params.id, body.providerRef));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payments/:id/refund', tags, roles, summary: 'Refund a trip payment (shared 20/80 between FUO and driver)', params: IdParam,
    body: z.object({ cents: z.number().int().min(1), reason: z.string().min(3).max(300) }) },
  ({ user, params, body, req }) => pay.refund(ctx, user, params.id, body.cents, body.reason, req.headers[STEP_UP_HEADER]));
  route(app, ctx, { method: 'POST', url: '/v1/admin/step-up', tags, roles, summary: 'Send a verification code to my phone before a sensitive action (large refund or payout, commission or payout-account change)',
    body: z.object({ action: z.enum(['refund', 'payout', 'commission', 'bank_account', 'dispute', 'role', 'phone', 'campaign']) }), rateLimit: { max: 5, timeWindow: '15 minutes' } },
  ({ user, body }) => startStepUp(ctx, user, body.action));
  route(app, ctx, { method: 'POST', url: '/v1/admin/step-up/verify', tags, roles, summary: 'Swap the code for a one-time token (send it as the x-fuo-step-up header within 10 minutes)',
    body: z.object({ challengeId: z.string().min(8).max(40), code: z.string().regex(/^\d{6}$/) }), rateLimit: { max: 10, timeWindow: '15 minutes' } },
  ({ user, body }) => finishStepUp(ctx, user, body.challengeId, body.code));

  // Hotspots
  const zt = ['Hotspots'], zr = ['admin' as const, 'analyst' as const];
  route(app, ctx, { method: 'POST', url: '/v1/admin/zones/versions', tags: zt, roles: zr, summary: 'Start a draft (copy of what is live)', body: z.object({ notes: z.string().max(300).optional() }) },
    ({ user, body }) => hz.createDraft(ctx, user, body.notes));
  route(app, ctx, { method: 'PUT', url: '/v1/admin/zones/versions/:version/zones', tags: zt, roles: zr, summary: 'Add or change a zone in a draft (circle or polygon)',
    params: z.object({ version: z.coerce.number().int() }),
    body: z.object({ key: z.string().min(1).max(40), label: z.string().min(2).max(80), kind: z.enum(['crime', 'demand']).default('crime'), severity: z.number().int().min(1).max(5).default(3),
      amberBufferM: z.number().int().min(0).max(5000).default(1500), nightOnly: z.boolean().default(false),
      circle: z.object({ center: LatLng, radiusM: z.number().min(50).max(10000) }).optional(), polygon: z.array(z.tuple([z.number(), z.number()])).min(3).max(500).optional() }) },
  ({ user, params, body }) => hz.upsertZone(ctx, user, params.version, body));
  route(app, ctx, { method: 'POST', url: '/v1/admin/zones/versions/:version/publish', tags: zt, roles: zr, summary: 'Publish a draft (must be a different person)',
    params: z.object({ version: z.coerce.number().int() }) },
  ({ user, params }) => hz.publish(ctx, user, params.version));
  route(app, ctx, { method: 'GET', url: '/v1/admin/risk-reports', tags: zt, roles: zr, summary: 'Danger reports waiting for review' },
    () => many(ctx.db, `SELECT r.id, r.category, r.note, r.status, r.created_at, ST_Y(r.location::geometry) AS lat, ST_X(r.location::geometry) AS lng, u.full_name AS reporter
      FROM risk_reports r JOIN users u ON u.id = r.reporter_id WHERE r.status = 'new' ORDER BY r.created_at DESC LIMIT 200`));
  route(app, ctx, { method: 'POST', url: '/v1/admin/risk-reports/:id/review', tags: zt, roles: zr, summary: 'Accept or reject a report', params: IdParam, body: z.object({ decision: z.enum(['accepted', 'rejected']) }) },
    async ({ user, params, body }) => {
      const r = await one(ctx.db, `UPDATE risk_reports SET status = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1 RETURNING id, status`, [params.id, body.decision, user.id]);
      if (!r) throw notFound('Report');
      await audit(ctx.db, user, 'risk_report.reviewed', 'risk_report', r.id, { decision: body.decision });
      return r;
    });
  route(app, ctx, { method: 'GET', url: '/v1/admin/demand', tags: zt, roles: zr, summary: 'Demand heat map: requests per cell, last N hours', query: z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) }) },
    async ({ query }) => { await hz.flushDemand(ctx); return many(ctx.db, `SELECT cell, sum(requests)::int AS requests, sum(unfulfilled)::int AS unfulfilled FROM demand_cells
      WHERE window_start > now() - $1 * interval '1 hour' GROUP BY cell ORDER BY requests DESC LIMIT 500`, [query.hours]); });

  // Network moderation and broadcast alerts
  route(app, ctx, { method: 'POST', url: '/v1/admin/network/:id/moderate', tags, roles, summary: 'Hide, remove or restore a driver-network post', params: IdParam,
    body: z.object({ action: z.enum(['hide', 'remove', 'restore']), reason: z.string().max(300).optional() }) },
  ({ user, params, body }) => tx(ctx.db, async (c) => {
    const st = { hide: 'hidden', remove: 'removed', restore: 'visible' }[body.action];
    const u = await c.query('UPDATE network_posts SET status = $2 WHERE id = $1', [params.id, st]);
    if (!u.rowCount) throw notFound('Post');
    await c.query('INSERT INTO moderation_actions (post_id, moderator_id, action, reason) VALUES ($1,$2,$3,$4)', [params.id, user.id, body.action, body.reason ?? null]);
    await audit(c, user, 'network_post.moderated', 'network_post', params.id, { action: body.action, reason: body.reason ?? null });
    return { id: params.id, status: st };
  }));
  route(app, ctx, { method: 'GET', url: '/v1/admin/network/posts', tags, roles, summary: 'All driver-network posts of the last 7 days, including hidden and removed ones (to restore)',
    query: z.object({ status: z.enum(['visible', 'hidden', 'removed']).optional() }) },
  ({ query }) => many(ctx.db, `SELECT p.id, p.kind, p.body, p.status, p.helpful_count, p.created_at, u.full_name AS author FROM network_posts p JOIN users u ON u.id = p.author_id
      WHERE ($1::text IS NULL OR p.status = $1) AND p.created_at > now() - interval '7 days' ORDER BY p.created_at DESC LIMIT 200`, [query.status ?? null]));
  route(app, ctx, { method: 'POST', url: '/v1/admin/alerts', tags, roles, summary: 'Broadcast an alert (e.g. load-shedding, road closures)',
    body: z.object({ audience: z.enum(['all', 'riders', 'drivers', 'security']), title: z.string().min(2).max(80), body: z.string().min(2).max(500) }) },
  async ({ user, body }) => {
    const a = await one(ctx.db, 'INSERT INTO alerts (audience, title, body, created_by) VALUES ($1,$2,$3,$4) RETURNING *', [body.audience, body.title, body.body, user.id]);
    await audit(ctx.db, user, 'alert.broadcast', 'alert', a!.id, { audience: body.audience, title: body.title });
    // Every socket joins 'broadcast'; an alert for the security team goes only to the control room.
    await ctx.publish(body.audience === 'security' ? ch.controlRoom : 'broadcast', { type: 'alert', ...a });
    return a;
  });
}
