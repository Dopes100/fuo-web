/** Onboarding: email sign-in codes, a rider applying to drive on the same account, and the 5-stage driver application. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t.close(); });

async function upload(token: string, purpose: string, contentType = 'image/jpeg', bytes = Buffer.from('fake-image-bytes')) {
  const r = await t.call('POST', '/v1/uploads', token, { purpose, contentType, sizeBytes: bytes.length });
  expect(r.status).toBe(200);
  const url = new URL(r.body.upload.url);
  const put = await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': contentType }, payload: bytes });
  expect(put.statusCode).toBe(200);
  return r.body.key as string;
}

describe('sign-in code by email', () => {
  it('signs in to the account that owns the email', async () => {
    const r = await t.otpLogin('+27825550801', { fullName: 'Naledi Khumalo' });
    await t.call('PATCH', '/v1/me', r.accessToken, { email: 'naledi@example.com' });
    // An address signs in only after its owner presses the button in the email sent to it.
    const link = new URL((await t.call('POST', '/v1/me/email/verification', r.accessToken)).body.devUrl);
    expect((await t.app.inject({ method: 'POST', url: link.pathname + link.search })).statusCode).toBe(303);
    const a = await t.call('POST', '/v1/auth/otp/request', null, { email: 'Naledi@Example.com' });
    expect(a.status).toBe(200);
    expect(a.body.sentTo).toBe('email');
    const mail = (await t.db.query(`SELECT subject FROM email_outbox WHERE to_email = 'naledi@example.com' ORDER BY created_at DESC LIMIT 1`)).rows[0];
    expect(mail.subject).toContain(a.body.devCode);
    const v = await t.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: a.body.devCode });
    expect(v.status).toBe(200);
    expect(v.body.user.id).toBe(r.user.id);
    expect(v.body.isNew).toBe(false);
  });

  it('an unknown email gets the same answer, but no code works and no account is made', async () => {
    const before = Number((await t.db.query('SELECT count(*) n FROM users')).rows[0].n);
    const a = await t.call('POST', '/v1/auth/otp/request', null, { email: 'nobody@example.com' });
    expect(a.status).toBe(200);
    expect(a.body.challengeId).toBeTruthy();
    expect(a.body.devCode).toBeUndefined();
    const v = await t.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code: '123456' });
    expect(v.status).toBe(400);
    expect(Number((await t.db.query('SELECT count(*) n FROM users')).rows[0].n)).toBe(before);
  });
});

describe('a rider applies to drive on the same account', () => {
  let tok = '', refresh = '', uid = '';
  it('adds the driver role without a second account', async () => {
    const r = await t.otpLogin('+27825550802', { fullName: 'Bongani Zulu' });
    tok = r.accessToken; refresh = r.refreshToken; uid = r.user.id;
    expect(r.roles).toEqual(['rider']);
    expect((await t.call('GET', '/v1/driver/application', tok)).status).toBe(403);
    const d = await t.call('POST', '/v1/me/drive', tok);
    expect(d.body.refreshTokens).toBe(true);
    const nt = await t.call('POST', '/v1/auth/refresh', null, { refreshToken: refresh });
    expect(nt.body.roles).toEqual(['driver', 'rider']);
    tok = nt.body.accessToken;
    expect(Number((await t.db.query(`SELECT count(*) n FROM users WHERE phone = '+27825550802'`)).rows[0].n)).toBe(1);
  });

  it('saves progress stage by stage and shows what is missing', async () => {
    const a = await t.call('GET', '/v1/driver/application', tok);
    expect(a.body.stages.map((s: any) => s.done)).toEqual([false, false, false, false]);
    expect(a.body.readyToSubmit).toBe(false);
    expect((await t.call('POST', '/v1/driver/application/submit', tok)).body.error.code).toBe('application_incomplete');
    expect((await t.call('PATCH', '/v1/driver/application', tok, { dateOfBirth: '2010-01-01' })).body.error.code).toBe('too_young');

    await t.call('PATCH', '/v1/me', tok, { email: 'bongani@example.com' });
    const p = await t.call('PATCH', '/v1/driver/application', tok, { dateOfBirth: '1990-06-15', country: 'ZA', city: 'Johannesburg' });
    expect(p.body.stages[0]).toMatchObject({ key: 'personal', done: true });

    for (const kind of ['id_document', 'licence', 'pdp']) {
      expect((await t.call('POST', '/v1/driver/documents', tok, { kind, storageKey: await upload(tok, 'driver_document') })).status).toBe(200);
    }
    expect((await t.call('PUT', '/v1/me/photo', tok, { key: await upload(tok, 'profile_photo') })).status).toBe(200);
    let s = await t.call('GET', '/v1/driver/application', tok);
    expect(s.body.stages[1]).toMatchObject({ key: 'documents', done: true });

    expect((await t.call('PUT', '/v1/driver/vehicle', tok, { rideClass: 'economy', makeModel: 'Toyota Corolla', colour: 'silver', plate: 'BZ 12 GP', year: 2020, seats: 4 })).status).toBe(200);
    for (const kind of ['vehicle_registration', 'insurance', 'roadworthy']) await t.call('POST', '/v1/driver/documents', tok, { kind, storageKey: await upload(tok, 'driver_document') });
    await t.call('PATCH', '/v1/driver/application', tok, { vehicleOwnership: 'own' });
    s = await t.call('GET', '/v1/driver/application', tok);
    expect(s.body.stages[2]).toMatchObject({ key: 'vehicle', done: true });

    const bk = await t.call('PUT', '/v1/driver/bank-account', tok, { accountHolder: 'B Zulu', bankName: 'Capitec', branchCode: '470010', accountType: 'savings', accountNumber: '1234567890' });
    expect(bk.status).toBe(200);
    s = await t.call('PATCH', '/v1/driver/application', tok, { payoutMethod: 'bank_weekly' });
    // A driver cannot go online without the bank confirmation letter, so the application asks for it too.
    expect(s.body.stages[3]).toMatchObject({ key: 'payment', done: false, missing: ['bank_confirmation'] });
    expect(s.body.readyToSubmit).toBe(false);
    expect((await t.call('POST', '/v1/driver/documents', tok, { kind: 'bank_confirmation', storageKey: await upload(tok, 'driver_document') })).status).toBe(200);
    s = await t.call('GET', '/v1/driver/application', tok);
    expect(s.body.stages.filter((x: any) => !x.done)).toEqual([]);
    expect(s.body.readyToSubmit).toBe(true);
  });

  it('submitting sends it for review; the driver still cannot go online until FUO approves', async () => {
    const r = await t.call('POST', '/v1/driver/application/submit', tok);
    expect(r.status).toBe(200);
    expect(r.body.submittedAt).toBeTruthy();
    expect(r.body.approvalStatus).toBe('pending');
    expect(t.events.some((e) => e.event.type === 'driver_application' && e.event.driverId === uid)).toBe(true);
    const on = await t.call('POST', '/v1/driver/online', tok, { lat: -26.1, lng: 28.05 });
    expect(on.status).toBe(400);
    expect(JSON.stringify(on.body)).toContain('awaiting_fuo_approval');
    expect((await t.call('PATCH', '/v1/driver/application', tok, { city: 'Durban' })).body.error.code).toBe('already_submitted');
    // Still a rider on the same account.
    expect((await t.call('GET', '/v1/me', tok)).body.roles).toEqual(['driver', 'rider']);
  });
});

describe('Google/Apple new users get name and email to prefill sign-up', () => {
  it('returns the verified email, never merges by email', async () => {
    const tokn = await t.idToken('google', { sub: 'g-new-1', email: 'bongani@example.com', email_verified: true });
    const r = await t.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: tokn, fullName: 'Bongani Z' });
    // Same email as an existing account, but still asks for phone ownership first.
    expect(r.body.needsPhone).toBe(true);
    expect(r.body.profile).toEqual({ fullName: 'Bongani Z', email: 'bongani@example.com' });
  });
});
