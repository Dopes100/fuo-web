/**
 * Rider registration, identity verification and FUO Women eligibility (all enforced on the server).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { reasonsToSkip } from '../src/modules/dispatch/eligibility.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};

function saId(dob: string, gender: 'female' | 'male', serial = 321) {
  const base = dob.slice(2).replace(/-/g, '') + String((gender === 'male' ? 5000 : 0) + serial).padStart(4, '0') + '08';
  for (let c = 0; c <= 9; c++) {
    const n = base + c;
    let sum = 0;
    for (let i = 0; i < 13; i++) { let d = Number(n[12 - i]); if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; } sum += d; }
    if (sum % 10 === 0) return n;
  }
  throw new Error('unreachable');
}
async function upload(token: string, purpose: string) {
  const bytes = Buffer.from('fake-image-bytes');
  const r = await t.call('POST', '/v1/uploads', token, { purpose, contentType: 'image/jpeg', sizeBytes: bytes.length });
  const url = new URL(r.body.upload.url);
  await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'image/jpeg' }, payload: bytes });
  return r.body.key as string;
}
const profile = (over: Record<string, unknown> = {}) => ({
  firstName: 'Thandi', lastName: 'Nkosi', dateOfBirth: '1995-06-14', gender: 'female', country: 'ZA', email: `thandi${Math.random().toString(36).slice(2, 7)}@example.com`,
  acceptTerms: true, acknowledgePrivacy: true, termsVersion: 'draft-2026', ...over,
});
const quote = (k: string, extra: Record<string, unknown> = {}) =>
  t.call('POST', '/v1/quotes', tok[k], { rideClass: 'economy', stops: [place('sandton'), place('melrose')], ...extra });
async function newRider(k: string, phone: string) {
  const r = await t.otpLogin(phone);
  tok[k] = r.accessToken; ids[k] = r.user.id;
  await t.call('POST', '/v1/me/payment-methods', tok[k], { token: `tok_${k}`, brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2031 });
}
async function verify(k: string, dob: string, gender: 'female' | 'male', serial: number) {
  const s = await t.call('POST', '/v1/me/verification/session', tok[k]);
  const doc = await upload(tok[k], 'id_document'), selfie = await upload(tok[k], 'selfie');
  return t.call('POST', '/v1/me/verification', tok[k], { idType: 'sa_id', idNumber: saId(dob, gender, serial), documentKey: doc, selfieKey: selfie, sessionId: s.body.sessionId });
}

beforeAll(async () => {
  t = await setup({ riderVerification: true });
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  tok.analyst = (await t.staffLogin('analyst@fuo.test')).accessToken;
  for (const k of ['d2', 'd9']) { const r = await t.otpLogin(driverSeed(k).phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
});
afterAll(async () => { await t?.close(); });

describe('registration: "Tell us about yourself" comes first', () => {
  it('a new account starts as profile_incomplete and cannot even get prices', async () => {
    await newRider('thandi', '+27825557001');
    const me = await t.call('GET', '/v1/me', tok.thandi);
    expect(me.body).toMatchObject({ accountState: 'profile_incomplete', canBook: false, identity: { verified: false, badge: false } });
    const q = await quote('thandi');
    expect(q.status).toBe(403);
    expect(q.body.error).toMatchObject({ code: 'profile_incomplete' });
    expect((await t.call('POST', '/v1/quotes/all', tok.thandi, { stops: [place('sandton'), place('melrose')] })).body.error.code).toBe('profile_incomplete');
  });

  it('checks the minimum age, a self-description, consents and that the email is not another account\'s', async () => {
    const young = await t.call('PUT', '/v1/me/profile', tok.thandi, profile({ dateOfBirth: '2012-02-01' }));
    expect(young.body.error.code).toBe('age');
    expect((await t.call('PUT', '/v1/me/profile', tok.thandi, profile({ gender: 'self_describe' }))).body.error.code).toBe('gender_description');
    expect((await t.call('PUT', '/v1/me/profile', tok.thandi, profile({ acceptTerms: false }))).status).toBe(400);
    // Never merged with another account because the email matches.
    expect((await t.call('PUT', '/v1/me/profile', tok.thandi, profile({ email: 'amahle@example.com' }))).body.error.code).toBe('email_in_use');
    const ok = await t.call('PUT', '/v1/me/profile', tok.thandi, profile({ middleName: 'Lwazi', email: 'thandi@example.com' }));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ accountState: 'identity_unverified', canBook: false,
      profile: { firstName: 'Thandi', middleName: 'Lwazi', lastName: 'Nkosi', dateOfBirth: '1995-06-14', gender: 'female', country: 'ZA' } });
    const consents = (await t.call('GET', '/v1/me/consents', tok.thandi)).body.map((c: any) => c.kind).sort();
    expect(consents).toEqual(['privacy', 'terms']);
    expect((await t.call('GET', '/v1/me', tok.thandi)).body.full_name).toBe('Thandi Lwazi Nkosi');
  });

  it('after the profile, gender changes go through a confidential review, not the edit form', async () => {
    expect((await t.call('PATCH', '/v1/me', tok.thandi, { gender: 'male' })).body.error.code).toBe('gender_change_support');
    expect((await t.call('PUT', '/v1/me/profile', tok.thandi, profile({ email: 'thandi@example.com', gender: 'male' }))).body.error.code).toBe('gender_change_support');
  });
});

describe('progressive verification: explore freely, verify before the first ride', () => {
  let quoteId = '';
  it('an unverified rider compares fares, but booking asks for identity verification and keeps the quote', async () => {
    const q = await quote('thandi');
    expect(q.status).toBe(200);
    quoteId = q.body.quoteId;
    const b = await t.call('POST', '/v1/trips', tok.thandi, { quoteId });
    expect(b.status).toBe(403);
    expect(b.body.error).toMatchObject({ code: 'identity_required', details: { accountState: 'identity_unverified' } });
    expect((await t.db.query('SELECT used_at FROM quotes WHERE id = $1', [quoteId])).rows[0].used_at).toBeNull();
  });

  it('"Do this later" closes the session and returns the rider to exploring', async () => {
    const s = await t.call('POST', '/v1/me/verification/session', tok.thandi);
    expect(s.body).toMatchObject({ mode: 'capture', liveness: 'simulated', testMode: true, steps: ['selfie', 'id_number', 'id_document'] });
    expect((await t.call('GET', '/v1/me/account', tok.thandi)).body.accountState).toBe('verification_in_progress');
    await t.call('DELETE', '/v1/me/verification/session', tok.thandi);
    expect((await t.call('GET', '/v1/me/account', tok.thandi)).body.accountState).toBe('identity_unverified');
  });

  it('live selfie + ID passes; liveness is recorded as simulated; photos are deleted after the decision', async () => {
    const r = await verify('thandi', '1995-06-14', 'female', 401);
    expect(r.body.status).toBe('passed');
    const acct = (await t.call('GET', '/v1/me/account', tok.thandi)).body;
    expect(acct).toMatchObject({ accountState: 'identity_verified', canBook: true, identity: { verified: true, badge: true }, women: { eligible: true } });
    const live = (await t.db.query(`SELECT liveness, status FROM verification_sessions WHERE user_id = $1 AND status <> 'expired'`, [ids.thandi])).rows[0];
    expect(live).toEqual({ liveness: 'simulated', status: 'passed' });
    const check = (await t.db.query(`SELECT result FROM verification_checks WHERE user_id = $1 AND kind = 'liveness'`, [ids.thandi])).rows[0];
    expect(check.result.simulated).toBe(true);
    const doc = (await t.db.query('SELECT document_key, selfie_key, media_deleted_at FROM identity_documents WHERE user_id = $1', [ids.thandi])).rows[0];
    expect(doc.document_key).toBeNull(); expect(doc.selfie_key).toBeNull(); expect(doc.media_deleted_at).not.toBeNull();
    const ups = (await t.db.query(`SELECT DISTINCT status FROM uploads WHERE owner_id = $1 AND purpose IN ('id_document','selfie')`, [ids.thandi])).rows;
    expect(ups).toEqual([{ status: 'deleted' }]);
  });

  it('the preserved booking goes through once verified (an expired price is refused, then refreshed)', async () => {
    t.clock.t += 5 * 60_000;
    expect((await t.call('POST', '/v1/trips', tok.thandi, { quoteId })).body.error.code).toBe('quote_expired');
    t.clock.t -= 5 * 60_000;
    const q = await quote('thandi');
    const b = await t.call('POST', '/v1/trips', tok.thandi, { quoteId: q.body.quoteId });
    expect(b.status).toBe(200);
    await t.call('POST', `/v1/trips/${b.body.id}/cancel`, tok.thandi, { reason: 'test' });
  });

  it('a date of birth that differs from the profile goes to a person, and booking waits', async () => {
    await newRider('sipho', '+27825557002');
    await t.call('PUT', '/v1/me/profile', tok.sipho, profile({ firstName: 'Sipho', gender: 'male', dateOfBirth: '1990-01-01' }));
    const r = await verify('sipho', '1991-01-01', 'male', 402);
    expect(r.body.status).toBe('review');
    expect((await t.call('GET', '/v1/me/account', tok.sipho)).body.accountState).toBe('pending_manual_review');
    const q = await quote('sipho');
    expect((await t.call('POST', '/v1/trips', tok.sipho, { quoteId: q.body.quoteId })).body.error.code).toBe('verification_pending');
    const item = (await t.call('GET', '/v1/admin/verifications', tok.admin)).body.find((x: any) => x.user_id === ids.sipho);
    expect(item.reason).toBe('date_of_birth_mismatch');
    expect((await t.call('POST', `/v1/admin/verifications/${item.id}/decide`, tok.admin, { approve: false, note: 'Date of birth does not match' })).body.status).toBe('failed');
    expect((await t.call('GET', '/v1/me/account', tok.sipho)).body.accountState).toBe('identity_unverified');
  });

  it('assisted verification opens one Support request', async () => {
    const a = await t.call('POST', '/v1/me/verification/assisted', tok.sipho, { reason: 'no_camera' });
    expect(a.body.ticketRef).toMatch(/^S-/);
    expect((await t.call('POST', '/v1/me/verification/assisted', tok.sipho, { reason: 'no_camera' })).body.ticketRef).toBe(a.body.ticketRef);
    expect((await t.call('GET', '/v1/me/verification', tok.sipho)).body.assistedTicket).toBe(a.body.ticketRef);
  });

  it('the same ID number on a second account goes to review and pauses promotions', async () => {
    await newRider('copy', '+27825557003');
    await t.call('PUT', '/v1/me/profile', tok.copy, profile({ firstName: 'Copy' }));
    const r = await verify('copy', '1995-06-14', 'female', 401);
    expect(r.body.status).toBe('review');
    expect((await t.db.query('SELECT promo_hold FROM users WHERE id = $1', [ids.copy])).rows[0].promo_hold).toBe(true);
  });
});

describe('risk-based re-verification', () => {
  it('changing the legal name of a verified rider asks for verification again', async () => {
    await t.call('PUT', '/v1/me/profile', tok.thandi, profile({ email: 'thandi@example.com', lastName: 'Dlamini' }));
    const a = (await t.call('GET', '/v1/me/account', tok.thandi)).body;
    expect(a).toMatchObject({ accountState: 'reverification_required', canBook: false, women: { eligible: false } });
    const q = await quote('thandi');
    expect((await t.call('POST', '/v1/trips', tok.thandi, { quoteId: q.body.quoteId })).body.error.code).toBe('reverification_required');
    // Verify again (same ID, same person) and booking is open again.
    await t.call('PUT', '/v1/me/profile', tok.thandi, profile({ email: 'thandi@example.com' }));
    expect((await verify('thandi', '1995-06-14', 'female', 401)).body.status).toBe('passed');
    expect((await t.call('GET', '/v1/me/account', tok.thandi)).body.accountState).toBe('identity_verified');
  });

  it('staff can ask for re-verification; analysts cannot', async () => {
    expect((await t.call('POST', `/v1/admin/users/${ids.thandi}/reverify`, tok.analyst, { reason: 'test' })).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/users/${ids.thandi}/reverify`, tok.admin, { reason: 'Reported account sharing' })).body.identityStatus).toBe('reverify_required');
    expect((await verify('thandi', '1995-06-14', 'female', 401)).body.status).toBe('passed');
  });

  it('a new phone number signs out other devices and asks a verified rider to verify again', async () => {
    const other = await t.otpLogin('+27825557001');
    const c = await t.call('POST', '/v1/me/phone', tok.thandi, { phone: '+27825557009' });
    expect((await t.call('POST', '/v1/me/phone/verify', tok.thandi, { challengeId: c.body.challengeId, code: '000000' })).body.error.code).toBe('otp_wrong');
    const v = await t.call('POST', '/v1/me/phone/verify', tok.thandi, { challengeId: c.body.challengeId, code: c.body.devCode });
    expect(v.body).toEqual({ phone: '+27825557009', reverificationRequired: true });
    expect((await t.call('POST', '/v1/auth/refresh', null, { refreshToken: other.refreshToken })).status).toBe(401);
    expect((await t.call('GET', '/v1/me/account', tok.thandi)).body.accountState).toBe('reverification_required');
    expect((await verify('thandi', '1995-06-14', 'female', 401)).body.status).toBe('passed');
  });
});

describe('FUO Women', () => {
  it('a verified man cannot book it by changing the request; he can ask for a confidential review', async () => {
    await newRider('bongani', '+27825557004');
    await t.call('PUT', '/v1/me/profile', tok.bongani, profile({ firstName: 'Bongani', gender: 'male', dateOfBirth: '1988-03-03' }));
    expect((await verify('bongani', '1988-03-03', 'male', 403)).body.status).toBe('passed');
    expect((await t.call('GET', '/v1/me/account', tok.bongani)).body.women).toMatchObject({ eligible: false, reason: 'women_only' });
    const q = await quote('bongani', { options: { womenOnly: true } });
    expect((await t.call('POST', '/v1/trips', tok.bongani, { quoteId: q.body.quoteId })).body.error.code).toBe('women_only');
  });

  it('a gender correction is reviewed confidentially by staff (not by the person themself)', async () => {
    const r = await t.call('POST', '/v1/me/women-review', tok.bongani, { kind: 'gender_correction', requestedGender: 'female', note: 'My documents were updated' });
    expect(r.body.status).toBe('open');
    expect((await t.call('POST', '/v1/me/women-review', tok.bongani, { kind: 'appeal' })).body.error.code).toBe('review_open');
    expect((await t.call('GET', '/v1/me/account', tok.bongani)).body.women).toMatchObject({ eligible: false, reason: 'under_review' });
    const q = await quote('bongani', { options: { womenOnly: true } });
    expect((await t.call('POST', '/v1/trips', tok.bongani, { quoteId: q.body.quoteId })).body.error.code).toBe('women_under_review');
    expect((await t.call('GET', '/v1/admin/women-reviews', tok.analyst)).status).toBe(403);
    const item = (await t.call('GET', '/v1/admin/women-reviews', tok.admin)).body.find((x: any) => x.user_id === ids.bongani);
    // Staff see no ID numbers, dates of birth or photos in this queue.
    expect(Object.keys(item)).not.toEqual(expect.arrayContaining(['date_of_birth']));
    expect(JSON.stringify(item)).not.toMatch(/selfie|document_key|number/);
    expect((await t.call('POST', `/v1/admin/women-reviews/${item.id}/decide`, tok.admin, { approve: true, note: 'Updated ID seen' })).body.status).toBe('approved');
    expect((await t.call('GET', '/v1/me/account', tok.bongani)).body.women.eligible).toBe(true);
  });

  it('is offered only in markets where it is switched on', async () => {
    await t.db.query(`UPDATE platform_settings SET value = '[]' WHERE key = 'women_service_countries'`);
    expect((await t.call('GET', '/v1/me/account', tok.thandi)).body.women).toMatchObject({ eligible: false, available: false, reason: 'market' });
    const q = await quote('thandi', { options: { womenOnly: true } });
    expect((await t.call('POST', '/v1/trips', tok.thandi, { quoteId: q.body.quoteId })).body.error.code).toBe('women_unavailable');
    await t.db.query(`UPDATE platform_settings SET value = '["ZA"]' WHERE key = 'women_service_countries'`);
  });

  it('dispatch skips women drivers whose gender was not verified', () => {
    const base: any = { driverId: 'x', rideClass: 'economy', online: true, locationAgeS: 1, distanceM: 100, userStatus: 'active', approvalStatus: 'approved', docsOk: true, busy: false,
      seats: 4, gender: 'female', womenRidersOnly: false, avoidRedZonesAtNight: false, wheelchair: false, childSeat: false, pets: false };
    const need: any = { rideClass: 'economy', pax: 1, riderGender: 'female', womenOnly: true, declined: [], isNight: false, pickupZone: 'green', options: {} };
    const L = { maxLocationAgeS: 60, radiusM: 8000 };
    expect(reasonsToSkip({ ...base, genderVerified: false }, need, L)).toContain('rider_wants_woman_driver');
    expect(reasonsToSkip({ ...base, genderVerified: true }, need, L)).toEqual([]);
  });
});

describe('what the driver sees about the rider', () => {
  it('first name, photo, rating, completed rides and the badge only', async () => {
    await t.call('POST', '/v1/driver/online', tok.d2, place('sandton'));
    const q = await quote('thandi', { options: { womenOnly: true } });
    const b = await t.call('POST', '/v1/trips', tok.thandi, { quoteId: q.body.quoteId });
    expect(b.status).toBe(200);
    const o = await t.call('GET', '/v1/driver/offer', tok.d2);
    expect(o.body.rider).toEqual({ firstName: 'Thandi', photoUrl: null, rating: null, completedRides: 0, identityVerified: true });
    const pushed = t.events.filter((e) => e.event.type === 'offer' && e.event.tripId === b.body.id).at(-1)!.event;
    expect(pushed.rider).toMatchObject({ firstName: 'Thandi', identityVerified: true });
    const text = JSON.stringify([o.body, pushed]);
    for (const secret of ['1995-06-14', saId('1995-06-14', 'female', 401), 'Nkosi', 'thandi@example.com', '+2782555', 'gender', 'date_of_birth', 'selfie'])
      expect(text).not.toContain(secret);
    await t.db.query(`UPDATE trip_offers SET expires_at = $2::timestamptz + interval '15 seconds' WHERE id = $1`, [o.body.id, new Date(t.clock.t)]);
    expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.d2)).status).toBe(200);
    const trip = (await t.call('GET', `/v1/trips/${b.body.id}`, tok.d2)).body;
    expect(trip.rider).toEqual({ name: 'Thandi', photoUrl: null, rating: null, completedRides: 0, identityVerified: true });
    await t.call('POST', `/v1/trips/${b.body.id}/cancel`, tok.thandi, { reason: 'test' });
    await t.call('POST', '/v1/driver/offline', tok.d2);
  });
});

describe('new-device sign-in', () => {
  it('Apple/Google on an unknown app install needs the SMS code; the known install does not', async () => {
    const install = 'install-aaaaaaaaaaaaaaaa';
    const first = await t.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: await t.idToken('google', { sub: 'g-new-device' }) });
    const c = (await t.call('POST', '/v1/auth/otp/request', null, { phone: '+27825557004' })).body;
    const v = await t.call('POST', '/v1/auth/otp/verify', null, { challengeId: c.challengeId, code: c.devCode, linkToken: first.body.linkToken, device: { platform: 'ios', installId: install } });
    expect(v.status).toBe(200);
    const known = await t.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: await t.idToken('google', { sub: 'g-new-device' }), device: { platform: 'ios', installId: install } });
    expect(known.body).toMatchObject({ needsPhone: false });
    expect(known.body.accessToken).toBeTruthy();
    const stranger = await t.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: await t.idToken('google', { sub: 'g-new-device' }), device: { platform: 'android', installId: 'install-bbbbbbbbbbbbbbbb' } });
    expect(stranger.body).toMatchObject({ needsCode: true, reason: 'new_device', phoneHint: '•••004' });
    expect(stranger.body.accessToken).toBeUndefined();
    // No install id at all is treated as a new device too.
    await t.redis.flushdb();   // the SMS code limit (3 per number per 10 minutes) was reached above
    expect((await t.call('POST', '/v1/auth/social', null, { provider: 'google', idToken: await t.idToken('google', { sub: 'g-new-device' }) })).body.needsCode).toBe(true);
    const ok = await t.call('POST', '/v1/auth/otp/verify', null, { challengeId: stranger.body.challengeId, code: stranger.body.devCode, device: { platform: 'android', label: 'Pixel', installId: 'install-bbbbbbbbbbbbbbbb' } });
    expect(ok.status).toBe(200);
    const notes = (await t.db.query(`SELECT template FROM notifications WHERE user_id = $1`, [ids.bongani])).rows.map((r) => r.template);
    expect(notes).toContain('new_device');
  });
});
