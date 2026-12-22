/**
 * Coverage for endpoints not exercised by integration.test.ts: account, public lookups, driver
 * onboarding, danger reports, control room, admin, network, alerts and the corporate portal.
 * Runs through the real HTTP API, PostgreSQL + PostGIS and Redis (database wiped and re-seeded).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const refresh: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const rows = async (sql: string, args: unknown[] = []) => (await t.db.query(sql, args)).rows;
const NO_SUCH_ID = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ amahle: '+27825550101', kagiso: '+27715550132', priya: '+27835550177', daniel: '+27605550190',
    thabo: '+27795550111', sipho: '+27615550133', naledi: '+27745550122' })) {
    const r = await t.otpLogin(phone);
    tok[k] = r.accessToken; ids[k] = r.user.id; refresh[k] = r.refreshToken;
  }
  // Staff password sign-in is rate-limited to 10/min per IP: sign each account in once.
  for (const s of ['admin', 'control', 'analyst', 'corporate']) tok[s] = (await t.staffLogin(`${s}@fuo.test`)).accessToken;
  ids.admin = (await rows(`SELECT id FROM users WHERE email = 'admin@fuo.test'`))[0].id;
});
afterAll(async () => { await t?.close(); });

describe('my account', () => {
  it('logout revokes the session so the refresh token stops working', async () => {
    const s = await t.otpLogin('+27725550144');
    expect((await t.call('POST', '/v1/auth/logout', s.accessToken)).status).toBe(204);
    expect((await t.call('POST', '/v1/auth/refresh', null, { refreshToken: s.refreshToken })).status).toBe(401);
    expect((await t.call('POST', '/v1/auth/logout')).status).toBe(401);
  });

  it('GET /v1/me returns the profile and roles', async () => {
    const r = await t.call('GET', '/v1/me', tok.kagiso);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: ids.kagiso, full_name: 'Kagiso Molefe', phone: '+27715550132', gender: 'male', roles: ['rider'] });
    expect((await t.call('GET', '/v1/me')).status).toBe(401);
  });

  it('PATCH /v1/me updates name, language and ride preferences', async () => {
    const r = await t.call('PATCH', '/v1/me', tok.kagiso, { fullName: 'Kagiso M. Molefe', locale: 'zu', chatPref: 'quiet', recordAudio: true });
    expect(r.body).toEqual({ ok: true });
    const me = (await t.call('GET', '/v1/me', tok.kagiso)).body;
    expect(me).toMatchObject({ full_name: 'Kagiso M. Molefe', locale: 'zu', chat_pref: 'quiet', record_audio: true, gender: 'male' });
  });

  it('PATCH /v1/me refuses a verified gender change and bad input', async () => {
    const g = await t.call('PATCH', '/v1/me', tok.kagiso, { gender: 'female' });
    expect(g.status).toBe(400);
    expect(g.body.error.code).toBe('gender_locked');
    const bad = await t.call('PATCH', '/v1/me', tok.kagiso, { locale: 'fr', fullName: 'K' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('invalid_input');
    expect(bad.body.error.details.map((d: any) => d.path)).toEqual(expect.arrayContaining(['locale', 'fullName']));
    expect((await t.call('GET', '/v1/me', tok.kagiso)).body.gender).toBe('male');
  });

  it('trusted contacts: list, delete, at most 5, only my own', async () => {
    const added = [];
    for (let i = 0; i < 5; i++) {
      const r = await t.call('POST', '/v1/me/contacts', tok.kagiso, { name: `Contact ${i}`, phone: `082 555 010${i}` });
      expect(r.status).toBe(200);
      added.push(r.body);
    }
    expect(added[0]).toMatchObject({ phone: '+27825550100', notify_on_sos: true, share_trips: false });
    const sixth = await t.call('POST', '/v1/me/contacts', tok.kagiso, { name: 'Six', phone: '0825550199' });
    expect(sixth.body.error.code).toBe('limit');
    const list = await t.call('GET', '/v1/me/contacts', tok.kagiso);
    expect(list.body.map((c: any) => c.name)).toEqual(['Contact 0', 'Contact 1', 'Contact 2', 'Contact 3', 'Contact 4']);
    // someone else cannot delete my contact
    expect((await t.call('DELETE', `/v1/me/contacts/${added[0].id}`, tok.amahle)).status).toBe(204);
    expect((await t.call('GET', '/v1/me/contacts', tok.kagiso)).body).toHaveLength(5);
    expect((await t.call('DELETE', `/v1/me/contacts/${added[0].id}`, tok.kagiso)).status).toBe(204);
    expect((await t.call('GET', '/v1/me/contacts', tok.kagiso)).body.map((c: any) => c.id)).not.toContain(added[0].id);
    expect((await t.call('DELETE', '/v1/me/contacts/not-a-uuid', tok.kagiso)).status).toBe(400);
  });

  it('saved places: save, list with coordinates, delete', async () => {
    const home = place('melrose');
    const r = await t.call('POST', '/v1/me/places', tok.kagiso, { label: 'Home', address: '12 Main Rd', lat: home.lat, lng: home.lng });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ label: 'Home', address: '12 Main Rd' });
    const list = (await t.call('GET', '/v1/me/places', tok.kagiso)).body;
    expect(list).toHaveLength(1);
    expect(list[0].lat).toBeCloseTo(home.lat, 5);
    expect(list[0].lng).toBeCloseTo(home.lng, 5);
    expect((await t.call('GET', '/v1/me/places', tok.amahle)).body).toHaveLength(0);
    expect((await t.call('POST', '/v1/me/places', tok.kagiso, { label: 'Bad', address: 'x', lat: 120, lng: 28 })).status).toBe(400);
    expect((await t.call('POST', '/v1/me/places', tok.kagiso, { label: '', address: 'x', lat: -26, lng: 28 })).status).toBe(400);
    expect((await t.call('DELETE', `/v1/me/places/${r.body.id}`, tok.amahle)).status).toBe(204);
    expect((await t.call('GET', '/v1/me/places', tok.kagiso)).body).toHaveLength(1);
    expect((await t.call('DELETE', `/v1/me/places/${r.body.id}`, tok.kagiso)).status).toBe(204);
    expect((await t.call('GET', '/v1/me/places', tok.kagiso)).body).toHaveLength(0);
  });

  it('payment methods: list with wallet balance, newest card is default, delete hides it', async () => {
    const a = await t.call('POST', '/v1/me/payment-methods', tok.kagiso, { token: 'tok_a', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
    const b = await t.call('POST', '/v1/me/payment-methods', tok.kagiso, { token: 'tok_b', brand: 'Mastercard', last4: '5454', expMonth: 1, expYear: 2030 });
    let list = (await t.call('GET', '/v1/me/payment-methods', tok.kagiso)).body;
    expect(list.walletCents).toBe(0);
    expect(list.methods.map((m: any) => [m.last4, m.is_default])).toEqual([['5454', true], ['4242', false]]);
    expect(JSON.stringify(list)).not.toContain('tok_');                       // gateway tokens never leave the server
    expect((await t.call('POST', '/v1/me/payment-methods', tok.kagiso, { token: 'tok_c', brand: 'Visa', last4: '42', expMonth: 13, expYear: 2029 })).status).toBe(400);
    expect((await t.call('DELETE', `/v1/me/payment-methods/${b.body.id}`, tok.amahle)).status).toBe(404);   // not hers
    expect((await t.call('GET', '/v1/me/payment-methods', tok.kagiso)).body.methods).toHaveLength(2);
    expect((await t.call('DELETE', `/v1/me/payment-methods/${b.body.id}`, tok.kagiso)).status).toBe(204);
    list = (await t.call('GET', '/v1/me/payment-methods', tok.kagiso)).body;
    expect(list.methods.map((m: any) => m.id)).toEqual([a.body.id]);
    expect((await rows('SELECT deleted_at FROM payment_methods WHERE id = $1', [b.body.id]))[0].deleted_at).not.toBeNull();  // soft delete
  });
});

describe('public lookups and quotes', () => {
  it('ride classes need no sign-in and come in display order', async () => {
    const r = await t.call('GET', '/v1/ride-classes');
    expect(r.status).toBe(200);
    expect(r.body.length).toBeGreaterThan(5);
    expect(r.body[0]).toMatchObject({ key: 'saver', name: 'FUO Saver', base_cents: 1200, per_km_cents: 850 });
  });

  it('places: featured list by default, search by name or keyword', async () => {
    const all = await t.call('GET', '/v1/places');
    expect(all.status).toBe(200);
    expect(all.body.length).toBeGreaterThan(0);
    expect(all.body.length).toBeLessThanOrEqual(10);
    const s = (await t.call('GET', '/v1/places?q=mandela')).body;
    expect(s.map((p: any) => p.key)).toContain('sandton');
    expect(s[0].lat).toBeCloseTo(place('sandton').lat, 4);
    expect((await t.call('GET', '/v1/places?q=zzzzqqq')).body).toEqual([]);
  });

  it('POST /v1/quotes/all prices every active class', async () => {
    const classes = (await t.call('GET', '/v1/ride-classes')).body;
    const r = await t.call('POST', '/v1/quotes/all', tok.amahle, { stops: [place('sandton'), place('rosebank')] });
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(classes.length);
    for (const q of r.body) {
      expect(q.quoteId).toMatch(/^[0-9a-f-]{36}$/);
      expect(q.lines.reduce((s: number, l: any) => s + l.cents, 0)).toBe(q.totalCents);
    }
    expect((await t.call('POST', '/v1/quotes/all', tok.amahle, { stops: [place('sandton')] })).status).toBe(400);
    expect((await t.call('POST', '/v1/quotes/all', null, { stops: [place('sandton'), place('rosebank')] })).status).toBe(401);
  });

  it('GET /v1/trips is empty for a rider with no trips', async () => {
    const r = await t.call('GET', '/v1/trips', tok.priya);
    expect(r.status).toBe(200);
    expect(r.body).toEqual([]);
  });
});

describe('driver onboarding', () => {
  let rookie: { accessToken: string; refreshToken: string; user: { id: string } };
  let licenceId: string;

  it('PUT /v1/driver/vehicle registers a vehicle; plates belong to one driver', async () => {
    rookie = await t.otpLogin('+27825550998', { fullName: 'Rookie Driver', signUpAs: 'driver' });
    ids.rookie = rookie.user.id; tok.rookie = rookie.accessToken;
    const r = await t.call('PUT', '/v1/driver/vehicle', tok.rookie, { rideClass: 'saver', makeModel: 'Toyota Etios', colour: 'Silver', plate: 'ab 12 cd gp', seats: 4, year: 2019 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ driver_id: ids.rookie, plate: 'AB 12 CD GP', active: true, make_model: 'Toyota Etios' });
    const taken = await t.call('PUT', '/v1/driver/vehicle', tok.rookie, { rideClass: 'saver', makeModel: 'VW Polo', colour: 'White', plate: 'HX 42 KL GP', seats: 4 });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('plate_taken');
    expect((await t.call('PUT', '/v1/driver/vehicle', tok.rookie, { rideClass: 'saver', makeModel: 'X', colour: 'Red', plate: 'AB1', seats: 0 })).status).toBe(400);
    expect((await t.call('PUT', '/v1/driver/vehicle', tok.kagiso, { rideClass: 'saver', makeModel: 'Toyota', colour: 'Red', plate: 'ZZ 99 GP', seats: 4 })).status).toBe(403);
    const me = (await t.call('GET', '/v1/driver/me', tok.rookie)).body;
    expect(me.readiness.missing).not.toContain('no_vehicle');
    expect(me.readiness.vehicle.plate).toBe('AB 12 CD GP');
  });

  it('POST /v1/driver/documents submits a document for review', async () => {
    // Upload the file first (signed link), then submit its key.
    const up = await t.call('POST', '/v1/uploads', tok.rookie, { purpose: 'driver_document', contentType: 'application/pdf', sizeBytes: 9 });
    const u = new URL(up.body.upload.url);
    expect((await t.app.inject({ method: 'PUT', url: u.pathname + u.search, headers: { 'content-type': 'application/pdf' }, payload: Buffer.from('%PDF-demo') })).statusCode).toBe(200);
    expect((await t.call('POST', '/v1/driver/documents', tok.rookie, { kind: 'licence', storageKey: 'drivers/rookie/licence.pdf' })).body.error.code).toBe('upload_unknown');
    const r = await t.call('POST', '/v1/driver/documents', tok.rookie, { kind: 'licence', storageKey: up.body.key, expiresOn: '2030-01-31' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: 'licence', status: 'pending' });
    licenceId = r.body.id;
    const me = (await t.call('GET', '/v1/driver/me', tok.rookie)).body;
    expect(me.readiness.missing).toContain('document_licence_pending');
    expect((await t.call('POST', '/v1/driver/documents', tok.rookie, { kind: 'passport', storageKey: 'x/y.pdf' })).status).toBe(400);
    expect((await t.call('POST', '/v1/driver/documents', tok.rookie, { kind: 'pdp', storageKey: 'x/y.pdf', expiresOn: '31/01/2030' })).status).toBe(400);
    expect((await t.call('POST', '/v1/driver/documents', tok.amahle, { kind: 'licence', storageKey: 'x/y.pdf' })).status).toBe(403);
  });

  it('PATCH /v1/driver/preferences: women-riders-only is for women drivers', async () => {
    const no = await t.call('PATCH', '/v1/driver/preferences', tok.thabo, { womenRidersOnly: true });
    expect(no.status).toBe(400);
    expect(no.body.error.code).toBe('women_only');
    expect((await rows('SELECT women_riders_only FROM driver_profiles WHERE user_id = $1', [ids.thabo]))[0].women_riders_only).toBe(false);
    const yes = await t.call('PATCH', '/v1/driver/preferences', tok.naledi, { womenRidersOnly: true });
    expect(yes.status).toBe(200);
    expect(yes.body.women_riders_only).toBe(true);
    expect((await t.call('PATCH', '/v1/driver/preferences', tok.naledi, { womenRidersOnly: false })).body.women_riders_only).toBe(false);
  });

  it('PATCH /v1/driver/preferences: drivesManual and other flags are saved, unsent flags kept', async () => {
    const r = await t.call('PATCH', '/v1/driver/preferences', tok.thabo, { drivesManual: false, acceptsPets: true });
    expect(r.body).toMatchObject({ drives_manual: false, accepts_pets: true, offers_child_seat: false, women_riders_only: false });
    const r2 = await t.call('PATCH', '/v1/driver/preferences', tok.thabo, { offersChildSeat: true });
    expect(r2.body).toMatchObject({ drives_manual: false, accepts_pets: true, offers_child_seat: true });
    expect((await rows('SELECT drives_manual FROM driver_profiles WHERE user_id = $1', [ids.thabo]))[0].drives_manual).toBe(false);
    await t.call('PATCH', '/v1/driver/preferences', tok.thabo, { drivesManual: true, acceptsPets: false, offersChildSeat: false });
    expect((await t.call('PATCH', '/v1/driver/preferences', tok.thabo, { drivesManual: 'yes' })).status).toBe(400);
    expect((await t.call('PATCH', '/v1/driver/preferences', tok.kagiso, { drivesManual: true })).status).toBe(403);
  });

  it('GET /v1/driver/earnings starts at zero', async () => {
    const r = await t.call('GET', '/v1/driver/earnings', tok.naledi);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ owedCents: 0, today: { trips: 0 }, payouts: [] });
    expect((await t.call('GET', '/v1/driver/earnings', tok.amahle)).status).toBe(403);
  });

  describe('admin review', () => {
    it('GET /v1/admin/drivers lists drivers by status with documents', async () => {
      const pending = await t.call('GET', '/v1/admin/drivers?status=pending', tok.admin);
      expect(pending.status).toBe(200);
      expect(pending.body.every((d: any) => d.approval_status === 'pending')).toBe(true);
      const mine = pending.body.find((d: any) => d.id === ids.rookie);
      expect(mine).toMatchObject({ full_name: 'Rookie Driver', plate: 'AB 12 CD GP' });
      expect(mine.documents).toEqual([expect.objectContaining({ id: licenceId, kind: 'licence', status: 'pending' })]);
      const all = (await t.call('GET', '/v1/admin/drivers', tok.admin)).body;
      expect(all.length).toBeGreaterThan(pending.body.length);
      expect((await t.call('GET', '/v1/admin/drivers?status=nope', tok.admin)).status).toBe(400);
      expect((await t.call('GET', '/v1/admin/drivers', tok.analyst)).status).toBe(403);
    });

    it('PUT /v1/admin/drivers/:id/dmc sets the support partner and insurance', async () => {
      const partner = { name: 'Sam Partner', phone: '+27820000000', vehicle: 'Honda Fit', plate: 'SP 01 GP' };
      const r = await t.call('PUT', `/v1/admin/drivers/${ids.rookie}/dmc`, tok.admin, { supportPartner: partner, insuranceRef: 'INS-123' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ user_id: ids.rookie, support_partner: partner, dmc_insurance_ref: 'INS-123' });
      expect((await t.call('PUT', `/v1/admin/drivers/${ids.kagiso}/dmc`, tok.admin, { supportPartner: null, insuranceRef: null })).status).toBe(404);  // not a driver
      expect((await t.call('PUT', `/v1/admin/drivers/${ids.rookie}/dmc`, tok.admin, { supportPartner: { name: 'S' }, insuranceRef: null })).status).toBe(400);
      expect((await t.call('PUT', `/v1/admin/drivers/${ids.rookie}/dmc`, tok.control, { supportPartner: null, insuranceRef: null })).status).toBe(403);
    });

    it('POST /v1/admin/documents/:id/review approves a document', async () => {
      const r = await t.call('POST', `/v1/admin/documents/${licenceId}/review`, tok.admin, { decision: 'approved', note: 'Clear scan' });
      expect(r.body).toMatchObject({ id: licenceId, status: 'approved', driver_id: ids.rookie });
      const doc = (await rows('SELECT reviewed_by, note FROM driver_documents WHERE id = $1', [licenceId]))[0];
      expect(doc).toEqual({ reviewed_by: ids.admin, note: 'Clear scan' });
      expect((await t.call('GET', '/v1/driver/me', tok.rookie)).body.readiness.missing).not.toContain('document_licence_pending');
      expect((await t.call('POST', `/v1/admin/documents/${NO_SUCH_ID}/review`, tok.admin, { decision: 'approved' })).status).toBe(404);
      expect((await t.call('POST', `/v1/admin/documents/${licenceId}/review`, tok.admin, { decision: 'maybe' })).status).toBe(400);
      expect((await t.call('POST', `/v1/admin/documents/${licenceId}/review`, tok.rookie, { decision: 'approved' })).status).toBe(403);
    });

    it('POST /v1/admin/drivers/:id/status approves, then suspends and takes the driver offline', async () => {
      const ok = await t.call('POST', `/v1/admin/drivers/${ids.rookie}/status`, tok.admin, { status: 'approved' });
      expect(ok.body).toEqual({ user_id: ids.rookie, approval_status: 'approved' });
      const me = (await t.call('GET', '/v1/driver/me', tok.rookie)).body;
      expect(me.approved_by).toBe(ids.admin);
      expect(me.readiness.missing).not.toContain('awaiting_fuo_approval');

      await t.redis.set(`driver:${ids.rookie}:state`, 'online');
      await t.redis.geoadd('drivers:geo', 28.05, -26.1, ids.rookie);
      const s = await t.call('POST', `/v1/admin/drivers/${ids.rookie}/status`, tok.admin, { status: 'suspended', reason: 'Expired licence reported' });
      expect(s.body.approval_status).toBe('suspended');
      expect(await t.redis.exists(`driver:${ids.rookie}:state`)).toBe(0);
      expect(await t.redis.zscore('drivers:geo', ids.rookie)).toBeNull();
      expect((await t.call('POST', `/v1/admin/drivers/${NO_SUCH_ID}/status`, tok.admin, { status: 'approved' })).status).toBe(404);
      expect((await t.call('POST', `/v1/admin/drivers/${ids.rookie}/status`, tok.admin, { status: 'pending' })).status).toBe(400);
    });
  });
});

describe('admin: users, roles, settings', () => {
  it('suspending a user signs them out; admins cannot change their own status', async () => {
    const bad = await t.call('POST', `/v1/admin/users/${ids.daniel}/status`, tok.admin, { status: 'suspended', reason: 'x' });
    expect(bad.status).toBe(400);
    const r = await t.call('POST', `/v1/admin/users/${ids.daniel}/status`, tok.admin, { status: 'suspended', reason: 'Fraud check' });
    expect(r.body).toEqual({ id: ids.daniel, status: 'suspended' });
    expect((await rows('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [ids.daniel]))[0].n).toBe(0);
    expect((await t.call('POST', '/v1/auth/refresh', null, { refreshToken: refresh.daniel })).status).toBe(401);
    const self = await t.call('POST', `/v1/admin/users/${ids.admin}/status`, tok.admin, { status: 'banned', reason: 'Oops' });
    expect(self.body.error.code).toBe('self');
    expect((await t.call('POST', `/v1/admin/users/${NO_SUCH_ID}/status`, tok.admin, { status: 'active', reason: 'Restore' })).status).toBe(404);
    expect((await t.call('POST', `/v1/admin/users/${ids.daniel}/status`, tok.kagiso, { status: 'active', reason: 'Restore' })).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/users/${ids.daniel}/status`, tok.admin, { status: 'active', reason: 'Cleared' })).body.status).toBe('active');
  });

  it('granting and removing a staff role', async () => {
    expect((await t.call('POST', `/v1/admin/users/${ids.sipho}/roles`, tok.admin, { role: 'support', grant: true })).status).toBe(403);  // needs a step-up code
    const g = await t.call('POST', `/v1/admin/users/${ids.sipho}/roles`, tok.admin, { role: 'support', grant: true }, await t.stepUp(tok.admin, 'role'));
    expect(g.body.ok).toBe(true);
    expect((await rows('SELECT granted_by FROM user_roles WHERE user_id = $1 AND role = $2', [ids.sipho, 'support']))[0].granted_by).toBe(ids.admin);
    expect((await t.otpLogin('+27615550133')).roles).toContain('support');      // new tokens carry the role
    await t.call('POST', `/v1/admin/users/${ids.sipho}/roles`, tok.admin, { role: 'support', grant: false });
    expect(await rows('SELECT 1 FROM user_roles WHERE user_id = $1 AND role = $2', [ids.sipho, 'support'])).toHaveLength(0);
    expect((await t.call('POST', `/v1/admin/users/${ids.sipho}/roles`, tok.admin, { role: 'driver', grant: true })).status).toBe(400);  // not a staff role
    expect((await t.call('POST', `/v1/admin/users/${ids.sipho}/roles`, tok.control, { role: 'admin', grant: true })).status).toBe(403);
  });

  it('GET /v1/admin/settings/platform-fee shows the 20% / 80% split', async () => {
    const r = await t.call('GET', '/v1/admin/settings/platform-fee', tok.admin);
    expect(r.body).toEqual({ platformFeeBps: 2000, platformPercent: 20, driverPercent: 80 });
    expect((await t.call('GET', '/v1/admin/settings/platform-fee', tok.analyst)).status).toBe(403);
  });

  it('GET /v1/admin/audit shows the earlier admin actions', async () => {
    const r = await t.call('GET', '/v1/admin/audit?limit=200', tok.admin);
    expect(r.status).toBe(200);
    const actions = r.body.map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['driver.dmc_updated', 'driver.document_reviewed', 'driver.approved', 'driver.suspended',
      'user.suspended', 'user.active', 'role.granted', 'role.removed']));
    const susp = r.body.find((a: any) => a.action === 'user.suspended');
    expect(susp).toMatchObject({ actor: 'FUO Admin', entity: 'user', entity_id: ids.daniel, data: { reason: 'Fraud check' } });
    const forRookie = (await t.call('GET', `/v1/admin/audit?entity=user&entityId=${ids.rookie}`, tok.admin)).body;
    expect(forRookie.map((a: any) => a.action)).toEqual(['driver.suspended', 'driver.approved', 'driver.dmc_updated', 'auth.signup']);
    expect((await t.call('GET', '/v1/admin/audit', tok.analyst)).status).toBe(403);
  });
});

describe('danger reports', () => {
  let reportId: string;

  it('safe places and zone lookups validate the coordinates', async () => {
    expect((await t.call('GET', '/v1/safety/safe-places?lat=abc&lng=28', tok.amahle)).status).toBe(400);
    expect((await t.call('GET', '/v1/safety/safe-places?lat=-26.1&lng=28.05')).status).toBe(401);
    const r = await t.call('GET', `/v1/safety/safe-places?lat=${place('sandton').lat}&lng=${place('sandton').lng}`, tok.amahle);
    expect(r.body).toHaveLength(5);
    expect(r.body[0]).toEqual(expect.objectContaining({ name: expect.any(String), kind: expect.any(String), lat: expect.any(Number) }));
    expect((await t.call('GET', '/v1/safety/zone?lat=-26.107458', tok.amahle)).status).toBe(400);
    expect((await t.call('GET', `/v1/safety/zone?lat=${place('sandton').lat}&lng=${place('sandton').lng}`, tok.amahle)).body).toEqual({ zone: 'green' });
  });

  it('a rider reports a danger; bad categories are refused', async () => {
    const r = await t.call('POST', '/v1/safety/reports', tok.amahle, { category: 'smash_and_grab', note: 'Window smashed at the lights', location: place('braam') });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('new');
    reportId = r.body.id;
    expect((await t.call('POST', '/v1/safety/reports', tok.amahle, { category: 'aliens', location: place('braam') })).status).toBe(400);
    expect((await t.call('POST', '/v1/safety/reports', tok.amahle, { category: 'robbery' })).status).toBe(400);
  });

  it('analysts and admins see new reports; others cannot', async () => {
    const r = await t.call('GET', '/v1/admin/risk-reports', tok.analyst);
    const mine = r.body.find((x: any) => x.id === reportId);
    expect(mine).toMatchObject({ category: 'smash_and_grab', reporter: 'Amahle Zulu', status: 'new' });
    expect(mine.lat).toBeCloseTo(place('braam').lat, 5);
    expect((await t.call('GET', '/v1/admin/risk-reports', tok.admin)).status).toBe(200);
    expect((await t.call('GET', '/v1/admin/risk-reports', tok.amahle)).status).toBe(403);
    expect((await t.call('GET', '/v1/admin/risk-reports', tok.control)).status).toBe(403);
  });

  it('reviewing a report removes it from the queue', async () => {
    expect((await t.call('POST', `/v1/admin/risk-reports/${reportId}/review`, tok.amahle, { decision: 'accepted' })).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/risk-reports/${reportId}/review`, tok.analyst, { decision: 'yes' })).status).toBe(400);
    const r = await t.call('POST', `/v1/admin/risk-reports/${reportId}/review`, tok.analyst, { decision: 'accepted' });
    expect(r.body).toEqual({ id: reportId, status: 'accepted' });
    expect((await t.call('GET', '/v1/admin/risk-reports', tok.analyst)).body.map((x: any) => x.id)).not.toContain(reportId);
    const analyst = (await rows(`SELECT id FROM users WHERE email = 'analyst@fuo.test'`))[0].id;
    expect((await rows('SELECT reviewed_by FROM risk_reports WHERE id = $1', [reportId]))[0].reviewed_by).toBe(analyst);
    expect((await t.call('POST', `/v1/admin/risk-reports/${NO_SUCH_ID}/review`, tok.analyst, { decision: 'rejected' })).status).toBe(404);
  });
});

describe('control room', () => {
  let incidentId: string;

  it('GET /v1/control/incidents/:id shows the incident with its timeline', async () => {
    const sos = await t.call('POST', '/v1/safety/sos', tok.kagiso, { kind: 'unsafe', location: place('rosebank'), clientRef: 'unsafe-cov-1', description: 'Followed by a car' });
    expect(sos.body.status).toBe('open');                                    // 'unsafe' is not auto-dispatched
    incidentId = sos.body.incidentId;
    const r = await t.call('GET', `/v1/control/incidents/${incidentId}`, tok.control);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: incidentId, kind: 'unsafe', severity: 3, status: 'open', description: 'Followed by a car', trail: [] });
    expect(r.body.lat).toBeCloseTo(place('rosebank').lat, 5);
    expect(r.body.location).toBeUndefined();
    expect(r.body.events.map((e: any) => e.type)).toEqual(['raised']);
    expect((await t.call('GET', `/v1/control/incidents/${incidentId}`, tok.admin)).status).toBe(200);
    expect((await t.call('GET', `/v1/control/incidents/${incidentId}`, tok.kagiso)).status).toBe(403);
    expect((await t.call('GET', `/v1/control/incidents/${NO_SUCH_ID}`, tok.control)).status).toBe(404);
  });

  it('POST /v1/control/units/:callsign moves a unit or takes it offline', async () => {
    const r = await t.call('POST', '/v1/control/units/P-23', tok.control, { status: 'offline' });
    expect(r.body).toMatchObject({ callsign: 'P-23', status: 'offline' });
    const near = { lat: place('rosebank').lat + 0.001, lng: place('rosebank').lng };
    expect((await t.call('POST', '/v1/control/units/P-11', tok.control, { location: near })).body.status).toBe('available');
    const p11 = (await t.call('GET', '/v1/control/units', tok.control)).body.find((u: any) => u.callsign === 'P-11');
    expect(p11.lat).toBeCloseTo(near.lat, 5);
    expect(t.events.some((e) => e.channel === 'control-room' && e.event.type === 'unit' && e.event.callsign === 'P-11')).toBe(true);
    expect((await t.call('POST', '/v1/control/units/NOPE-1', tok.control, { status: 'available' })).status).toBe(404);
    expect((await t.call('POST', '/v1/control/units/P-11', tok.control, { status: 'dispatched' })).status).toBe(400);
    expect((await t.call('POST', '/v1/control/units/P-11', tok.thabo, { status: 'offline' })).status).toBe(403);
  });

  it('POST /v1/control/incidents/:id/dispatch sends the nearest available unit', async () => {
    expect((await t.call('POST', `/v1/control/incidents/${incidentId}/dispatch`, tok.kagiso, {})).status).toBe(403);
    const r = await t.call('POST', `/v1/control/incidents/${incidentId}/dispatch`, tok.control, {});
    expect(r.status).toBe(200);
    expect(r.body.unit).toBe('P-11');                                        // P-23 is offline; P-11 was moved next to the incident
    expect(r.body.distanceM).toBeLessThan(500);
    const inc = (await t.call('GET', `/v1/control/incidents/${incidentId}`, tok.control)).body;
    expect(inc.status).toBe('dispatched');
    expect(inc.events.map((e: any) => e.type)).toEqual(['raised', 'unit_dispatched']);
    const control = (await rows(`SELECT id FROM users WHERE email = 'control@fuo.test'`))[0].id;
    expect((await rows('SELECT dispatched_by FROM dispatches WHERE incident_id = $1', [incidentId]))[0].dispatched_by).toBe(control);
    expect((await t.call('POST', `/v1/control/incidents/${NO_SUCH_ID}/dispatch`, tok.control, {})).status).toBe(404);
  });

  it('dispatch reports when no unit is available', async () => {
    await t.call('POST', '/v1/control/units/P-07', tok.control, { status: 'offline' });
    const r = await t.call('POST', `/v1/control/incidents/${incidentId}/dispatch`, tok.control, {});
    expect(r.body).toEqual({ dispatched: false, reason: 'No available unit' });
    await t.call('POST', `/v1/control/incidents/${incidentId}/resolve`, tok.control, { note: 'Rider home safely' });
    await t.call('POST', '/v1/control/units/P-07', tok.control, { status: 'available' });
    await t.call('POST', '/v1/control/units/P-23', tok.control, { status: 'available' });
    expect((await t.call('GET', '/v1/control/units', tok.control)).body.every((u: any) => u.status === 'available')).toBe(true);
  });
});

describe('driver network and alerts', () => {
  let postId: string;

  it('drivers post warnings; riders and control room cannot post', async () => {
    const r = await t.call('POST', '/v1/network/posts', tok.thabo, { kind: 'danger', body: 'Smash-and-grab at the Grayston off-ramp', location: place('sandton') });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: 'danger', body: 'Smash-and-grab at the Grayston off-ramp' });
    postId = r.body.id;
    expect(t.events.some((e) => e.channel === 'broadcast' && e.event.type === 'network_post' && e.event.id === postId)).toBe(true);
    expect((await t.call('POST', '/v1/network/posts', tok.thabo, { kind: 'danger', body: 'no' })).status).toBe(400);
    expect((await t.call('POST', '/v1/network/posts', tok.thabo, { kind: 'gossip', body: 'Hello there' })).status).toBe(400);
    expect((await t.call('POST', '/v1/network/posts', tok.amahle, { kind: 'news', body: 'Hello there' })).status).toBe(403);
    expect((await t.call('POST', '/v1/network/posts', tok.control, { kind: 'news', body: 'Hello there' })).status).toBe(403);
  });

  it('drivers, admin and control room read the feed; riders cannot', async () => {
    const feed = await t.call('GET', '/v1/network/posts', tok.sipho);
    expect(feed.body[0]).toMatchObject({ id: postId, author: 'Thabo Mokoena', helpful_count: 0 });
    expect((await t.call('GET', '/v1/network/posts', tok.control)).status).toBe(200);
    expect((await t.call('GET', '/v1/network/posts', tok.admin)).status).toBe(200);
    expect((await t.call('GET', '/v1/network/posts', tok.amahle)).status).toBe(403);
  });

  it('drivers mark a post helpful', async () => {
    expect((await t.call('POST', `/v1/network/posts/${postId}/helpful`, tok.sipho)).body).toEqual({ id: postId, helpful_count: 1 });
    expect((await t.call('POST', `/v1/network/posts/${postId}/helpful`, tok.naledi)).body.helpful_count).toBe(2);
    expect((await t.call('POST', `/v1/network/posts/${postId}/helpful`, tok.admin)).status).toBe(403);
    expect((await t.call('POST', `/v1/network/posts/${NO_SUCH_ID}/helpful`, tok.sipho)).status).toBe(404);
  });

  it('admin hides and restores a post; each action is recorded', async () => {
    expect((await t.call('POST', `/v1/admin/network/${postId}/moderate`, tok.thabo, { action: 'hide' })).status).toBe(403);
    expect((await t.call('POST', `/v1/admin/network/${postId}/moderate`, tok.admin, { action: 'delete' })).status).toBe(400);
    const h = await t.call('POST', `/v1/admin/network/${postId}/moderate`, tok.admin, { action: 'hide', reason: 'Unverified' });
    expect(h.body).toEqual({ id: postId, status: 'hidden' });
    expect((await t.call('GET', '/v1/network/posts', tok.sipho)).body.map((p: any) => p.id)).not.toContain(postId);
    await t.call('POST', `/v1/admin/network/${postId}/moderate`, tok.admin, { action: 'restore' });
    expect((await t.call('GET', '/v1/network/posts', tok.sipho)).body.map((p: any) => p.id)).toContain(postId);
    const acts = await rows('SELECT action, reason, moderator_id FROM moderation_actions WHERE post_id = $1 ORDER BY created_at', [postId]);
    expect(acts).toEqual([{ action: 'hide', reason: 'Unverified', moderator_id: ids.admin }, { action: 'restore', reason: null, moderator_id: ids.admin }]);
    expect((await t.call('POST', `/v1/admin/network/${NO_SUCH_ID}/moderate`, tok.admin, { action: 'hide' })).status).toBe(404);
  });

  it('admin broadcasts an alert; every signed-in user can read it', async () => {
    expect((await t.call('POST', '/v1/admin/alerts', tok.amahle, { audience: 'all', title: 'Hi', body: 'Hello' })).status).toBe(403);
    expect((await t.call('POST', '/v1/admin/alerts', tok.admin, { audience: 'everyone', title: 'Hi', body: 'Hello' })).status).toBe(400);
    const a = await t.call('POST', '/v1/admin/alerts', tok.admin, { audience: 'all', title: 'Load-shedding stage 4', body: 'Traffic lights out in Sandton. Drive with care.' });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ audience: 'all', title: 'Load-shedding stage 4', created_by: ids.admin });
    expect(t.events.some((e) => e.channel === 'broadcast' && e.event.type === 'alert' && e.event.id === a.body.id)).toBe(true);
    const list = await t.call('GET', '/v1/alerts', tok.amahle);
    expect(list.body[0]).toMatchObject({ id: a.body.id, title: 'Load-shedding stage 4' });
    expect((await t.call('GET', '/v1/alerts')).status).toBe(401);
  });
});

describe('corporate portal', () => {
  let acme: string, beta: string, salesId: string;

  it('only FUO admins create company accounts; an admin phone becomes the company admin', async () => {
    expect((await t.call('POST', '/v1/corporate/orgs', tok.corporate, { name: 'Sneaky Ltd', billingEmail: 'a@b.co' })).status).toBe(403);
    expect((await t.call('POST', '/v1/corporate/orgs', tok.admin, { name: 'Beta', billingEmail: 'not-an-email' })).status).toBe(400);
    const r = await t.call('POST', '/v1/corporate/orgs', tok.admin, { name: 'Beta Logistics', billingEmail: 'billing@beta.example.com', creditLimitCents: 100000, adminPhone: '071 555 0132' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: 'Beta Logistics', credit_limit_cents: 100000 });
    beta = r.body.id;
    expect(await rows('SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2', [beta, ids.kagiso])).toEqual([{ role: 'admin' }]);
    expect(await rows('SELECT org_id FROM travel_policies WHERE org_id = $1', [beta])).toHaveLength(1);
    const k = await t.otpLogin('+27715550132');
    expect(k.roles).toContain('corporate_admin');
    tok.kagisoCorp = k.accessToken;
    acme = (await t.call('GET', '/v1/corporate/orgs', tok.corporate)).body.find((o: any) => o.name.startsWith('Acme')).id;
    expect((await t.call('GET', '/v1/corporate/orgs', tok.kagisoCorp)).body.map((o: any) => o.id)).toEqual([beta]);
  });

  it('a company admin cannot read or change another company', async () => {
    expect((await t.call('GET', `/v1/corporate/orgs/${beta}/members`, tok.corporate)).status).toBe(403);
    expect((await t.call('GET', `/v1/corporate/orgs/${beta}/trips`, tok.corporate)).status).toBe(403);
    expect((await t.call('POST', `/v1/corporate/orgs/${beta}/cost-centres`, tok.corporate, { code: 'X', name: 'X' })).status).toBe(403);
    expect((await t.call('PUT', `/v1/corporate/orgs/${beta}/policy`, tok.corporate, { allowedClasses: ['saver'], maxFareCents: null, earliestHour: null, latestHour: null })).status).toBe(403);
    expect((await t.call('POST', `/v1/corporate/orgs/${beta}/members`, tok.corporate, { phone: '+27825550101' })).status).toBe(403);
    expect((await t.call('GET', `/v1/corporate/orgs/${acme}/members`, tok.kagisoCorp)).status).toBe(403);
    expect((await t.call('GET', `/v1/corporate/orgs/${beta}/members`, tok.kagisoCorp)).body.map((m: any) => m.phone)).toEqual(['+27715550132']);
    expect((await t.call('GET', `/v1/corporate/orgs/${beta}/members`, tok.amahle)).status).toBe(403);
  });

  it('cost centres: add one; codes are unique per company', async () => {
    const r = await t.call('POST', `/v1/corporate/orgs/${acme}/cost-centres`, tok.corporate, { code: 'SALES', name: 'Sales team' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ org_id: acme, code: 'SALES', name: 'Sales team' });
    salesId = r.body.id;
    expect((await t.call('POST', `/v1/corporate/orgs/${acme}/cost-centres`, tok.corporate, { code: 'SALES', name: 'Again' })).status).toBe(409);
    expect((await t.call('POST', `/v1/corporate/orgs/${acme}/cost-centres`, tok.corporate, { code: '', name: 'Empty' })).status).toBe(400);
  });

  it('members: add an employee by phone with a cost centre', async () => {
    const r = await t.call('POST', `/v1/corporate/orgs/${acme}/members`, tok.corporate, { phone: '083 555 0177', workEmail: 'priya@acme.example.com', costCentreCode: 'SALES' });
    expect(r.body).toEqual({ ok: true });
    const none = await t.call('POST', `/v1/corporate/orgs/${acme}/members`, tok.corporate, { phone: '+27829999999' });
    expect(none.status).toBe(404);
    expect((await t.call('POST', `/v1/corporate/orgs/${acme}/members`, tok.corporate, { phone: '+27835550177', role: 'owner' })).status).toBe(400);
    const list = (await t.call('GET', `/v1/corporate/orgs/${acme}/members`, tok.corporate)).body;
    expect(list.find((m: any) => m.id === ids.priya)).toMatchObject({ role: 'member', work_email: 'priya@acme.example.com', cost_centre: 'SALES' });
    expect(list.map((m: any) => m.full_name)).toEqual(expect.arrayContaining(['Acme Travel Manager', 'Amahle Zulu', 'Priya Naidoo']));
  });

  it('travel policy: update and audit', async () => {
    expect((await t.call('PUT', `/v1/corporate/orgs/${acme}/policy`, tok.corporate, { allowedClasses: [], maxFareCents: null, earliestHour: null, latestHour: null })).status).toBe(400);
    expect((await t.call('PUT', `/v1/corporate/orgs/${acme}/policy`, tok.corporate, { allowedClasses: ['economy'], maxFareCents: null, earliestHour: 25, latestHour: null })).status).toBe(400);
    const r = await t.call('PUT', `/v1/corporate/orgs/${acme}/policy`, tok.corporate,
      { allowedClasses: ['economy', 'premium'], maxFareCents: 80000, earliestHour: null, latestHour: null, requiresReason: false });
    expect(r.body).toMatchObject({ org_id: acme, allowed_classes: ['economy', 'premium'], max_fare_cents: 80000 });
    const a = (await t.call('GET', `/v1/admin/audit?entity=organisation&entityId=${acme}`, tok.admin)).body[0];
    expect(a).toMatchObject({ action: 'org.policy_changed', actor: 'Acme Travel Manager' });
  });

  it('company trips and the monthly invoice are empty before any ride', async () => {
    expect((await t.call('GET', `/v1/corporate/orgs/${acme}/trips`, tok.corporate)).body).toEqual([]);
    expect((await t.call('GET', `/v1/corporate/orgs/${acme}/trips?from=2026-13-01`, tok.corporate)).status).toBe(400);
    expect((await t.call('POST', `/v1/corporate/orgs/${acme}/invoices`, tok.corporate, { month: '2026-12' })).status).toBe(403);   // FUO admin only
    expect((await t.call('POST', `/v1/corporate/orgs/${acme}/invoices`, tok.admin, { month: 'December' })).status).toBe(400);
  });

  describe('a company ride end to end', () => {
    let trip: any;

    it('employee books on the company account; the trip shows as live in the control room', async () => {
      expect((await t.call('POST', '/v1/driver/online', tok.naledi, at('d2'))).body).toEqual({ online: true });
      const q = await t.call('POST', '/v1/quotes', tok.priya, { rideClass: 'economy', stops: [{ ...at('d2'), address: 'Near Naledi' }, place('sandton')] });
      expect(q.status).toBe(200);
      const r = await t.call('POST', '/v1/trips', tok.priya, { quoteId: q.body.quoteId, orgId: acme, costCentreId: salesId });
      expect(r.status).toBe(200);
      trip = r.body;
      const offer = (await t.call('GET', '/v1/driver/offer', tok.naledi)).body;
      expect(offer.trip_id).toBe(trip.id);
      await t.call('POST', `/v1/offers/${offer.id}/accept`, tok.naledi);
      const live = await t.call('GET', '/v1/control/live-trips', tok.control);
      expect(live.status).toBe(200);
      expect(live.body.find((x: any) => x.id === trip.id)).toMatchObject({ ref: trip.ref, status: 'accepted', ride_class: 'economy' });
      expect((await t.call('GET', '/v1/control/live-trips', tok.admin)).status).toBe(200);
      expect((await t.call('GET', '/v1/control/live-trips', tok.naledi)).status).toBe(403);
    });

    it('driver finishes the ride; it leaves the live list', async () => {
      const pin = (await t.call('GET', `/v1/trips/${trip.id}`, tok.priya)).body.pin;
      await t.call('POST', `/v1/trips/${trip.id}/arrived`, tok.naledi);
      expect((await t.call('POST', `/v1/trips/${trip.id}/start`, tok.naledi, { pin })).body.status).toBe('in_progress');
      await t.call('POST', '/v1/driver/location', tok.naledi, place('sandton'));   // the driver reaches the drop-off ("complete" checks the GPS)
      const done = await t.call('POST', `/v1/trips/${trip.id}/complete`, tok.naledi, { waitedUntilInside: false });
      expect(done.body.payment.status).toBe('succeeded');
      trip = done.body.trip;
      expect((await t.call('GET', '/v1/control/live-trips', tok.control)).body.map((x: any) => x.id)).not.toContain(trip.id);
    });

    it('GET /v1/trips lists the ride for both rider and driver', async () => {
      const mine = (await t.call('GET', '/v1/trips', tok.priya)).body;
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ id: trip.id, status: 'completed', ride_class: 'economy', dropoff_address: 'Sandton City', total_cents: trip.fareCents });
      expect((await t.call('GET', '/v1/trips', tok.naledi)).body.map((x: any) => x.id)).toContain(trip.id);
      expect((await t.call('GET', '/v1/trips', tok.amahle)).body.map((x: any) => x.id)).not.toContain(trip.id);
    });

    it('GET /v1/driver/earnings counts today’s trip and the 80% owed', async () => {
      const e = (await t.call('GET', '/v1/driver/earnings', tok.naledi)).body;
      expect(e.today.trips).toBe(1);
      expect(Number(e.today.fares)).toBe(trip.fareCents);
      expect(e.owedCents).toBe(Math.floor((trip.fareCents * 8000 + 5000) / 10000));
    });

    it('GET /v1/admin/trips lists recent trips and filters by status', async () => {
      const all = (await t.call('GET', '/v1/admin/trips', tok.admin)).body;
      expect(all.find((x: any) => x.id === trip.id)).toMatchObject({ status: 'completed', rider: 'Priya Naidoo', driver: 'Naledi Khumalo', platform_fee_bps: 2000 });
      const done = (await t.call('GET', '/v1/admin/trips?status=completed&limit=5', tok.admin)).body;
      expect(done.length).toBeGreaterThan(0);
      expect(done.every((x: any) => x.status === 'completed')).toBe(true);
      expect((await t.call('GET', '/v1/admin/trips?limit=0', tok.admin)).status).toBe(400);
      expect((await t.call('GET', '/v1/admin/trips', tok.control)).status).toBe(403);
    });

    it('GET /v1/admin/demand shows the request in the heat map (admin or analyst)', async () => {
      const r = await t.call('GET', '/v1/admin/demand?hours=2', tok.analyst);
      expect(r.status).toBe(200);
      expect(r.body.reduce((s: number, c: any) => s + c.requests, 0)).toBeGreaterThanOrEqual(1);
      expect(r.body[0]).toEqual(expect.objectContaining({ cell: expect.any(String), requests: expect.any(Number), unfulfilled: expect.any(Number) }));
      expect((await t.call('GET', '/v1/admin/demand', tok.admin)).status).toBe(200);
      expect((await t.call('GET', '/v1/admin/demand?hours=500', tok.analyst)).status).toBe(400);
      expect((await t.call('GET', '/v1/admin/demand', tok.control)).status).toBe(403);
    });

    it('company trips show the employee and cost centre; other companies see none', async () => {
      const r = (await t.call('GET', `/v1/corporate/orgs/${acme}/trips`, tok.corporate)).body;
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ ref: trip.ref, status: 'completed', employee: 'Priya Naidoo', cost_centre: 'SALES', total_cents: trip.fareCents });
      expect((await t.call('GET', `/v1/corporate/orgs/${acme}/trips?from=2000-01-01&to=2000-01-31`, tok.corporate)).body).toEqual([]);
      expect((await t.call('GET', `/v1/corporate/orgs/${beta}/trips`, tok.kagisoCorp)).body).toEqual([]);
    });

    it('the monthly invoice totals the completed company trips and is audited', async () => {
      const month = new Date().toISOString().slice(0, 7);
      const r = await t.call('POST', `/v1/corporate/orgs/${acme}/invoices`, tok.admin, { month });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ org_id: acme, trip_count: 1, status: 'issued' });
      expect(Number(r.body.total_cents)).toBe(trip.fareCents);
      const again = await t.call('POST', `/v1/corporate/orgs/${acme}/invoices`, tok.admin, { month });
      expect(again.body.id).toBe(r.body.id);                                // re-issuing updates the same invoice
      expect((await t.call('POST', `/v1/corporate/orgs/${beta}/invoices`, tok.admin, { month })).body.trip_count).toBe(0);
      const a = (await t.call('GET', `/v1/admin/audit?entity=organisation&entityId=${acme}`, tok.admin)).body[0];
      expect(a).toMatchObject({ action: 'org.invoice_issued', data: { month } });
    });
  });
});
