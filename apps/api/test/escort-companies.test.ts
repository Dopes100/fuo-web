/**
 * FUO VIP Escort is for registered security companies only: PSIRA licence checked by FUO, the company loads its
 * fleet and confirms its drivers, each driver has an approved PSIRA officer certificate. Only then escort offers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const inDays = (n: number) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
async function upload(token: string, purpose: string) {
  const bytes = Buffer.from('%PDF-1.4 certificate');
  const r = await t.call('POST', '/v1/uploads', token, { purpose, contentType: 'application/pdf', sizeBytes: bytes.length });
  expect(r.status).toBe(200);
  const url = new URL(r.body.upload.url);
  expect((await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'application/pdf' }, payload: bytes })).statusCode).toBe(200);
  return r.body.key as string;
}
async function bookEscort() {
  const q = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'escort', stops: [place('sandton'), place('melrose')] });
  const r = await t.call('POST', '/v1/trips', tok.kagiso, { quoteId: q.body.quoteId, escort: { car: 'BMW 7 Series', registration: 'CA 100 200' } });
  expect(r.status).toBe(200);
  const offers = (await t.db.query('SELECT driver_id FROM trip_offers WHERE trip_id = $1', [r.body.id])).rows.map((x) => x.driver_id);
  await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.kagiso, { reason: 'test' });
  return offers;
}

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ kagiso: '+27715550132', musa: '+27615550215', mpho: '+27765550228', sello: '+27795550229', boss: '+27825550990', other: '+27825550991' })) {
    const l = await t.otpLogin(phone); tok[k] = l.accessToken; ids[k] = l.user.id;
  }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.kagiso, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

describe('seeded escort drivers', () => {
  it('belong to an approved security company and are cleared', async () => {
    const e = (await t.call('GET', '/v1/driver/escort', tok.mpho)).body;
    expect(e).toMatchObject({ companyName: 'Demo Shield Security (Pty) Ltd', status: 'approved', cleared: true, problems: [] });
    expect((await t.call('GET', '/v1/driver/me', tok.mpho)).body.readiness.ready).toBe(true);
  });
});

describe('a new security company', () => {
  let company = '';
  it('cannot register with an expired licence or without its certificate upload', async () => {
    const key = await upload(tok.boss, 'company_document');
    const base = { name: 'Guardian Escorts (Pty) Ltd', regNo: '2019/123456/07', psiraNo: 'psira-778899', licenceKey: key };
    expect((await t.call('POST', '/v1/security-companies', tok.boss, { ...base, psiraExpiresOn: inDays(-1) })).body.error.code).toBe('licence_expired');
    expect((await t.call('POST', '/v1/security-companies', tok.boss, { ...base, psiraExpiresOn: inDays(300), licenceKey: 'company_document/nope.pdf' })).status).toBeGreaterThanOrEqual(400);
    const r = await t.call('POST', '/v1/security-companies', tok.boss, { ...base, psiraExpiresOn: inDays(300) });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'pending', psiraNo: 'PSIRA-778899', hasLicence: true });
    company = r.body.id;
    expect((await t.call('POST', '/v1/security-companies', tok.other, { ...base, licenceKey: await upload(tok.other, 'company_document'), psiraExpiresOn: inDays(300) })).body.error.code).toBe('psira_taken');
  });

  it('drivers cannot join it until FUO approves the licence', async () => {
    expect((await t.call('GET', '/v1/security-companies', tok.musa)).body.map((c: any) => c.id)).not.toContain(company);
    expect((await t.call('POST', '/v1/driver/escort', tok.musa, { companyId: company, psiraOfficerNo: 'SO-1234567' })).body.error.code).toBe('company_not_approved');
    const pending = (await t.call('GET', '/v1/admin/security-companies?status=pending', tok.admin)).body;
    expect(pending.map((c: any) => c.id)).toContain(company);
    expect((await t.call('GET', '/v1/admin/security-companies', tok.musa)).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/security-companies/${company}/review`, tok.admin, { decision: 'approved' })).body.status).toBe('approved');
    expect((await t.call('GET', '/v1/security-companies', tok.musa)).body.map((c: any) => c.id)).toContain(company);
  });

  it('only the company account loads vehicles; a driver cannot register an escort car outside the fleet', async () => {
    expect((await t.call('PUT', '/v1/driver/vehicle', tok.musa, { rideClass: 'escort', makeModel: 'Toyota Fortuner', colour: 'Black', plate: 'GE 01 ES GP', seats: 4 })).body.error.code).toBe('escort_company_needed');
    expect((await t.call('POST', '/v1/driver/escort', tok.musa, { companyId: company, psiraOfficerNo: 'so-1234567' })).body).toMatchObject({ status: 'requested', psiraOfficerNo: 'SO-1234567' });
    expect((await t.call('PUT', '/v1/driver/vehicle', tok.musa, { rideClass: 'escort', makeModel: 'Toyota Fortuner', colour: 'Black', plate: 'GE 01 ES GP', seats: 4 })).body.error.code).toBe('escort_vehicle_not_in_fleet');
    expect((await t.call('POST', `/v1/security-companies/${company}/vehicles`, tok.other, { plate: 'GE 01 ES GP', makeModel: 'Toyota Fortuner', colour: 'Black', seats: 4 })).status).toBe(403);
    expect((await t.call('POST', `/v1/security-companies/${company}/vehicles`, tok.boss, { plate: 'VP 28 ES GP', makeModel: 'V-Class', colour: 'Black', seats: 4 })).body.error.code).toBe('plate_taken');
    expect((await t.call('POST', `/v1/security-companies/${company}/vehicles`, tok.boss, { plate: 'ge 01 es gp', makeModel: 'Toyota Fortuner', colour: 'Black', seats: 4 })).body.plate).toBe('GE 01 ES GP');
    expect((await t.call('PUT', '/v1/driver/vehicle', tok.musa, { rideClass: 'escort', makeModel: 'Toyota Fortuner', colour: 'Black', plate: 'GE 01 ES GP', seats: 4 })).status).toBe(200);
  });

  it('the driver stays off escort work until the company confirms them and FUO approves their PSIRA officer certificate', async () => {
    let me = (await t.call('GET', '/v1/driver/me', tok.musa)).body.readiness;
    expect(me.missing).toEqual(expect.arrayContaining(['escort_company_confirmation_requested', 'document_psira_officer_missing']));
    expect((await t.call('POST', '/v1/driver/online', tok.musa, at('d15'))).body.error.code).toBe('not_ready');

    const mine = (await t.call('GET', '/v1/security-companies/mine', tok.boss)).body[0];
    expect(mine.drivers).toEqual([expect.objectContaining({ id: ids.musa, status: 'requested', psiraOfficerNo: 'SO-1234567', plate: 'GE 01 ES GP' })]);
    expect((await t.call('POST', `/v1/security-companies/${company}/drivers/${ids.mpho}`, tok.boss, { decision: 'approved' })).status).toBe(404);   // not their driver
    expect((await t.call('POST', `/v1/security-companies/${company}/drivers/${ids.musa}`, tok.boss, { decision: 'approved' })).body.status).toBe('approved');

    const doc = (await t.call('POST', '/v1/driver/documents', tok.musa, { kind: 'psira_officer', storageKey: await upload(tok.musa, 'driver_document'), expiresOn: inDays(500) })).body;
    me = (await t.call('GET', '/v1/driver/me', tok.musa)).body.readiness;
    expect(me.missing).toEqual(['document_psira_officer_pending']);
    await t.call('POST', `/v1/admin/documents/${doc.id}/review`, tok.admin, { decision: 'approved' });
    expect((await t.call('GET', '/v1/driver/escort', tok.musa)).body).toMatchObject({ cleared: true, companyName: 'Guardian Escorts (Pty) Ltd' });
    expect((await t.call('POST', '/v1/driver/online', tok.musa, at('d28'))).status).toBe(200);
  });

  it('escort trips go to the cleared driver; suspending the company stops them at once', async () => {
    expect(await bookEscort()).toEqual([ids.musa]);
    await t.call('POST', `/v1/admin/security-companies/${company}/review`, tok.admin, { decision: 'suspended', note: 'Licence under review' });
    expect(await bookEscort()).toEqual([]);
    expect((await t.call('GET', '/v1/driver/escort', tok.musa)).body.problems).toContain('escort_company_suspended');
    // a seeded escort driver from the approved company still gets the next one
    await t.call('POST', '/v1/driver/online', tok.mpho, at('d28'));
    expect(await bookEscort()).toEqual([ids.mpho]);
    await t.call('POST', '/v1/driver/offline', tok.mpho);
  });

  it('taking the vehicle out of the fleet, or removing the driver, also stops escort offers', async () => {
    await t.call('POST', `/v1/admin/security-companies/${company}/review`, tok.admin, { decision: 'approved' });
    expect(await bookEscort()).toEqual([ids.musa]);
    const v = (await t.call('GET', '/v1/security-companies/mine', tok.boss)).body[0].fleet[0];
    await t.call('DELETE', `/v1/security-companies/${company}/vehicles/${v.id}`, tok.boss);
    expect(await bookEscort()).toEqual([]);
    await t.call('POST', `/v1/security-companies/${company}/vehicles`, tok.boss, { plate: 'GE 01 ES GP', makeModel: 'Toyota Fortuner', colour: 'Black', seats: 4 });
    expect(await bookEscort()).toEqual([ids.musa]);
    await t.call('POST', `/v1/security-companies/${company}/drivers/${ids.musa}`, tok.boss, { decision: 'removed' });
    expect(await bookEscort()).toEqual([]);
    const note = (await t.db.query(`SELECT body FROM notifications WHERE user_id = $1 AND template = 'escort_company_decision' ORDER BY created_at DESC LIMIT 1`, [ids.musa])).rows[0];
    expect(note?.body).toContain('removed you');
  });
});
