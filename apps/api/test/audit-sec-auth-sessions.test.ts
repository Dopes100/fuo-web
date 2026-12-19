/**
 * Audit (sec-auth): what a session can still do after sign-out, a ban, or a role removal.
 * src/modules/admin/routes.ts says of a ban: "Activate, suspend or ban an account (signs them out)".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

const nextMessage = (ws: any, want: (m: any) => boolean, ms = 1500) => new Promise<any>((resolve) => {
  const t = setTimeout(() => { ws.off('message', on); resolve(null); }, ms);
  const on = (raw: Buffer) => { let m: any; try { m = JSON.parse(raw.toString()); } catch { return; } if (want(m)) { clearTimeout(t); ws.off('message', on); resolve(m); } };
  ws.on('message', on);
});

describe('sessions', () => {
  it('after "Sign out this device" the access token stops working', async () => {
    const u = await h.otpLogin('+27825559001', { fullName: 'Sign Out' });
    expect((await h.call('POST', '/v1/auth/logout', u.accessToken)).status).toBe(204);
    const me = await h.call('GET', '/v1/me', u.accessToken);
    console.log(`[audit] GET /v1/me with the access token after sign-out -> ${me.status}`);
    expect(me.status).toBe(401);
  });

  it('after an admin bans an account, its access token stops working', async () => {
    const admin = await h.staffLogin('admin@fuo.test');
    const u = await h.otpLogin('+27825559002', { fullName: 'Banned Person' });
    const ban = await h.call('POST', `/v1/admin/users/${u.user.id}/status`, admin.accessToken, { status: 'banned', reason: 'audit test: safety report' });
    expect(ban.status).toBe(200);
    const me = await h.call('GET', '/v1/me', u.accessToken);
    console.log(`[audit] GET /v1/me with the banned account's access token -> ${me.status} (account status in body: ${me.body?.status})`);
    expect(me.status).not.toBe(200);
  });

  it('a banned phone number cannot come straight back as a new, active account', async () => {
    const admin = await h.staffLogin('admin@fuo.test');
    const PHONE = '+27825559003';
    const u = await h.otpLogin(PHONE, { fullName: 'Banned Again' });
    await h.call('POST', `/v1/admin/users/${u.user.id}/status`, admin.accessToken, { status: 'banned', reason: 'audit test: safety report' });
    // Signing in again is refused, as intended.
    const a = await h.call('POST', '/v1/auth/otp/request', null, { phone: PHONE });
    const blocked = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode });
    expect(blocked.status).toBe(403);
    // But the token issued before the ban still deletes the account, which frees the number.
    const del = await h.call('DELETE', '/v1/me', u.accessToken);
    const b = await h.call('POST', '/v1/auth/otp/request', null, { phone: PHONE });
    const again = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: b.body.challengeId, code: b.body.devCode });
    console.log(`[audit] banned account: DELETE /v1/me -> ${del.status}; sign-in with the same number afterwards -> ${again.status}, isNew ${again.body?.isNew}, status ${again.body?.user?.status}`);
    expect(again.status === 200 && again.body.user.status === 'active').toBe(false);
  });

  it('a live connection is closed (or stops receiving) once the account is banned and loses its staff role', async () => {
    const admin = await h.staffLogin('admin@fuo.test');
    const op = await h.staffLogin('control@fuo.test');
    const opId = (await h.db.query(`SELECT id FROM users WHERE email = 'control@fuo.test'`)).rows[0].id;
    // A real connection on a free local port; it is closed with the app in afterAll.
    const addr = await h.app.listen({ port: 0, host: '127.0.0.1' });
    const ws = new WebSocket(addr.replace('http', 'ws') + '/v1/ws');
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    const ready = nextMessage(ws, (m) => m.type === 'ready');
    ws.send(JSON.stringify({ type: 'auth', token: op.accessToken }));
    expect((await ready)?.type).toBe('ready');
    await h.call('POST', `/v1/admin/users/${opId}/roles`, admin.accessToken, { role: 'security', grant: false });
    await h.call('POST', `/v1/admin/users/${opId}/status`, admin.accessToken, { status: 'banned', reason: 'audit test: left the company' });
    const got = nextMessage(ws, (m) => m.type === 'audit_probe');
    await h.ctx.publish('control-room', { type: 'audit_probe', note: 'control-room event after the operator was removed' });
    const m = await got;
    console.log(`[audit] control-room event delivered to the removed operator's open connection: ${m ? 'YES' : 'no'}`);
    ws.terminate();
    expect(m).toBeNull();
  });

  it('a refresh whose answer was lost can be retried without signing the device out', async () => {
    const u = await h.otpLogin('+27825559004', { fullName: 'Weak Signal' });
    const first = await h.call('POST', '/v1/auth/refresh', null, { refreshToken: u.refreshToken });   // reaches the server; the answer never reaches the phone
    expect(first.status).toBe(200);
    const retry = await h.call('POST', '/v1/auth/refresh', null, { refreshToken: u.refreshToken });   // the phone tries again with what it has
    const newer = await h.call('POST', '/v1/auth/refresh', null, { refreshToken: first.body.refreshToken });
    console.log(`[audit] retry of the same refresh a moment later -> ${retry.status}; the token from the lost answer -> ${newer.status}`);
    expect(retry.status).toBe(200);
  });
});
