/**
 * Audit (sec-auth): the email address on a profile is accepted without confirming it (PATCH /v1/me, PUT /v1/me/profile),
 * and POST /v1/auth/otp/request {email} then signs in to whichever account holds that address.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

const profile = (email: string) => ({ firstName: 'Naledi', lastName: 'Khumalo', dateOfBirth: '1994-05-02', gender: 'female', country: 'ZA', email,
  acceptTerms: true, acknowledgePrivacy: true, termsVersion: '2026-12' });

describe('email on the profile', () => {
  it('an address added with only a signed-in session does not become a way to sign in until it is confirmed', async () => {
    const owner = await h.otpLogin('+27825554001', { fullName: 'Account Owner' });
    const smsBefore = h.sms.sent.length;
    const set = await h.call('PATCH', '/v1/me', owner.accessToken, { email: 'second.inbox@example.net' });
    expect(set.status).toBe(200);
    const notices = (await h.db.query('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1', [owner.user.id])).rows[0].n;
    const a = await h.call('POST', '/v1/auth/otp/request', null, { email: 'second.inbox@example.net' });
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode ?? '000000' });
    const stillIn = await h.call('POST', '/v1/auth/refresh', null, { refreshToken: owner.refreshToken });
    console.log(`[audit] email set by session only -> ${set.status}; notices to the owner: ${notices}, SMS to the owner: ${h.sms.sent.length - smsBefore}; emailed-code sign-in -> ${v.status} (same account: ${v.body?.user?.id === owner.user.id}); owner's other session still valid: ${stillIn.status === 200}`);
    expect(v.status).not.toBe(200);
  });

  it('an address parked on one account does not lock out, or capture, the person who really owns it', async () => {
    const first = await h.otpLogin('+27825554002', { fullName: 'First Account' });
    await h.call('PATCH', '/v1/me', first.accessToken, { email: 'real.owner@example.org' });
    const realOwner = await h.otpLogin('+27825554003', { fullName: 'Real Owner' });
    const save = await h.call('PUT', '/v1/me/profile', realOwner.accessToken, profile('real.owner@example.org'));
    const a = await h.call('POST', '/v1/auth/otp/request', null, { email: 'real.owner@example.org' });
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode ?? '000000' });
    console.log(`[audit] real owner saving their own email -> ${save.status} ${save.body?.error?.code ?? ''}; emailed code for that address signs in to: ${v.body?.user?.id === first.user.id ? 'the FIRST account' : v.body?.user?.id === realOwner.user.id ? 'the real owner' : `nobody (${v.status})`}`);
    expect(save.status).toBe(200);
  });
});
