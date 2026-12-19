/**
 * Audit (sec-auth): per-IP limits must count the real client, not a value the client types into X-Forwarded-For.
 * src/app.ts builds Fastify with trustProxy: true, so req.ip is taken from the header as sent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

const phone = (n: number) => `+2782556${String(1000 + n)}`;

describe('per-IP limits and X-Forwarded-For', () => {
  it('baseline: one client is stopped after 20 sign-in codes in an hour (passes)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) statuses.push((await h.call('POST', '/v1/auth/otp/request', null, { phone: phone(i) })).status);
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
  });

  it('the same client is still stopped when it adds its own X-Forwarded-For header', async () => {
    // The baseline above already used this client's 20 codes for the hour.
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++)
      statuses.push((await h.call('POST', '/v1/auth/otp/request', null, { phone: phone(100 + i) }, { 'x-forwarded-for': `203.0.113.${i + 1}` })).status);
    const sent = h.sms.sent.length;
    console.log(`[audit] 10 more code requests with a made-up X-Forwarded-For each: statuses ${statuses.join(',')}; SMS sent so far ${sent}`);
    expect(statuses.every((s) => s === 429)).toBe(true);
  });

  it('staff sign-in: the 10-per-minute limit holds when X-Forwarded-For changes on every request', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++)
      statuses.push((await h.call('POST', '/v1/auth/password/login', null, { email: 'nobody@fuo.test', password: 'wrong-password' }, { 'x-forwarded-for': `198.51.100.${i + 1}` })).status);
    console.log(`[audit] 14 staff sign-in attempts, new X-Forwarded-For each time: statuses ${statuses.join(',')}`);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(4);
  });

  it('the address written to the audit log is the real one, not the header', async () => {
    await h.call('POST', '/v1/auth/password/login', null, { email: 'admin@fuo.test', password: 'wrong-password' }, { 'x-forwarded-for': '192.0.2.77' });
    const row = (await h.db.query(`SELECT host(ip) AS ip FROM audit_log WHERE action = 'auth.password_failed' ORDER BY id DESC LIMIT 1`)).rows[0];
    console.log(`[audit] audit_log.ip for a failed staff sign-in sent with X-Forwarded-For: 192.0.2.77 -> ${row?.ip}`);
    expect(row?.ip).not.toBe('192.0.2.77');
  });
});
