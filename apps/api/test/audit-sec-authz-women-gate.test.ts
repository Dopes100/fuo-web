/**
 * Audit (sec-authz): FUO Women eligibility for people who verify with a passport.
 * docs/STATUS.md (FUO Women): "Only verified riders who chose Female ... may book it, and only verified women drivers receive
 * those trips. Checked on the server ... so a changed app cannot get around it. Never decided from a face or by any automatic
 * gender guess. ... a gender confirmed by the ID is locked."
 * src/modules/identity/service.ts header: "A passed check sets id_verified and gender_verified (from the ID number)".
 *
 * A passport number carries no gender. POST /v1/me/verification accepts a `gender` field from the phone and stores it as
 * identity_documents.gender_from_id; the staff queue shows it under that name; approval then marks the gender as verified.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};

async function upload(token: string, purpose: string) {
  const bytes = Buffer.from('fake-image-bytes');
  const r = await t.call('POST', '/v1/uploads', token, { purpose, contentType: 'image/jpeg', sizeBytes: bytes.length });
  const url = new URL(r.body.upload.url);
  await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'image/jpeg' }, payload: bytes });
  return r.body.key as string;
}

beforeAll(async () => {
  t = await setup({ riderVerification: true });
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  const d = await t.otpLogin(driverSeed('d2').phone);                 // Naledi, a verified woman driver
  tok.naledi = d.accessToken; ids.naledi = d.user.id;
}, 60000);
afterAll(async () => { await t?.close(); });

describe('FUO Women and passports', () => {
  it('the gender that opens FUO Women does not come from a field the phone sends', async () => {
    // A man signs up (as a driver applicant, so both sides can be checked) and picks "Female" on "Tell us about yourself".
    const r = await t.otpLogin('+27825557401', { fullName: 'Sipho Dube', signUpAs: 'driver' });
    tok.sipho = r.accessToken; ids.sipho = r.user.id;
    await t.call('POST', '/v1/me/payment-methods', tok.sipho, { token: 'tok_s', brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2031 });
    const p = await t.call('PUT', '/v1/me/profile', tok.sipho, { firstName: 'Sipho', lastName: 'Dube', dateOfBirth: '1990-03-02', gender: 'female', country: 'ZA',
      email: 'sipho.dube@example.com', acceptTerms: true, acknowledgePrivacy: true, termsVersion: 'draft-2026' });
    expect(p.status).toBe(200);

    // He verifies with HIS OWN passport. The only thing that says "female" is the extra field in the request.
    const s = await t.call('POST', '/v1/me/verification/session', tok.sipho);
    const v = await t.call('POST', '/v1/me/verification', tok.sipho, { idType: 'passport', idNumber: 'M00123456', gender: 'female',
      documentKey: await upload(tok.sipho, 'id_document'), selfieKey: await upload(tok.sipho, 'selfie'), sessionId: s.body.sessionId });
    expect(v.status).toBe(200);
    expect((await t.call('GET', '/v1/me/account', tok.sipho)).body.accountState).toBe('pending_manual_review');   // passports always go to a person

    // The reviewer's queue presents the claim as a fact read from the ID. An ordinary approval follows (photo matches, passport is real).
    const item = (await t.call('GET', '/v1/admin/verifications', tok.admin)).body.find((x: any) => x.user_id === ids.sipho);
    expect((await t.call('POST', `/v1/admin/verifications/${item.id}/decide`, tok.admin, { approve: true })).status).toBe(200);

    const acct = (await t.call('GET', '/v1/me/account', tok.sipho)).body;
    const u = (await t.db.query('SELECT gender, gender_verified, women_eligibility FROM users WHERE id = $1', [ids.sipho])).rows[0];
    // Rider side: he books FUO Women and the trip is offered to a woman driver.
    await t.call('POST', '/v1/driver/online', tok.naledi, { lat: driverSeed('d2').lat, lng: driverSeed('d2').lng });
    const near = { lat: driverSeed('d2').lat, lng: driverSeed('d2').lng, address: 'Near Naledi' };
    const q = await t.call('POST', '/v1/quotes', tok.sipho, { rideClass: 'economy', stops: [near, place('sandton')], options: { womenOnly: true } });
    const trip = q.status === 200 ? await t.call('POST', '/v1/trips', tok.sipho, { quoteId: q.body.quoteId }) : q;
    const offeredTo = trip.status === 200 ? (await t.db.query('SELECT driver_id FROM trip_offers WHERE trip_id = $1', [trip.body.id])).rows.map((o) => o.driver_id) : [];
    // Driver side: "women riders only" is "for verified women drivers".
    const pref = await t.call('PATCH', '/v1/driver/preferences', tok.sipho, { womenRidersOnly: true });

    expect({
      genderShownToReviewerAsFromId: item.gender_from_id, genderVerified: u.gender_verified, womenEligible: acct.women.eligible,
      bookedFuoWomen: trip.status === 200, offeredToWomanDriver: offeredTo.includes(ids.naledi), acceptedAsVerifiedWomanDriver: pref.status === 200,
    }).toEqual({
      genderShownToReviewerAsFromId: null, genderVerified: false, womenEligible: false,
      bookedFuoWomen: false, offeredToWomanDriver: false, acceptedAsVerifiedWomanDriver: false,
    });
  });
});

/**
 * docs/STATUS.md (Fraud checks): "Changing legal name, date of birth or phone after verification asks for verification again."
 * docs/STATUS.md (What drivers see about a rider): "First name, profile photo, rating, completed rides, Identity Verified badge".
 */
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

