/**
 * Route helper: validates input with zod, enforces sign-in and roles ON THE SERVER,
 * and records every route for the generated OpenAPI document (/docs).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodType } from 'zod';
import { forbidden, unauthorized } from '../lib/errors.js';
import { verifyAccess } from '../lib/tokens.js';
import { checkSignedIn } from '../lib/sessions.js';
import type { AuthUser, Ctx, Role } from '../context.js';
import { seen } from '../modules/location/service.js';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export interface RouteDef<B extends ZodType, Qy extends ZodType, P extends ZodType> {
  method: Method; url: string; summary: string; tags: string[];
  auth?: 'public' | 'user';     // default 'user'
  roles?: Role[];               // any of these roles
  body?: B; query?: Qy; params?: P;
  rateLimit?: { max: number; timeWindow: string };
}
export interface Handler<B extends ZodType, Qy extends ZodType, P extends ZodType> {
  (a: { body: z.infer<B>; query: z.infer<Qy>; params: z.infer<P>; user: AuthUser; req: FastifyRequest; reply: FastifyReply }): Promise<unknown>;
}

export const registry: { method: string; url: string; summary: string; tags: string[]; auth: string; roles?: Role[]; body?: ZodType; query?: ZodType; params?: ZodType }[] = [];

export async function authenticate(ctx: Ctx, req: FastifyRequest): Promise<AuthUser> {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) throw unauthorized();
  let user: AuthUser;
  try {
    user = await verifyAccess(ctx.cfg.JWT_SECRET, h.slice(7));
  } catch {
    throw unauthorized('Your session has expired. Sign in again.');
  }
  // Signed out on this device, or blocked by an admin, since the token was issued.
  return checkSignedIn(ctx, user);
}

export function route<B extends ZodType = ZodType<any>, Qy extends ZodType = ZodType<any>, P extends ZodType = ZodType<any>>(
  app: FastifyInstance, ctx: Ctx, def: RouteDef<B, Qy, P>, handler: Handler<B, Qy, P>) {
  const auth = def.auth ?? 'user';
  registry.push({ method: def.method, url: def.url, summary: def.summary, tags: def.tags, auth, roles: def.roles, body: def.body, query: def.query, params: def.params });
  app.route({
    method: def.method,
    url: def.url,
    config: def.rateLimit ? { rateLimit: def.rateLimit } : undefined,
    handler: async (req, reply) => {
      let user = null as unknown as AuthUser;
      if (auth === 'user') {
        user = await authenticate(ctx, req);
        if (def.roles && !def.roles.some((r) => user.roles.includes(r))) throw forbidden();
        // A request from a driver's app shows it is still running: a parked, online driver stays matchable.
        if (user.roles.includes('driver')) await seen(ctx, user.id).catch(() => {});
      }
      const body = def.body ? def.body.parse(req.body ?? {}) : (req.body as any);
      const query = def.query ? def.query.parse(req.query ?? {}) : (req.query as any);
      const params = def.params ? def.params.parse(req.params ?? {}) : (req.params as any);
      const out = await handler({ body, query, params, user, req, reply });
      if (out === undefined) return reply.code(204).send();
      return out;
    },
  });
}

/** Build an OpenAPI 3.1 document from the registry. */
export function openApiDoc() {
  const paths: Record<string, any> = {};
  const js = (s?: ZodType) => (s ? z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) : undefined);
  for (const r of registry) {
    const p = r.url.replace(/:(\w+)/g, '{$1}');
    paths[p] ??= {};
    const params: any[] = [];
    const ps = js(r.params) as any, qs = js(r.query) as any;
    for (const [n, s] of Object.entries(ps?.properties ?? {})) params.push({ name: n, in: 'path', required: true, schema: s });
    for (const [n, s] of Object.entries(qs?.properties ?? {})) params.push({ name: n, in: 'query', required: (qs.required ?? []).includes(n), schema: s });
    paths[p][r.method.toLowerCase()] = {
      summary: r.summary, tags: r.tags,
      description: r.auth === 'public' ? 'No sign-in needed.' : `Requires sign-in${r.roles ? `; role: ${r.roles.join(' or ')}` : ''}.`,
      security: r.auth === 'public' ? [] : [{ bearer: [] }],
      parameters: params,
      requestBody: r.body ? { required: true, content: { 'application/json': { schema: js(r.body) } } } : undefined,
      responses: { 200: { description: 'OK' }, 400: { description: 'Invalid input' }, 401: { description: 'Not signed in' }, 403: { description: 'Wrong role' } },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'FUO Rides API', version: '0.1.0', description: 'Rider, driver, safety, payments, admin and corporate API. All money is in cents (ZAR).' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    paths,
  };
}

// Shared schemas
export const LatLng = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
export const Phone = z.string().transform((s) => s.replace(/[\s()-]/g, '')).transform((s) => (s.startsWith('0') ? '+27' + s.slice(1) : s))
  .pipe(z.string().regex(/^\+[1-9][0-9]{7,14}$/, 'Phone number must be like 082 555 0101 or +27825550101'));
export const IdParam = z.object({ id: z.string().uuid() });
