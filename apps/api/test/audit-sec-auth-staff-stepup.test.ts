/**
 * Audit (sec-auth): staff sign-in and the admin step-up code.
 * Each test states what the design promises:
 *  - db/migrations/002_identity.sql: "Staff passwords (Argon2id). Riders and drivers sign in with phone OTP."
 *  - src/lib/stepup.ts: step-up protects sensitive admin actions with a code "to the admin's own phone",
 *    so a signed-in session alone is not enough.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

const ADMIN_PHONE = '+27100000001';   // admin@fuo.test in the seed

describe('staff accounts', () => {
  it('an admin account cannot be opened with an SMS code alone (no password)', async () => {
    const a = await h.call('POST', '/v1/auth/otp/request', null, { phone: ADMIN_PHONE });
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode });
    const adminCall = v.status === 200 ? await h.call('GET', '/v1/admin/users', v.body.accessToken) : null;
    console.log(`[audit] SMS-code sign-in on the admin's phone: verify ${v.status}, roles ${JSON.stringify(v.body?.roles)}, GET /v1/admin/users -> ${adminCall?.status}`);
    expect(v.status === 200 && (v.body.roles ?? []).includes('admin')).toBe(false);
  });

  it('an admin account cannot be opened with an emailed code alone (no password)', async () => {
    const a = await h.call('POST', '/v1/auth/otp/request', null, { email: 'admin@fuo.test' });
    const v = await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode ?? '000000' });
    console.log(`[audit] emailed-code sign-in for admin@fuo.test: verify ${v.status}, roles ${JSON.stringify(v.body?.roles)}`);
    expect(v.status === 200 && (v.body.roles ?? []).includes('admin')).toBe(false);
  });
});

describe('admin step-up', () => {
  it('granting the admin role to another account needs a step-up code', async () => {
    const admin = await h.staffLogin('admin@fuo.test');
    const other = await h.otpLogin('+27825558001', { fullName: 'Second Account' });
    const g = await h.call('POST', `/v1/admin/users/${other.user.id}/roles`, admin.accessToken, { role: 'admin', grant: true });
    // The other account now refreshes and approves sensitive actions with codes sent to ITS OWN phone.
    const fresh = await h.call('POST', '/v1/auth/refresh', null, { refreshToken: other.refreshToken });
    const su = g.status === 200 ? await h.call('POST', '/v1/admin/step-up', fresh.body.accessToken, { action: 'payout' }) : null;
    console.log(`[audit] role grant without step-up header -> ${g.status}; new admin's roles ${JSON.stringify(fresh.body?.roles)}; its step-up start -> ${su?.status}, SMS to ${h.sms.sent.at(-1)?.to}`);
    expect(g.status).toBe(403);
  });

  it('a signed-in session cannot move the step-up code to a different phone by itself', async () => {
    const admin = await h.staffLogin('admin@fuo.test');
    const NEW = '+27825558002';
    const req = await h.call('POST', '/v1/me/phone', admin.accessToken, { phone: NEW });
    const conf = await h.call('POST', '/v1/me/phone/verify', admin.accessToken, { challengeId: req.body.challengeId, code: req.body.devCode });
    const su = await h.call('POST', '/v1/admin/step-up', admin.accessToken, { action: 'refund' });
    const to = h.sms.sent.at(-1)?.to;
    console.log(`[audit] phone change with only the session + a code sent to the NEW number -> ${conf.status}; next step-up start -> ${su.status}, code sent to ${to}`);
    expect(to).not.toBe(NEW);
  });
});
