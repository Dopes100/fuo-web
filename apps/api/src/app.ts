import Fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { Redis } from 'ioredis';
import { ZodError } from 'zod';
import type { WebSocket } from 'ws';
import type { Ctx, AuthUser } from './context.js';
import { ch } from './context.js';
import { AppError } from './lib/errors.js';
import { verifyAccess } from './lib/tokens.js';
import { checkSignedIn, SIGNED_OUT_CHANNEL } from './lib/sessions.js';
import { openApiDoc, registry } from './http/route.js';
import { authRoutes } from './modules/auth/routes.js';
import { userRoutes } from './modules/users/routes.js';
import { tripRoutes } from './modules/trips/routes.js';
import { driverRoutes } from './modules/drivers/routes.js';
import { onboardingRoutes } from './modules/onboarding/routes.js';
import { safetyRoutes } from './modules/safety/routes.js';
import { adminRoutes } from './modules/admin/routes.js';
import { pricingAdminRoutes } from './modules/pricing/admin.js';
import { escortRoutes } from './modules/escort/routes.js';
import { networkRoutes } from './modules/admin/network.js';
import { corporateRoutes } from './modules/corporate/routes.js';
import { ingest, seen } from './modules/location/service.js';
import { uploadRoutes } from './modules/uploads/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { identityRoutes } from './modules/identity/routes.js';
import { tripExtraRoutes } from './modules/trips/extrasRoutes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { webhookRoutes } from './modules/payments/webhooks.js';
import { vehicleLibraryRoutes } from './modules/vehiclelib/routes.js';
import { prelaunchRoutes } from './modules/prelaunch/routes.js';
import { websiteRoutes } from './modules/website/routes.js';
import { getawayRoutes } from './modules/getaway/routes.js';
import { favouriteRoutes } from './modules/favourites/routes.js';
import { rewardRoutes } from './modules/rewards/routes.js';
import { emailRoutes } from './modules/email/routes.js';
import { metricsText } from './lib/metrics.js';
import { LOGO_PNG } from './lib/brand.js';

