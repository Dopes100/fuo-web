/** Pre-launch website sign-ups: drivers, riders and partners join one list, ready to invite on launch day. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T } from './helpers.js';

let t: T;
let admin = '', analyst = '', rider = '';
const driver = (over: Record<string, unknown> = {}) => ({
  role: 'driver', firstName: 'Sipho', lastName: 'Dlamini', phone: '+27 82 555 0701', email: 'sipho@example.com', country: 'za', city: 'Johannesburg',
  consent: true, marketing: true, driver: { vehicle: 'own', make: 'Toyota', model: 'Corolla', year: 2021, prdp: 'yes', services: ['rides', 'parcels'] }, ...over,
});

beforeAll(async () => {
  t = await setup();
  admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  analyst = (await t.staffLogin('analyst@fuo.test')).accessToken;
  rider = (await t.otpLogin('+27715550181')).accessToken;
});
afterAll(async () => { await t?.close(); });

describe('pre-launch sign-ups from the website', () => {
  let code = '';
  it('a driver pre-registers without signing in and gets a referral code', async () => {
    const r = await t.call('POST', '/v1/prelaunch/signups', null, { ...driver(), utm: { utm_source: 'billboard' } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, already: false });
    expect(r.body.referralCode).toMatch(/^[A-Z2-9]{7}$/);
    code = r.body.referralCode;
    const row = (await t.db.query('SELECT * FROM prelaunch_signups WHERE phone = $1', ['+27825550701'])).rows[0];
    expect(row).toMatchObject({ role: 'driver', country: 'ZA', city: 'Johannesburg', marketing_opt_in: true, consent_version: 'prelaunch-2026-12-23' });
    expect(row.details).toMatchObject({ vehicle: 'own', prdp: 'yes', services: ['rides', 'parcels'] });
    expect(row.source).toMatchObject({ utm_source: 'billboard' });
  });

  it('signing up again with the same phone changes nothing and does not reveal the first code', async () => {
    // Anyone can type any phone number, so a second form must not show or change the first sign-up.
    const r = await t.call('POST', '/v1/prelaunch/signups', null, driver({ city: 'Pretoria', marketing: false }));
    expect(r.body).toMatchObject({ ok: true, already: false });
    expect(r.body.referralCode).not.toBe(code);
    const rows = (await t.db.query('SELECT city, marketing_opt_in FROM prelaunch_signups WHERE phone = $1', ['+27825550701'])).rows;
    expect(rows).toEqual([{ city: 'Johannesburg', marketing_opt_in: true }]);
  });

  it('a rider from another country signs up with a friend\'s referral code', async () => {
    const r = await t.call('POST', '/v1/prelaunch/signups', null, {
      role: 'rider', firstName: 'Amina', lastName: 'Okafor', phone: '+234 803 555 0102', email: 'amina@example.com', country: 'NG', city: 'Lagos', locale: 'en-NG',
      consent: true, referralCode: code.toLowerCase(), rider: { services: ['rides', 'women'], business: true } });
    expect(r.status).toBe(200);
    const row = (await t.db.query('SELECT referred_by, country, locale FROM prelaunch_signups WHERE phone = $1', ['+2348035550102'])).rows[0];
    const ref = (await t.db.query('SELECT id FROM prelaunch_signups WHERE referral_code = $1', [code])).rows[0];
    expect(row).toMatchObject({ referred_by: ref.id, country: 'NG', locale: 'en-NG' });
  });

  it('a security company registers interest as a partner', async () => {
    const r = await t.call('POST', '/v1/prelaunch/signups', null, {
      role: 'partner', firstName: 'Lerato', lastName: 'M', phone: '+27115550199', email: 'lerato@example.com', country: 'ZA', city: 'Sandton', consent: true,
      partner: { type: 'security', company: 'Sample Guarding (Pty) Ltd', size: '40 vehicles' } });
    expect(r.status).toBe(200);
  });

  it('refuses sign-ups without consent, without role answers, or with a local-only phone number', async () => {
    expect((await t.call('POST', '/v1/prelaunch/signups', null, driver({ phone: '+27825550702', consent: false }))).status).toBe(400);
    expect((await t.call('POST', '/v1/prelaunch/signups', null, driver({ phone: '+27825550703', driver: undefined }))).status).toBe(400);
    const p = await t.call('POST', '/v1/prelaunch/signups', null, driver({ phone: '082 555 0704' }));
    expect(p.status).toBe(400);
    expect(JSON.stringify(p.body)).toMatch(/international format/);
    const n = (await t.db.query("SELECT count(*)::int AS n FROM prelaunch_signups WHERE phone IN ('+27825550702','+27825550703','+27825550704')")).rows[0].n;
    expect(n).toBe(0);
  });

  it('a bot that fills the hidden website field gets a normal answer but nothing is stored', async () => {
    const r = await t.call('POST', '/v1/prelaunch/signups', null, driver({ phone: '+27825550705', website: 'http://spam.example' }));
    expect(r.status).toBe(200);
    expect((await t.db.query("SELECT count(*)::int AS n FROM prelaunch_signups WHERE phone = '+27825550705'")).rows[0].n).toBe(0);
  });

  it('staff see counts; only admins see names and numbers, and every look is audited', async () => {
    const sm = await t.call('GET', '/v1/admin/prelaunch/summary', analyst);
    expect(sm.status).toBe(200);
    expect(sm.body.total).toBe(3);
    expect(sm.body.byRole).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'driver', n: 1 }), expect.objectContaining({ role: 'rider', n: 1 })]));
    expect(JSON.stringify(sm.body)).not.toMatch(/Sipho|\+2782/);
    expect((await t.call('GET', '/v1/admin/prelaunch/signups', analyst)).status).toBe(403);
    expect((await t.call('GET', '/v1/admin/prelaunch/signups', rider)).status).toBe(403);
    expect((await t.call('GET', '/v1/admin/prelaunch/summary', null)).status).toBe(401);
    const l = await t.call('GET', '/v1/admin/prelaunch/signups?role=driver', admin);
    expect(l.body.total).toBe(1);
    expect(l.body.rows[0]).toMatchObject({ firstName: 'Sipho', city: 'Johannesburg', referrals: 1 });
    const a = (await t.db.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'prelaunch.viewed'")).rows[0].n;
    expect(a).toBeGreaterThanOrEqual(1);
  });

  it('admins export a CSV for launch invitations; spreadsheet formulas are neutralised', async () => {
    await t.call('POST', '/v1/prelaunch/signups', null, driver({ phone: '+27825550706', firstName: '=HYPERLINK("x")', marketing: true }));
    await t.call('POST', '/v1/prelaunch/signups', null, driver({ phone: '+27825550707', marketing: false }));
    const r = await t.app.inject({ method: 'GET', url: '/v1/admin/prelaunch/export.csv?role=driver&marketingOnly=true', headers: { authorization: `Bearer ${admin}` } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.headers['cache-control']).toBe('no-store');
    const text = r.body;
    const lines = text.trim().split('\r\n');
    expect(lines[0]).toMatch(/^id,role,firstName,lastName,phone,email,country,city/);
    expect(lines.length).toBe(3);                       // only the two drivers who opted in to marketing
    expect(text).toMatch(/"'=HYPERLINK\(""x""\)"/);
    expect((await t.db.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'prelaunch.exported'")).rows[0].n).toBe(1);
  });

  it('a person can withdraw with their phone and code; a wrong code changes nothing but gets the same answer', async () => {
    const wrong = await t.call('POST', '/v1/prelaunch/withdraw', null, { phone: '+27825550701', referralCode: 'WRONG12' });
    expect(wrong.body).toEqual({ ok: true });
    expect((await t.db.query("SELECT count(*)::int AS n FROM prelaunch_signups WHERE phone = '+27825550701'")).rows[0].n).toBe(1);
    const right = await t.call('POST', '/v1/prelaunch/withdraw', null, { phone: '+27 82 555 0701', referralCode: code });
    expect(right.body).toEqual({ ok: true });
    expect((await t.db.query("SELECT count(*)::int AS n FROM prelaunch_signups WHERE phone = '+27825550701'")).rows[0].n).toBe(0);
    // the rider they referred stays, with the link cleared
    expect((await t.db.query("SELECT referred_by FROM prelaunch_signups WHERE phone = '+2348035550102'")).rows[0].referred_by).toBeNull();
  });

  it('admins mark progress and delete on request', async () => {
    const id = (await t.db.query("SELECT id FROM prelaunch_signups WHERE phone = '+2348035550102'")).rows[0].id;
    expect((await t.call('POST', `/v1/admin/prelaunch/signups/${id}/status`, admin, { status: 'invited' })).status).toBe(200);
    expect((await t.db.query('SELECT status FROM prelaunch_signups WHERE id = $1', [id])).rows[0].status).toBe('invited');
    expect((await t.call('DELETE', `/v1/admin/prelaunch/signups/${id}`, admin)).status).toBe(200);
    expect((await t.call('DELETE', `/v1/admin/prelaunch/signups/${id}`, admin)).status).toBe(404);
  });
});
