import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx, AuthUser } from '../../context.js';
import { route, IdParam, Phone } from '../../http/route.js';
import { one, many, tx } from '../../db/pool.js';
import { forbidden, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';

/** Corporate portal. A corporate_admin manages the organisations where they are an 'admin' member. */
async function orgOf(ctx: Ctx, user: AuthUser, orgId: string) {
  if (user.roles.includes('admin')) return;
  const m = await one(ctx.db, `SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 AND role = 'admin'`, [orgId, user.id]);
  if (!m) throw forbidden('You do not manage this company account');
}

export function corporateRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Corporate'], roles = ['corporate_admin' as const, 'admin' as const];
  route(app, ctx, { method: 'POST', url: '/v1/corporate/orgs', tags, roles: ['admin'], summary: 'Create a company account (FUO admin)',
    body: z.object({ name: z.string().min(2).max(120), billingEmail: z.string().email(), regNo: z.string().max(40).optional(), vatNo: z.string().max(40).optional(), creditLimitCents: z.number().int().min(0).default(0), adminPhone: Phone.optional() }) },
  ({ user, body }) => tx(ctx.db, async (c) => {
    const o = await one(c, 'INSERT INTO organisations (name, billing_email, reg_no, vat_no, credit_limit_cents) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [body.name, body.billingEmail, body.regNo ?? null, body.vatNo ?? null, body.creditLimitCents]);
    await c.query('INSERT INTO travel_policies (org_id) VALUES ($1)', [o.id]);
    if (body.adminPhone) {
      const u = await one(c, 'SELECT id FROM users WHERE phone = $1', [body.adminPhone]);
      if (u) {
        await c.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,'admin')`, [o.id, u.id]);
        await c.query(`INSERT INTO user_roles (user_id, role, granted_by) VALUES ($1,'corporate_admin',$2) ON CONFLICT DO NOTHING`, [u.id, user.id]);
      }
    }
    await audit(c, user, 'org.created', 'organisation', o.id);
    return o;
  }));
  route(app, ctx, { method: 'GET', url: '/v1/corporate/orgs', tags, roles, summary: 'Company accounts I manage' },
    ({ user }) => user.roles.includes('admin') ? many(ctx.db, 'SELECT * FROM organisations ORDER BY name') :
      many(ctx.db, `SELECT o.* FROM organisations o JOIN org_members m ON m.org_id = o.id WHERE m.user_id = $1 AND m.role = 'admin'`, [user.id]));
  route(app, ctx, { method: 'GET', url: '/v1/me/orgs', tags, summary: 'Company accounts I can book on' },
    ({ user }) => many(ctx.db, `SELECT o.id, o.name, m.role, m.cost_centre_id FROM organisations o JOIN org_members m ON m.org_id = o.id WHERE m.user_id = $1 AND o.status = 'active'`, [user.id]));

  route(app, ctx, { method: 'GET', url: '/v1/corporate/orgs/:id/members', tags, roles, summary: 'Employees', params: IdParam },
    async ({ user, params }) => { await orgOf(ctx, user, params.id);
      return many(ctx.db, `SELECT u.id, u.full_name, u.phone, m.role, m.work_email, c.code AS cost_centre FROM org_members m JOIN users u ON u.id = m.user_id LEFT JOIN cost_centres c ON c.id = m.cost_centre_id WHERE m.org_id = $1 ORDER BY u.full_name`, [params.id]); });
  route(app, ctx, { method: 'POST', url: '/v1/corporate/orgs/:id/members', tags, roles, summary: 'Add an employee by phone (they must have signed up)', params: IdParam,
    body: z.object({ phone: Phone, role: z.enum(['admin', 'member']).default('member'), workEmail: z.string().email().optional(), costCentreCode: z.string().max(20).optional() }) },
  async ({ user, params, body }) => {
    await orgOf(ctx, user, params.id);
    const u = await one(ctx.db, 'SELECT id FROM users WHERE phone = $1', [body.phone]);
    if (!u) throw notFound('No FUO account with that phone number. Ask them to sign up first.');
    const cc = body.costCentreCode ? await one(ctx.db, 'SELECT id FROM cost_centres WHERE org_id = $1 AND code = $2', [params.id, body.costCentreCode]) : null;
    await ctx.db.query(`INSERT INTO org_members (org_id, user_id, role, work_email, cost_centre_id) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, work_email = EXCLUDED.work_email, cost_centre_id = EXCLUDED.cost_centre_id`,
      [params.id, u.id, body.role, body.workEmail ?? null, cc?.id ?? null]);
    if (body.role === 'admin') await ctx.db.query(`INSERT INTO user_roles (user_id, role, granted_by) VALUES ($1,'corporate_admin',$2) ON CONFLICT DO NOTHING`, [u.id, user.id]);
    return { ok: true };
  });
  route(app, ctx, { method: 'POST', url: '/v1/corporate/orgs/:id/cost-centres', tags, roles, summary: 'Add a cost centre', params: IdParam, body: z.object({ code: z.string().min(1).max(20), name: z.string().min(1).max(80) }) },
    async ({ user, params, body }) => { await orgOf(ctx, user, params.id); return one(ctx.db, 'INSERT INTO cost_centres (org_id, code, name) VALUES ($1,$2,$3) RETURNING *', [params.id, body.code, body.name]); });
  route(app, ctx, { method: 'GET', url: '/v1/corporate/orgs/:id/cost-centres', tags, roles, summary: 'Cost centres', params: IdParam },
    async ({ user, params }) => { await orgOf(ctx, user, params.id); return many(ctx.db, 'SELECT id, code, name FROM cost_centres WHERE org_id = $1 ORDER BY code', [params.id]); });
  route(app, ctx, { method: 'GET', url: '/v1/corporate/orgs/:id/policy', tags, roles, summary: 'Travel policy', params: IdParam },
    async ({ user, params }) => { await orgOf(ctx, user, params.id);
      return (await one(ctx.db, 'SELECT allowed_classes, max_fare_cents, earliest_hour, latest_hour, requires_reason FROM travel_policies WHERE org_id = $1', [params.id])) ?? null; });
  route(app, ctx, { method: 'PUT', url: '/v1/corporate/orgs/:id/policy', tags, roles, summary: 'Travel policy: classes, max fare, hours', params: IdParam,
    body: z.object({ allowedClasses: z.array(z.string()).min(1), maxFareCents: z.number().int().min(0).nullable(), earliestHour: z.number().int().min(0).max(23).nullable(), latestHour: z.number().int().min(0).max(23).nullable(), requiresReason: z.boolean().default(false) }) },
  async ({ user, params, body }) => {
    await orgOf(ctx, user, params.id);
    const p = await one(ctx.db, `UPDATE travel_policies SET allowed_classes = $2, max_fare_cents = $3, earliest_hour = $4, latest_hour = $5, requires_reason = $6 WHERE org_id = $1 RETURNING *`,
      [params.id, body.allowedClasses, body.maxFareCents, body.earliestHour, body.latestHour, body.requiresReason]);
    await audit(ctx.db, user, 'org.policy_changed', 'organisation', params.id, body);
    return p;
  });
  route(app, ctx, { method: 'GET', url: '/v1/corporate/orgs/:id/trips', tags, roles, summary: 'Company trips', params: IdParam, query: z.object({ from: z.string().date().optional(), to: z.string().date().optional() }) },
    async ({ user, params, query }) => { await orgOf(ctx, user, params.id);
      return many(ctx.db, `SELECT t.ref, t.status, t.ride_class, t.pickup_address, t.dropoff_address, t.fare_cents + t.duration_cents + t.waiting_fee_cents + t.toll_cents - t.discount_cents AS total_cents, t.completed_at, u.full_name AS employee, c.code AS cost_centre
        FROM trips t JOIN users u ON u.id = t.rider_id LEFT JOIN cost_centres c ON c.id = t.cost_centre_id
        WHERE t.org_id = $1 AND ($2::date IS NULL OR t.requested_at >= $2) AND ($3::date IS NULL OR t.requested_at < $3::date + 1) ORDER BY t.requested_at DESC LIMIT 1000`,
        [params.id, query.from ?? null, query.to ?? null]); });
  route(app, ctx, { method: 'POST', url: '/v1/corporate/orgs/:id/invoices', tags, roles: ['admin'], summary: 'Issue the monthly invoice', params: IdParam,
    body: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }) },
  async ({ user, params, body }) => {
    const start = `${body.month}-01`;
    const s = await one(ctx.db, `SELECT count(*)::int AS n, coalesce(sum(fare_cents + duration_cents + waiting_fee_cents + toll_cents - discount_cents),0)::bigint AS total FROM trips
      WHERE org_id = $1 AND status = 'completed' AND completed_at >= $2::date AND completed_at < ($2::date + interval '1 month')`, [params.id, start]);
    const inv = await one(ctx.db, `INSERT INTO org_invoices (org_id, period_start, period_end, trip_count, total_cents) VALUES ($1,$2::date, ($2::date + interval '1 month' - interval '1 day')::date, $3, $4)
      ON CONFLICT (org_id, period_start) DO UPDATE SET trip_count = EXCLUDED.trip_count, total_cents = EXCLUDED.total_cents RETURNING *`, [params.id, start, s.n, s.total]);
    await audit(ctx.db, user, 'org.invoice_issued', 'organisation', params.id, { month: body.month, total: s.total });
    return inv;
  });
}