export async function buildApp(ctx: Ctx, opts: { logger?: boolean | object } = {}): Promise<FastifyInstance> {
  // req.ip comes from X-Forwarded-For only when TRUST_PROXY names the proxy that sets it (default: never).
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: ctx.cfg.TRUST_PROXY, bodyLimit: 256 * 1024 });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: ctx.cfg.CORS_ORIGINS === '*' ? true : ctx.cfg.CORS_ORIGINS.split(','), methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] });
  // Limits count per signed-in user (a verified token), or per IP address when signed out.
  await app.register(rateLimit, { global: true, max: ctx.cfg.RATE_LIMIT_PER_MIN, timeWindow: '1 minute', redis: ctx.redis, nameSpace: 'rl-http:',
    keyGenerator: async (req) => {
      const h = req.headers.authorization;
      if (h?.startsWith('Bearer ')) { try { return `u:${(await verifyAccess(ctx.cfg.JWT_SECRET, h.slice(7))).id}`; } catch { /* fall through */ } }
      return `ip:${req.ip}`;
    } });
  // Messages on the live connection are small (sign-in, ping, GPS). Anything bigger is refused unread (close code 1009).
  // A refused connection is already closing with its code, so it is not cut off here.
  await app.register(websocket, { options: { maxPayload: 16 * 1024 },
    errorHandler: (err, socket) => { ctx.log.warn({ err: err.message }, 'websocket error'); if (socket.readyState === socket.OPEN) socket.close(1011); } });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    if (err instanceof ZodError) return reply.code(400).send({ error: { code: 'invalid_input', message: 'Some fields are missing or wrong', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    if (err.code === 'illegal_transition') return reply.code(409).send({ error: { code: err.code, message: err.message } });
    if (err.code === '23505') return reply.code(409).send({ error: { code: 'conflict', message: 'This already exists or is already in progress' } });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: { code: err.code ?? 'bad_request', message: err.message } });
    req.log.error(err);
    ctx.log.error({ err: err.message, stack: err.stack, url: req.url }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'server_error', message: 'Something went wrong. Please try again.' } });
  });

  registry.length = 0;
  authRoutes(app, ctx);
  userRoutes(app, ctx);
  tripRoutes(app, ctx);
  driverRoutes(app, ctx);
  onboardingRoutes(app, ctx);
  safetyRoutes(app, ctx);
  adminRoutes(app, ctx);
  pricingAdminRoutes(app, ctx);
  escortRoutes(app, ctx);
  networkRoutes(app, ctx);
  corporateRoutes(app, ctx);
  uploadRoutes(app, ctx);
  supportRoutes(app, ctx);
  identityRoutes(app, ctx);
  tripExtraRoutes(app, ctx);
  paymentRoutes(app, ctx);
  webhookRoutes(app, ctx);
  getawayRoutes(app, ctx);
  favouriteRoutes(app, ctx);
  rewardRoutes(app, ctx);
  vehicleLibraryRoutes(app, ctx);
  prelaunchRoutes(app, ctx);
  websiteRoutes(app, ctx);
  emailRoutes(app, ctx);

  // Prometheus metrics. Off unless METRICS_TOKEN is set; scrape with "Authorization: Bearer <token>".
  app.get('/metrics', async (req, reply) => {
    const tok = ctx.cfg.METRICS_TOKEN;
    if (!tok || req.headers.authorization !== `Bearer ${tok}`) return reply.code(404).send();
    reply.header('content-type', 'text/plain; version=0.0.4');
    return metricsText(ctx);
  });

  // The FUO logo for emails (email apps do not show SVG). Public, cached for a day, and allowed to show on webmail sites.
  app.get('/brand/fuo-logo.png', async (_req, reply) => reply.type('image/png').headers({ 'cache-control': 'public, max-age=86400', 'cross-origin-resource-policy': 'cross-origin' }).send(LOGO_PNG));

  app.get('/health', async () => {
    const db = await ctx.db.query('SELECT 1').then(() => true).catch(() => false);
    const redis = await ctx.redis.ping().then((r) => r === 'PONG').catch(() => false);
    return { ok: db && redis, db, redis, providers: { payments: ctx.gateway.name, sms: ctx.sms.name, email: ctx.email?.name ?? 'outbox', routing: ctx.router.name, storage: ctx.storage.name, push: ctx.push.name, whatsapp: ctx.whatsapp?.name ?? 'none', calls: ctx.calls.name, flights: ctx.flights.name, kyc: ctx.kyc.name, payouts: ctx.payouts.name, ai: ctx.ai.name } };
  });

  await app.register(swagger, { mode: 'static', specification: { document: openApiDoc() as any } });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  // ---- Real-time WebSocket ----------------------------------------------------------
  // Connect to /v1/ws, then send {"type":"auth","token":"<access token>"} within 5 s.
  // Server -> client: trip_status, offer, driver_location, message, payment, tip, incident, alert ...
  // Driver -> server: {"type":"location","lat":..,"lng":..,"heading":..,"speedKmh":..}
  const sub = new Redis(ctx.cfg.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: null });
  await sub.connect();
  const sockets = new Map<string, Set<WebSocket>>();
  const signedIn = new Map<WebSocket, AuthUser>();
  // A device signed out, or an admin blocked the account or removed a role: its open connections are closed at once.
  const signedOut = (msg: string) => {
    let e: { userId?: string; family?: string; active?: boolean; roles?: string[] };
    try { e = JSON.parse(msg); } catch { return; }
    const ended = [...signedIn].filter(([, u]) => u.id === e.userId &&
      (e.family ? (u.fam ?? u.sid) === e.family : !e.active || u.roles.some((r) => !e.roles?.includes(r))));
    for (const [s] of ended) s.close(4401, 'signed out');
  };
  sub.on('message', (channel, msg) => {
    if (channel === SIGNED_OUT_CHANNEL) return signedOut(msg);
    for (const s of sockets.get(channel) ?? []) if (s.readyState === 1) s.send(msg);
  });
  await sub.subscribe(SIGNED_OUT_CHANNEL);
  const join = async (c: string, s: WebSocket) => { if (!sockets.has(c)) { sockets.set(c, new Set()); await sub.subscribe(c); } sockets.get(c)!.add(s); };
  const leave = async (c: string, s: WebSocket) => { const set = sockets.get(c); if (!set) return; set.delete(s); if (!set.size) { sockets.delete(c); await sub.unsubscribe(c); } };

  app.get('/v1/ws', { websocket: true }, (socket) => {
    let user: AuthUser | null = null;
    let alive: ReturnType<typeof setInterval> | undefined;
    const joined: string[] = [];
    const t = setTimeout(() => { if (!user) socket.close(4401, 'auth timeout'); }, 5000);
    socket.on('message', async (raw: Buffer) => {
      let m: any;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (!user) {
        if (m.type !== 'auth') return socket.close(4401, 'auth first');
        try { user = await checkSignedIn(ctx, await verifyAccess(ctx.cfg.JWT_SECRET, String(m.token))); } catch { return socket.close(4401, 'bad token'); }
        if (socket.readyState !== 1) return;
        clearTimeout(t);
        signedIn.set(socket, user);
        const chans = [ch.user(user.id), 'broadcast', ...(user.roles.some((r) => r === 'security' || r === 'admin') ? [ch.controlRoom] : [])];
        for (const c of chans) { await join(c, socket); joined.push(c); }
        if (user.roles.includes('driver') && socket.readyState === 1 && !alive) {
          // A parked phone sends no GPS fix (it waits for 20 m of movement). The phone answers these pings by itself
          // while the app is open, which tells dispatch the driver is still there and still free.
          const id = user.id;
          alive = setInterval(() => { if (socket.readyState === 1) socket.ping(); }, 20_000);
          socket.on('pong', () => void seen(ctx, id).catch(() => {}));
        }
        return socket.send(JSON.stringify({ type: 'ready', channels: joined.length }));
      }
      if (user.roles.includes('driver')) void seen(ctx, user.id).catch(() => {});
      if (m.type === 'ping') return socket.send(JSON.stringify({ type: 'pong' }));
      if (m.type === 'location' && user.roles.includes('driver') && Number.isFinite(m.lat) && Number.isFinite(m.lng)) {
        await ingest(ctx, user.id, { lat: m.lat, lng: m.lng, heading: m.heading, speedKmh: m.speedKmh, accuracyM: typeof m.accuracyM === 'number' ? m.accuracyM : undefined }).catch((e) => ctx.log.warn(e.message));
      }
    });
    socket.on('close', () => { clearTimeout(t); clearInterval(alive); signedIn.delete(socket); for (const c of joined) void leave(c, socket); });
  });
  app.addHook('onClose', async () => { await sub.quit().catch(() => {}); });

  return app;
}
