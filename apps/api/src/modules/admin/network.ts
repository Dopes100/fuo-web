import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx, AuthUser } from '../../context.js';
import { route, IdParam, LatLng } from '../../http/route.js';
import { one, many } from '../../db/pool.js';
import { pointWkt } from '../../lib/geo.js';
import { forbidden, notFound } from '../../lib/errors.js';

/**
 * The driver role is self-service (anyone can apply to drive), so the network is for drivers FUO has approved.
 * Applicants and suspended drivers are refused; FUO staff (admin, security) keep their access.
 */
async function approvedDriver(ctx: Ctx, user: AuthUser) {
  if (user.roles.some((r) => r === 'admin' || r === 'security')) return;
  const ok = await one(ctx.db, `SELECT 1 FROM driver_profiles dp JOIN users u ON u.id = dp.user_id WHERE dp.user_id = $1 AND dp.approval_status = 'approved' AND u.status = 'active'`, [user.id]);
  if (!ok) throw forbidden('The driver network is for drivers FUO has approved');
}

/** Driver network feed (prototype "Network" tab) and broadcast alerts. */
export function networkRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Network'];
  route(app, ctx, { method: 'GET', url: '/v1/network/posts', tags, roles: ['driver', 'admin', 'security'], summary: 'Latest posts from drivers and FUO Safety' },
    async ({ user }) => {
      await approvedDriver(ctx, user);
      return many(ctx.db, `SELECT p.id, p.kind, p.body, p.helpful_count, p.created_at, u.full_name AS author FROM network_posts p JOIN users u ON u.id = p.author_id
      WHERE p.status = 'visible' AND p.created_at > now() - interval '24 hours' ORDER BY p.created_at DESC LIMIT 100`);
    });
  route(app, ctx, { method: 'POST', url: '/v1/network/posts', tags, roles: ['driver', 'admin'], summary: 'Post a warning or news',
    body: z.object({ kind: z.enum(['news', 'danger', 'police', 'help']), body: z.string().trim().min(3).max(500), location: LatLng.optional() }) },
  async ({ user, body }) => {
    await approvedDriver(ctx, user);
    const p = await one(ctx.db, 'INSERT INTO network_posts (author_id, kind, body, location) VALUES ($1,$2,$3,$4::geography) RETURNING id, kind, body, created_at',
      [user.id, body.kind, body.body, body.location ? pointWkt(body.location) : null]);
    await ctx.publish('broadcast', { type: 'network_post', ...p });
    return p;
  });
  route(app, ctx, { method: 'POST', url: '/v1/network/posts/:id/helpful', tags, roles: ['driver'], summary: 'Mark helpful (once per driver)', params: IdParam },
    async ({ user, params }) => {
      await approvedDriver(ctx, user);
      const p = await one(ctx.db, 'SELECT id, helpful_count FROM network_posts WHERE id = $1', [params.id]);
      if (!p) throw notFound('Post');
      // One vote per driver: adding to the set is atomic, so repeated taps (even on several servers) count once.
      const key = `network:helpful:${params.id}`;
      const added = await ctx.redis.sadd(key, user.id);
      await ctx.redis.expire(key, 7 * 86400);
      if (!added) return p;
      return one(ctx.db, 'UPDATE network_posts SET helpful_count = helpful_count + 1 WHERE id = $1 RETURNING id, helpful_count', [params.id]);
    });
  route(app, ctx, { method: 'GET', url: '/v1/alerts', tags, summary: 'Recent FUO alerts for my roles' },
    ({ user }) => {
      // Each person sees the alerts written for them: an alert for the security team is not for riders or drivers.
      const staff = user.roles.includes('admin');
      const audiences = ['all', ...(staff || user.roles.includes('rider') ? ['riders'] : []), ...(staff || user.roles.includes('driver') ? ['drivers'] : []),
        ...(staff || user.roles.includes('security') ? ['security'] : [])];
      return many(ctx.db, `SELECT id, audience, title, body, created_at FROM alerts WHERE created_at > now() - interval '48 hours' AND audience = ANY($1)
        ORDER BY created_at DESC LIMIT 20`, [audiences]);
    });
}
