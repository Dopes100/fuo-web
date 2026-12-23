import './env.js';
import { Redis } from 'ioredis';
import pino from 'pino';
import { createRequire } from 'node:module';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { createGateway } from './providers/payments.js';
import { createSms } from './providers/sms.js';
import { createEmail } from './providers/email.js';
import { createRouter } from './providers/routing.js';
import { createStorage } from './providers/storage.js';
import { createPush, createWhatsApp, createCalls } from './providers/messaging.js';
import { createFlights, createKyc, createPayouts } from './providers/services.js';
import { createAi } from './providers/ai.js';
import { createIdVerifier } from './providers/identity.js';
import { backgroundTick } from './jobs.js';
import { routeWatchTick } from './modules/trips/routelock.js';
import { buildApp } from './app.js';
import type { Ctx } from './context.js';
import { sweep } from './modules/dispatch/service.js';
import { deliverQueued } from './modules/notifications/worker.js';
import { sendEmails } from './modules/email/outbox.js';
import { rehydrate } from './modules/location/service.js';
import { flushDemand } from './modules/hotspots/service.js';
import { migrate } from './db/migrate.js';

const cfg = loadConfig();
// Pretty logs in development when pino-pretty is installed (it is not in the Docker image, which logs JSON).
const hasPretty = (() => { try { createRequire(import.meta.url).resolve('pino-pretty'); return true; } catch { return false; } })();
const log = pino({ level: cfg.NODE_ENV === 'production' ? 'info' : 'debug', transport: cfg.NODE_ENV === 'development' && hasPretty ? { target: 'pino-pretty' } : undefined });
const db = createPool(cfg.DATABASE_URL);
const redis = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: 3 });

const ctx: Ctx = {
  cfg, db, redis, log,
  publish: async (channel, event) => { await redis.publish(channel, JSON.stringify(event)); },
  gateway: createGateway(cfg),
  sms: createSms(cfg, (m) => log.info(m)),
  email: createEmail(cfg),
  router: createRouter(cfg),
  storage: createStorage(cfg),
  push: createPush(cfg, (m) => log.info(m)),
  whatsapp: createWhatsApp(cfg),
  calls: createCalls(cfg),
  flights: createFlights(cfg),
  kyc: createKyc(cfg),
  payouts: createPayouts(cfg),
  ai: createAi(cfg),
  idp: createIdVerifier(cfg),
  now: () => new Date(),
};

async function main() {
  if (process.env.MIGRATE_ON_START === 'true') await migrate(db, { log: (m) => log.info(m) });
  const n = await rehydrate(ctx, cfg.LOCATION_STALE_S);
  log.info(`restored ${n} online drivers into Redis`);
  const app = await buildApp(ctx, { logger: false });

  // Background jobs. Safe to run on several instances (row locks + SKIP LOCKED).
  let busy = false;
  const dispatchLoop = setInterval(async () => {
    if (busy) return; busy = true;
    try { await sweep(ctx); } catch (e) { log.error(e, 'dispatch sweep failed'); } finally { busy = false; }
  }, 2000);
  let sending = false;   // the outbox rows are locked while sent; this only saves an overlapping tick on the same server
  const notifyLoop = setInterval(() => {
    if (!sending) { sending = true; deliverQueued(ctx).catch((e) => log.error(e, 'notifications failed')).finally(() => { sending = false; }); }
    flushDemand(ctx).catch((e) => log.error(e, 'demand flush failed'));   // heat-map counts from Redis into Postgres
  }, 3000);
  let mailing = false;   // as above: a slow email service never has two runs on one server
  const emailLoop = setInterval(() => {
    if (mailing) return; mailing = true;
    sendEmails(ctx).catch((e) => log.error(e, 'emails failed')).finally(() => { mailing = false; });
  }, 3000);
  // Every minute: flight updates, unpaid split fares, data retention (POPIA). Safe on several instances (advisory lock).
  // Route lock deadlines (20 s answer, silent phones) must not wait for the 60 s jobs loop.
  const routeLoop = setInterval(() => routeWatchTick(ctx).catch((e) => log.error(e, 'route watch failed')), 5000);
  const jobsLoop = setInterval(() => backgroundTick(ctx).catch((e) => log.error(e, 'background jobs failed')), 60000);

  await app.listen({ port: cfg.PORT, host: cfg.HOST });
  log.info(`FUO API on http://localhost:${cfg.PORT}  ·  docs at /docs  ·  payments=${ctx.gateway.name} sms=${ctx.sms.name} email=${ctx.email?.name ?? 'outbox'} routing=${ctx.router.name} storage=${ctx.storage.name} push=${ctx.push.name} calls=${ctx.calls.name} flights=${ctx.flights.name} kyc=${ctx.kyc.name} payouts=${ctx.payouts.name} ai=${ctx.ai.name}`);

  const stop = async () => {
    clearInterval(dispatchLoop); clearInterval(notifyLoop); clearInterval(emailLoop); clearInterval(jobsLoop); clearInterval(routeLoop);
    await app.close(); await db.end(); redis.disconnect(); process.exit(0);
  };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch((e) => { log.error(e); process.exit(1); });