describe('the name behind the Identity Verified badge', () => {
  it('cannot be swapped for another name without verifying again', async () => {
    const r = await t.otpLogin('+27825557402');
    const tk = r.accessToken;
    const prof = { firstName: 'Bongani', lastName: 'Zulu', dateOfBirth: '1991-07-09', gender: 'male', country: 'ZA', email: 'bongani.z@example.com', acceptTerms: true, acknowledgePrivacy: true, termsVersion: 'draft-2026' };
    expect((await t.call('PUT', '/v1/me/profile', tk, prof)).status).toBe(200);
    const s = await t.call('POST', '/v1/me/verification/session', tk);
    const v = await t.call('POST', '/v1/me/verification', tk, { idType: 'sa_id', idNumber: saId('1991-07-09', 'male', 777),
      documentKey: await upload(tk, 'id_document'), selfieKey: await upload(tk, 'selfie'), sessionId: s.body.sessionId });
    expect(v.status).toBe(200);
    expect((await t.call('GET', '/v1/me/account', tk)).body.accountState).toBe('identity_verified');

    const patch = await t.call('PATCH', '/v1/me', tk, { fullName: 'Amahle Zulu' });          // someone else's name
    const after = (await t.call('GET', '/v1/me', tk)).body;
    const row = (await t.db.query('SELECT full_name, first_name, last_name FROM users WHERE id = $1', [r.user.id])).rows[0];
    // Control: the documented way of changing the legal name does ask for verification again.
    const viaProfile = await t.call('PUT', '/v1/me/profile', tk, { ...prof, firstName: 'Amahle' });
    expect(viaProfile.body.accountState).toBe('reverification_required');
    expect({ patchStatus: patch.status, nameShownToDrivers: row.full_name.split(' ')[0], nameThatWasVerified: row.first_name, stillShownAsVerified: after.identity.verified && after.accountState === 'identity_verified' })
      .toEqual({ patchStatus: 200, nameShownToDrivers: 'Amahle', nameThatWasVerified: 'Bongani', stillShownAsVerified: false });
  });
});

/**
 * docs/STATUS.md (FUO Women): "women passengers matched only with approved women drivers".
 * src/modules/drivers/service.ts setPreferences(): a verified woman driver can choose "women riders only".
 * POST /v1/trips also takes bookedFor { name, phone }: the passenger is then somebody else, about whom FUO knows nothing.
 */
describe('FUO Women and "book for someone else"', () => {
  it('the passenger of a women-only match is the verified woman, not an unknown third person', async () => {
    const r = await t.otpLogin('+27825557403');
    const tk = r.accessToken;
    await t.call('POST', '/v1/me/payment-methods', tk, { token: 'tok_z', brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2031 });
    expect((await t.call('PUT', '/v1/me/profile', tk, { firstName: 'Zanele', lastName: 'Mokoena', dateOfBirth: '1993-04-11', gender: 'female', country: 'ZA', email: 'zanele.m@example.com',
      acceptTerms: true, acknowledgePrivacy: true, termsVersion: 'draft-2026' })).status).toBe(200);
    const s = await t.call('POST', '/v1/me/verification/session', tk);
    await t.call('POST', '/v1/me/verification', tk, { idType: 'sa_id', idNumber: saId('1993-04-11', 'female', 123),
      documentKey: await upload(tk, 'id_document'), selfieKey: await upload(tk, 'selfie'), sessionId: s.body.sessionId });
    expect((await t.call('GET', '/v1/me/account', tk)).body.women.eligible).toBe(true);        // a genuinely verified woman

    // Naledi only wants women passengers.
    await t.db.query(`UPDATE trips SET status = 'cancelled' WHERE status IN ('requested','offered')`);   // clear the earlier test's open booking
    await t.db.query(`UPDATE trip_offers SET status = 'cancelled' WHERE status = 'pending'`);
    expect((await t.call('PATCH', '/v1/driver/preferences', tok.naledi, { womenRidersOnly: true })).status).toBe(200);
    await t.call('POST', '/v1/driver/online', tok.naledi, { lat: driverSeed('d2').lat, lng: driverSeed('d2').lng });
    const near = { lat: driverSeed('d2').lat, lng: driverSeed('d2').lng, address: 'Near Naledi' };
    const q = await t.call('POST', '/v1/quotes', tk, { rideClass: 'economy', stops: [near, place('sandton')], options: { womenOnly: true } });
    const trip = await t.call('POST', '/v1/trips', tk, { quoteId: q.body.quoteId, bookedFor: { name: 'Sipho Dube', phone: '+27825557401' } });
    const offered = trip.status === 200 ? (await t.db.query('SELECT driver_id FROM trip_offers WHERE trip_id = $1', [trip.body.id])).rows.map((o) => o.driver_id) : [];
    expect({ fuoWomenBookedForSomeoneElse: trip.status === 200, offeredToTheWomenOnlyDriver: offered.includes(ids.naledi) })
      .toEqual({ fuoWomenBookedForSomeoneElse: false, offeredToTheWomenOnlyDriver: false });
  });
});
