/**
 * Audit (sec-auth): "Delete my account" (POPIA).
 * src/modules/identity/service.ts deleteMyAccount(): "Personal details are removed and sessions ended. Trip, payment and
 * incident records are kept without the person's name and contact details".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

describe('delete my account', () => {
  it('removes the person\'s contact details everywhere, and lets them come back with Google later', async () => {
    const PHONE = '+27825551001', EMAIL = 'leaving.person@example.com';
    // Sign up with Google + phone, apply to drive, ask for an emailed sign-in code once.
    const first = await h.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: await h.idToken('google', { sub: 'g-leaving', email: EMAIL, email_verified: true }), fullName: 'Leaving Person' });
    const a = await h.call('POST', '/v1/auth/otp/request', null, { phone: PHONE });
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode, linkToken: first.body.linkToken });
    expect(v.status).toBe(200);
    const id = v.body.user.id as string;
    await h.call('POST', '/v1/me/drive', v.body.accessToken);
    const fresh = await h.call('POST', '/v1/auth/refresh', null, { refreshToken: v.body.refreshToken });
    const patch = await h.call('PATCH', '/v1/driver/application', fresh.body.accessToken, { dateOfBirth: '1990-04-12', country: 'ZA', city: 'Soweto' });
    expect(patch.status).toBe(200);
    await h.call('POST', '/v1/auth/otp/request', null, { email: EMAIL });

    expect((await h.call('DELETE', '/v1/me', fresh.body.accessToken)).body).toEqual({ deleted: true });

    const one = async (sql: string, p: unknown[]) => (await h.db.query(sql, p)).rows[0];
    const left = {
      googleLink: (await one('SELECT count(*)::int AS n FROM user_identities WHERE user_id = $1', [id])).n,
      googleLinkEmail: (await one('SELECT email FROM user_identities WHERE user_id = $1', [id]))?.email ?? null,
      emailsQueuedToAddress: (await one('SELECT count(*)::int AS n FROM email_outbox WHERE to_email = $1', [EMAIL])).n,
      driverDateOfBirth: (await one('SELECT date_of_birth FROM driver_profiles WHERE user_id = $1', [id]))?.date_of_birth ?? null,
      driverCity: (await one('SELECT city FROM driver_profiles WHERE user_id = $1', [id]))?.city ?? null,
      sessionsWithIp: (await one('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND (ip IS NOT NULL OR user_agent IS NOT NULL)', [id])).n,
    };
    const back = await h.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: await h.idToken('google', { sub: 'g-leaving', email: EMAIL, email_verified: true }) });
    console.log(`[audit] left after DELETE /v1/me: ${JSON.stringify(left)}`);
    console.log(`[audit] the same person signing in with Google again -> ${back.status} ${back.body?.error?.code ?? `needsPhone=${back.body?.needsPhone}`}`);
    expect(left.googleLink).toBe(0);
    expect(left.emailsQueuedToAddress).toBe(0);
    expect(left.driverDateOfBirth).toBeNull();
    expect(back.status).toBe(200);
  });
});
