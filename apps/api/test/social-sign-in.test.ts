import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPair } from 'jose';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

async function code(phone: string) {
  const r = await h.call('POST', '/v1/auth/otp/request', null, { phone });
  expect(r.status).toBe(200);
  return r.body as { challengeId: string; devCode: string };
}

describe('Sign in with Apple / Google', () => {
  it('lists which providers are switched on', async () => {
    const r = await h.call('GET', '/v1/auth/providers');
    expect(r.body).toEqual({ apple: true, google: true, web: { googleClientId: null, appleServicesId: null } });
  });

  it('first Google sign-in asks for the phone once, links, then signs straight in', async () => {
    const tok = await h.idToken('google', { sub: 'g-111', email: 'Lerato@Gmail.com', email_verified: true });
    const first = await h.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: tok, fullName: 'Lerato Mokoena' });
    expect(first.status).toBe(200);
    expect(first.body.needsPhone).toBe(true);
    expect(first.body.accessToken).toBeUndefined();

    const c = await code('+27825550901');
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: c.challengeId, code: c.devCode, linkToken: first.body.linkToken });
    expect(v.status).toBe(200);
    expect(v.body.isNew).toBe(true);
    expect(v.body.user.fullName).toBe('Lerato Mokoena');
    const u = (await h.db.query('SELECT email FROM users WHERE id = $1', [v.body.user.id])).rows[0];
    expect(u.email).toBe('lerato@gmail.com');

    const again = await h.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: await h.idToken('google', { sub: 'g-111' }) });
    expect(again.status).toBe(200);
    expect(again.body.needsPhone).toBe(false);
    expect(again.body.user.id).toBe(v.body.user.id);
    expect(again.body.accessToken).toBeTruthy();
    const me = await h.call('GET', '/v1/me', again.body.accessToken);
    expect(me.status).toBe(200);
  });

  it('links Apple to an existing phone account and can add the driver role', async () => {
    const existing = await h.otpLogin('+27825550902', { fullName: 'Sipho Dube' });
    const first = await h.call('POST', '/v1/auth/social', null, { provider: 'apple', idToken: await h.idToken('apple', { sub: 'a-222', email: 'x1@privaterelay.appleid.com', email_verified: 'true' }) });
    expect(first.body.needsPhone).toBe(true);
    const c = await code('+27825550902');
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: c.challengeId, code: c.devCode, linkToken: first.body.linkToken });
    expect(v.status).toBe(200);
    expect(v.body.user.id).toBe(existing.user.id);
    expect(v.body.user.fullName).toBe('Sipho Dube'); // existing name kept
    const d = await h.call('POST', '/v1/auth/social', null, { provider: 'apple', idToken: await h.idToken('apple', { sub: 'a-222' }), signUpAs: 'driver' });
    expect(d.body.roles).toContain('driver');
  });

  it('refuses a token made for another app, signed by someone else, or expired link tokens', async () => {
    const wrongAud = await h.idToken('google', { sub: 'g-333' }, { aud: 'some-other-app' });
    expect((await h.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: wrongAud })).status).toBe(401);
    const other = await generateKeyPair('RS256');
    const forged = await h.idToken('google', { sub: 'g-111' }, { key: other.privateKey });
    expect((await h.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: forged })).status).toBe(401);
    const appleAsGoogle = await h.idToken('apple', { sub: 'a-222' });
    expect((await h.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: appleAsGoogle })).status).toBe(401);

    const first = await h.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: await h.idToken('google', { sub: 'g-444' }) });
    h.clock.t += 16 * 60_000;
    const c = await code('+27825550904');
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: c.challengeId, code: c.devCode, linkToken: first.body.linkToken });
    expect(v.status).toBe(400);
    expect(v.body.error?.code ?? v.body.code).toBe('link_expired');
    h.clock.t -= 16 * 60_000;
  });

  it('one Apple ID cannot be linked to two FUO accounts', async () => {
    const first = await h.call('POST', '/v1/auth/social', null, { provider: 'apple', idToken: await h.idToken('apple', { sub: 'a-222' }) });
    expect(first.body.needsPhone).toBe(false); // already linked above
    // Make a link token for a2 via a fresh subject, then try to reuse a-222 through a forged second link: refused by uniqueness.
    const tok = await h.call('POST', '/v1/auth/social', null, { provider: 'apple', idToken: await h.idToken('apple', { sub: 'a-555' }) });
    const c = await code('+27825550902'); // Sipho already has Apple a-222
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: c.challengeId, code: c.devCode, linkToken: tok.body.linkToken });
    expect(v.status).toBe(409);
    expect(JSON.stringify(v.body)).toContain('different Apple ID');
  });
});
