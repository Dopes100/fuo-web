import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { seed } from '../src/db/seed.js';
import { buildApp } from '../src/app.js';
import { MockGateway } from '../src/providers/payments.js';
import { ConsoleSms } from '../src/providers/sms.js';
import { StraightLineRouter } from '../src/providers/routing.js';
import { LocalStorage } from '../src/providers/storage.js';
import { ConsolePush, ConsoleCalls } from '../src/providers/messaging.js';
import { MockFlights, MockKyc, ManualPayouts } from '../src/providers/services.js';
import { RulesAi } from '../src/providers/ai.js';
import { OidcVerifier } from '../src/providers/identity.js';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Ctx } from '../src/context.js';
import data from '../../../db/seed/prototype-data.json' with { type: 'json' };

export const STAFF_PASSWORD = 'Test#Pass-1234';
export const place = (k: string) => { const p = data.places.find((x: any) => x.key === k)!; return { lat: p.lat, lng: p.lng, address: p.name }; };
export const driverSeed = (k: string) => data.drivers.find((x: any) => x.key === k)!;
export const hotspot = (k: string) => data.hotspots.find((x: any) => x.key === k)!;

export async function setup(opts: { launchOffer?: boolean; riderVerification?: boolean } = {}) {
  const cfg = loadConfig({
    NODE_ENV: 'test', OTP_DEV_ECHO: true, RATE_LIMIT_PER_MIN: 100000, MAX_DISPATCH_ATTEMPTS: 3, OFFER_TIMEOUT_S: 15,
    DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://fuo:fuo@localhost:5432/fuo_test',
    REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15',
  });
  const db = createPool(cfg.DATABASE_URL);
  await migrate(db, { reset: true });
  await seed(db, { staffPassword: STAFF_PASSWORD });
  // Most suites check the standard 20% / 80% split, so the launch offer for new drivers is off unless a suite turns it on
  // (test/launch-offer.test.ts does, through the admin endpoint).
  if (!opts.launchOffer) await db.query(`UPDATE platform_settings SET value = jsonb_set(value, '{active}', 'false') WHERE key = 'launch_offer'`);
  // New riders must complete their profile and verify their identity before booking. Older suites sign up riders with
  // the phone code only, so the gate is off unless a suite turns it on (test/rider-verification.test.ts does).
  if (!opts.riderVerification) await db.query(`UPDATE platform_settings SET value = jsonb_set(value, '{required}', 'false') WHERE key = 'rider_verification'`);
  const redis = new Redis(cfg.REDIS_URL);
  await redis.flushdb();
  const clock = { t: Date.now() };
  const events: { channel: string; event: any }[] = [];
  const sms = new ConsoleSms(() => {});
  const push = new ConsolePush();
  const calls = new ConsoleCalls();
  const storage = new LocalStorage(mkdtempSync(path.join(tmpdir(), 'fuo-uploads-')), 'http://localhost:8080', cfg.JWT_SECRET);
  // Stand-ins for Apple's and Google's signing keys, so ID tokens can be made and checked offline.
  const idKeys = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(idKeys.publicKey)), kid: 'test', alg: 'RS256' };
  const localKeys = createLocalJWKSet({ keys: [jwk] });
  const idp = new OidcVerifier({ apple: ['co.fuo.app'], google: ['fuo-google-client'] }, { apple: localKeys, google: localKeys });
  const idToken = (provider: 'apple' | 'google', claims: Record<string, unknown>, opts: { aud?: string; key?: any } = {}) =>
    new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(provider === 'apple' ? 'https://appleid.apple.com' : 'https://accounts.google.com')
      .setAudience(opts.aud ?? (provider === 'apple' ? 'co.fuo.app' : 'fuo-google-client'))
      .setIssuedAt().setExpirationTime('5m').sign(opts.key ?? idKeys.privateKey);
  const ctx: Ctx = {
    cfg, db, redis, sms, email: null, gateway: new MockGateway(), router: new StraightLineRouter(),
    storage, push, whatsapp: null, calls, flights: new MockFlights(() => new Date(clock.t)), kyc: new MockKyc(), payouts: new ManualPayouts(), ai: new RulesAi(), idp,
    log: { info: () => {}, warn: () => {}, error: (...a: any[]) => console.error(...a) },
    publish: async (channel, event) => { events.push({ channel, event }); await redis.publish(channel, JSON.stringify(event)); },
    now: () => new Date(clock.t),
  };
  const app = await buildApp(ctx);

  async function call(method: string, url: string, token?: string | null, body?: unknown, extraHeaders: Record<string, string> = {}) {
    const r = await app.inject({ method: method as any, url, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders }, payload: body as any });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  }
  async function otpLogin(phone: string, extra: Record<string, unknown> = {}) {
    const a = await call('POST', '/v1/auth/otp/request', null, { phone });
    if (a.status !== 200) throw new Error(`otp request ${a.status} ${JSON.stringify(a.body)}`);
    const v = await call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode, ...extra });
    if (v.status !== 200) throw new Error(`otp verify ${v.status} ${JSON.stringify(v.body)}`);
    return v.body as { accessToken: string; refreshToken: string; user: { id: string }; roles: string[]; isNew: boolean };
  }
  async function staffLogin(email: string) {
    const r = await call('POST', '/v1/auth/password/login', null, { email, password: STAFF_PASSWORD });
    if (r.status !== 200) throw new Error(`staff login ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { accessToken: string; refreshToken: string };
  }
  const close = async () => { await app.close(); await redis.quit(); await db.end(); };
  /** Admin step-up: ask for a code, verify it, return the header for the next sensitive call. */
  async function stepUp(token: string, action: string) {
    const a = await call('POST', '/v1/admin/step-up', token, { action });
    if (a.status !== 200) throw new Error(`step-up ${a.status} ${JSON.stringify(a.body)}`);
    const v = await call('POST', '/v1/admin/step-up/verify', token, { challengeId: a.body.challengeId, code: a.body.devCode });
    if (v.status !== 200) throw new Error(`step-up verify ${v.status} ${JSON.stringify(v.body)}`);
    return { 'x-fuo-step-up': v.body.stepUpToken as string };
  }
  return { app, ctx, db, redis, clock, events, idToken, sms, push, calls, storage, call, otpLogin, staffLogin, stepUp, close };
}
export type T = Awaited<ReturnType<typeof setup>>;
