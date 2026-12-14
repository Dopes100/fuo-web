import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam, LatLng } from '../../http/route.js';
import { one, many } from '../../db/pool.js';
import { pointWkt } from '../../lib/geo.js';
import { notFound } from '../../lib/errors.js';

/** Driver network feed (prototype "Network" tab) and broadcast alerts. */
export function networkRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Network'];
  route(app, ctx, { method: 'GET', url: '/v1/network/posts', tags, roles: ['driver', 'admin', 'security'], summary: 'Latest posts from drivers and FUO Safety' },
    () => many(ctx.db, `SELECT p.id, p.kind, p.body, p.helpful_count, p.created_at, u.full_name AS author FROM network_posts p JOIN users u ON u.id = p.author_id
      WHERE p.status = 'visible' AND p.created_at > now() - interval '24 hours' ORDER BY p.created_at DESC LIMIT 100`));
  route(app, ctx, { method: 'POST', url: '/v1/network/posts', tags, roles: ['driver', 'admin'], summary: 'Post a warning or news',
    body: z.object({ kind: z.enum(['news', 'danger', 'police', 'help']), body: z.string().trim().min(3).max(500), location: LatLng.optional() }) },
  async ({ user, body }) => {
    const p = await one(ctx.db, 'INSERT INTO network_posts (author_id, kind, body, location) VALUES ($1,$2,$3,$4::geography) RETURNING id, kind, body, created_at',
      [user.id, body.kind, body.body, body.location ? pointWkt(body.location) : null]);
    await ctx.publish('broadcast', { type: 'network_post', ...p });
    return p;
  });
  route(app, ctx, { method: 'POST', url: '/v1/network/posts/:id/helpful', tags, roles: ['driver'], summary: 'Mark helpful', params: IdParam },
    async ({ params }) => {
      const p = await one(ctx.db, 'UPDATE network_posts SET helpful_count = helpful_count + 1 WHERE id = $1 RETURNING id, helpful_count', [params.id]);
      if (!p) throw notFound('Post');
      return p;
    });
  route(app, ctx, { method: 'GET', url: '/v1/alerts', tags, summary: 'Recent FUO alerts' },
    () => many(ctx.db, `SELECT id, audience, title, body, created_at FROM alerts WHERE created_at > now() - interval '48 hours' ORDER BY created_at DESC LIMIT 20`));
}
