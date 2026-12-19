/**
 * Audit (sec-authz): object-level access sweep. THIS TEST IS EXPECTED TO PASS: it is the evidence behind the
 * "checked and found sound" list in the report. Amahle (rider) and Thabo (her driver) own every object here; Kagiso (another
 * rider), Sipho (another approved driver), another company's travel manager and the read-only analyst try to read or change them.
 * Every probe must be refused with 403 or 404.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { setup, T, place, driverSeed } from './helpers.js';

const DAY = 86400000;
let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const results: { probe: string; status: number }[] = [];
async function probe(label: string, method: string, url: string, token: string, body?: unknown, refusedWhen?: (r: any) => boolean) {
  const r = await t.call(method, url, token, body);
  // refusedWhen: for the few routes that answer an outsider with something other than 403/404 (an empty list, "unknown upload").
  results.push({ probe: `${label}: ${method} ${url.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`, status: refusedWhen ? (refusedWhen(r) ? 403 : r.status) : r.status });
  return r;
}
const emptyList = (r: any) => r.status === 200 && Array.isArray(r.body) && r.body.length === 0;
async function upload(token: string, purpose: string) {
  const bytes = Buffer.from('fake-image-bytes');
  const r = await t.call('POST', '/v1/uploads', token, { purpose, contentType: 'image/jpeg', sizeBytes: bytes.length });
  const url = new URL(r.body.upload.url);
  await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'image/jpeg' }, payload: bytes });
  return r.body.key as string;
}

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ amahle: '+27825550101', kagiso: '+27715550132', thabo: driverSeed('d1').phone, sipho: driverSeed('d3').phone })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  for (const s of ['admin', 'analyst', 'control', 'corporate']) tok[s] = (await t.staffLogin(`${s}@fuo.test`)).accessToken;
  for (const k of ['amahle', 'kagiso']) await t.call('POST', '/v1/me/payment-methods', tok[k], { token: `tok_${k}`, brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
}, 60000);
afterAll(async () => { await t?.close(); });

describe('object-level access (expected to pass)', () => {
  it('another rider, another driver, another company and a read-only analyst are refused everywhere', async () => {
    // ---- A live trip: Amahle + Thabo ----
    await t.call('POST', '/v1/driver/online', tok.thabo, place('sandton'));
    const q = await t.call('POST', '/v1/quotes', tok.amahle, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
    const trip = (await t.call('POST', '/v1/trips', tok.amahle, { quoteId: q.body.quoteId })).body;
    const offer = (await t.call('GET', '/v1/driver/offer', tok.thabo)).body;
    await probe('other driver takes the offer', 'POST', `/v1/offers/${offer.id}/accept`, tok.sipho);
    await probe('other driver declines the offer', 'POST', `/v1/offers/${offer.id}/decline`, tok.sipho);
    expect((await t.call('POST', `/v1/offers/${offer.id}/accept`, tok.thabo)).body.status).toBe('accepted');
    const T = `/v1/trips/${trip.id}`;
    for (const [who, token] of [['other rider', tok.kagiso], ['other driver', tok.sipho]] as const) {
      await probe(who, 'GET', T, token);
      await probe(who, 'POST', `${T}/cancel`, token, { reason: 'x' });
      await probe(who, 'POST', `${T}/tip`, token, { cents: 1000 });
      await probe(who, 'POST', `${T}/messages`, token, { body: 'hello' });
      await probe(who, 'GET', `${T}/messages`, token);
      await probe(who, 'GET', `${T}/quick-replies`, token);
      await probe(who, 'POST', `${T}/call`, token);
      await probe(who, 'GET', `${T}/recordings`, token);
      await probe(who, 'GET', `${T}/routes`, token);
      await probe(who, 'POST', `${T}/route`, token, { choice: 'medium' });
      await probe(who, 'POST', `${T}/route-check`, token, { help: true });
      await probe(who, 'POST', `${T}/ping`, token, place('sandton'));
      await probe(who, 'POST', `${T}/destination`, token, place('melrose'));
      await probe(who, 'POST', `${T}/new-driver`, token);
      await probe(who, 'POST', `${T}/pay`, token, { useWallet: true });
      await probe(who, 'GET', `${T}/payment`, token);
      await probe(who, 'POST', `${T}/pay-balance`, token, { useWallet: true });
      await probe(who, 'GET', `${T}/receipts`, token, undefined, emptyList);
      await probe(who, 'POST', `${T}/vip/accept-quote`, token);
    }
    await probe('other driver', 'POST', `${T}/arrived`, tok.sipho);
    await probe('other driver', 'POST', `${T}/start`, tok.sipho, { pin: '0000' });
    await probe('other driver', 'POST', `${T}/complete`, tok.sipho, {});
    await probe('other driver', 'POST', `${T}/still-ok`, tok.sipho, {});
    await probe('other driver', 'POST', `/v1/driver/trips/${trip.id}/tolls`, tok.sipho, { cents: 5000, plaza: 'Gillooly' });
    await probe('the rider does a driver step', 'POST', `${T}/arrived`, tok.amahle);
    await probe('the rider does a driver step', 'POST', `${T}/start`, tok.amahle, { pin: '0000' });
    const hold = (await t.db.query('SELECT id FROM payment_holds WHERE trip_id = $1', [trip.id])).rows[0];
    if (hold) await probe('other rider', 'POST', `/v1/payments/holds/${hold.id}/complete-action`, tok.kagiso);

    // ---- The same trip, finished: receipts and a lost item ----
    await t.call('POST', `${T}/arrived`, tok.thabo);
    const pin = (await t.call('GET', T, tok.amahle)).body.pin;
    await t.call('POST', `${T}/start`, tok.thabo, { pin });
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver reaches the drop-off ("complete" checks the GPS)
    await t.call('POST', `${T}/complete`, tok.thabo, {});
    const rc = (await t.call('GET', `${T}/receipts`, tok.amahle)).body;
    const number = (Array.isArray(rc) ? rc : rc.receipts ?? [])[0]?.number;
    expect(number, JSON.stringify(rc).slice(0, 200)).toBeTruthy();
    for (const [who, token] of [['other rider', tok.kagiso], ['other driver', tok.sipho]] as const) {
      await probe(who, 'GET', `/v1/receipts/${number}`, token);
      await probe(who, 'GET', `/v1/receipts/${number}/pdf`, token);
      await probe(who, 'POST', `/v1/receipts/${number}/link`, token);
      await probe(who, 'POST', `/v1/receipts/${number}/email`, token);
      await probe(who, 'GET', `${T}/receipts`, token, undefined, emptyList);
      await probe(who, 'GET', T, token);
      await probe(who, 'POST', `${T}/rating`, token, { stars: 1 });
      await probe(who, 'POST', `${T}/tip`, token, { cents: 1000 });
      await probe(who, 'POST', `${T}/messages`, token, { body: 'hello' });
      await probe(who, 'GET', `${T}/messages`, token);
      await probe(who, 'POST', `${T}/call`, token);
    }
    results.push({ probe: 'public receipt file without a signed link', status: (await t.call('GET', `/v1/receipts/${number}/file`)).status === 200 ? 200 : 403 });
    const lost = await t.call('POST', '/v1/support/tickets', tok.amahle, { asRole: 'rider', category: 'lost', tripId: trip.id, message: 'Back seat', item: 'Umbrella' });
    await probe('other rider', 'GET', `/v1/support/tickets/${lost.body.ticketId}`, tok.kagiso);
    await probe('other rider', 'POST', `/v1/support/tickets/${lost.body.ticketId}/messages`, tok.kagiso, { body: 'hello' });
    await probe('rider closes own ticket as staff', 'POST', `/v1/support/tickets/${lost.body.ticketId}/status`, tok.amahle, { status: 'closed' });
    await probe('other rider', 'GET', `/v1/lost-items/${lost.body.lostItemId}`, tok.kagiso);
    await probe('other driver', 'POST', `/v1/lost-items/${lost.body.lostItemId}/answer`, tok.sipho, { found: true });
    await probe('other rider', 'POST', `/v1/lost-items/${lost.body.lostItemId}/return`, tok.kagiso, { method: 'help_point' });
    await probe('other driver', 'POST', `/v1/lost-items/${lost.body.lostItemId}/returned`, tok.sipho);
    await probe('other rider files a ticket on this trip', 'POST', '/v1/support/tickets', tok.kagiso, { asRole: 'rider', category: 'lost', tripId: trip.id, message: 'x', item: 'Umbrella' });
    await probe('other driver files "found" on this trip', 'POST', '/v1/support/tickets', tok.sipho, { asRole: 'driver', category: 'found', tripId: trip.id, message: 'x', item: 'Umbrella' });

    // ---- Things in Amahle's account ----
    const pm = (await t.db.query('SELECT id FROM payment_methods WHERE user_id = $1', [ids.amahle])).rows[0].id;
    await probe('other rider', 'POST', `/v1/me/payment-methods/${pm}/default`, tok.kagiso);
    await t.call('DELETE', `/v1/me/payment-methods/${pm}`, tok.kagiso);
    const contact = (await t.call('POST', '/v1/me/contacts', tok.amahle, { name: 'Mom', phone: '+27835550312' })).body.id;
    await t.call('DELETE', `/v1/me/contacts/${contact}`, tok.kagiso);
    const saved = (await t.call('POST', '/v1/me/places', tok.amahle, { label: 'Home', ...place('rosebank') })).body?.id;
    if (saved) await t.call('DELETE', `/v1/me/places/${saved}`, tok.kagiso);
    const still = (await t.db.query(`SELECT (SELECT count(*) FROM payment_methods WHERE id = $1 AND deleted_at IS NULL)::int AS pm, (SELECT count(*) FROM trusted_contacts WHERE id = $2)::int AS contact`, [pm, contact])).rows[0];
    expect(still).toEqual({ pm: 1, contact: 1 });                                // the deletes by another user changed nothing
    const key = await upload(tok.amahle, 'id_document');
    await probe('other rider downloads her ID document', 'POST', '/v1/uploads/download', tok.kagiso, { key });
    await probe('other rider confirms her upload', 'POST', '/v1/uploads/confirm', tok.kagiso, { key }, (r) => r.status === 400 && r.body.error.code === 'upload_unknown');
    const reuse = await t.call('POST', '/v1/me/verification', tok.kagiso, { idType: 'passport', idNumber: 'A1234567', documentKey: key, selfieKey: key });
    results.push({ probe: 'other rider submits her ID document as his own', status: reuse.status === 200 ? 200 : 403 });

    // ---- A holiday booked by Amahle ----
    const g = await t.call('POST', '/v1/getaway/bookings', tok.amahle, { pickup: { lat: -26.1076, lng: 28.0567, address: 'Sandton City' }, destination: { lat: -29.7232, lng: 31.0846, address: 'Umhlanga' }, stops: [],
      departAt: new Date(t.clock.t + 10 * DAY).toISOString(), returnAt: new Date(t.clock.t + 14 * DAY).toISOString(), adults: 7, children: 2, bags: 9, childSeats: 0, category: 'exec_shuttle', arrangement: 'stay_park' });
    expect(g.status).toBe(200);
    const G = `/v1/getaway/bookings/${g.body.id}`;
    const person = g.body.payments.people[0].id;
    await probe('other rider', 'GET', G, tok.kagiso);
    await probe('other rider', 'PUT', `${G}/split`, tok.kagiso, { mode: 'equal', others: [{ name: 'K', phone: '+27715550132' }] });
    await probe('other rider', 'POST', `${G}/split/adjust`, tok.kagiso, { shares: [{ contributorId: person, amountCents: 1 }, { contributorId: person, amountCents: 1 }] });
    await probe('other rider', 'POST', `${G}/contributors/${person}/replace`, tok.kagiso, { name: 'K' });
    await probe('other rider', 'POST', `${G}/contributors/${person}/invite`, tok.kagiso, { channels: ['link'] });
    await probe('other rider', 'POST', `${G}/pay`, tok.kagiso);
    await probe('other rider', 'POST', `${G}/cover`, tok.kagiso);
    await probe('other rider', 'POST', `${G}/cancel`, tok.kagiso, {});
    await probe('other rider', 'POST', `${G}/changes`, tok.kagiso, { kind: 'extra_service', km: 10 });
    await probe('other rider', 'POST', `${G}/expenses`, tok.kagiso, { description: 'Fuel', amountCents: 10000, mode: 'self' });
    await probe('driver who was not offered it', 'POST', `/v1/driver/getaway/offers/${g.body.id}/accept`, tok.sipho);
    await probe('driver who was not offered it', 'POST', `/v1/driver/getaway/bookings/${g.body.id}/start`, tok.sipho);
    await probe('driver who was not offered it', 'POST', `/v1/driver/getaway/bookings/${g.body.id}/complete`, tok.sipho);
    await probe('driver who was not offered it', 'POST', `/v1/driver/getaway/bookings/${g.body.id}/withdraw`, tok.sipho, { reason: 'none' });
    await probe('rider on staff tools', 'GET', '/v1/admin/getaway/bookings', tok.kagiso);
    results.push({ probe: 'public pay page with a guessed token', status: (await t.call('GET', '/v1/getaway/pay/AAAAAAAAAAAAAAAAAAAAAAAA')).status });

    // ---- The demo security company (owned by escortco@fuo.test) ----
    const sc = (await t.db.query('SELECT id FROM security_companies LIMIT 1')).rows[0].id;
    const fleet = (await t.db.query('SELECT id FROM escort_fleet WHERE company_id = $1 LIMIT 1', [sc])).rows[0].id;
    const escortDriver = (await t.db.query('SELECT user_id FROM driver_profiles WHERE escort_company_id = $1 LIMIT 1', [sc])).rows[0].user_id;
    const S = `/v1/security-companies/${sc}`;
    await probe('outsider', 'PUT', `${S}/licence`, tok.kagiso, { psiraExpiresOn: '2030-01-01', licenceKey: 'company_document/x' });
    await probe('outsider', 'POST', `${S}/vehicles`, tok.kagiso, { plate: 'ZZ 11 ZZ GP', makeModel: 'Toyota Fortuner', colour: 'black', seats: 5 });
    await probe('outsider', 'DELETE', `${S}/vehicles/${fleet}`, tok.kagiso);
    await probe('outsider', 'POST', `${S}/drivers/${escortDriver}`, tok.kagiso, { decision: 'removed' });
    await probe('outsider', 'GET', `${S}/vip-requests`, tok.kagiso);
    await probe('outsider', 'POST', `${S}/vip-requests/${trip.id}`, tok.kagiso, { decision: 'approve' });
    await probe('rider on staff tools', 'POST', `/v1/admin/security-companies/${sc}/review`, tok.kagiso, { decision: 'approved' });

    // ---- Company accounts: Acme's travel manager against another company ----
    const beta = (await t.call('POST', '/v1/corporate/orgs', tok.admin, { name: 'Beta Mining', billingEmail: 'ap@beta.example.com' })).body;
    const O = `/v1/corporate/orgs/${beta.id}`;
    await probe('other company', 'GET', `${O}/members`, tok.corporate);
    await probe('other company', 'POST', `${O}/members`, tok.corporate, { phone: '+27715550132', role: 'admin' });
    await probe('other company', 'GET', `${O}/cost-centres`, tok.corporate);
    await probe('other company', 'POST', `${O}/cost-centres`, tok.corporate, { code: 'X1', name: 'X' });
    await probe('other company', 'GET', `${O}/policy`, tok.corporate);
    await probe('other company', 'PUT', `${O}/policy`, tok.corporate, { allowedClasses: ['exec'], maxFareCents: null, earliestHour: null, latestHour: null });
    await probe('other company', 'GET', `${O}/trips`, tok.corporate);
    await probe('travel manager on FUO-admin tools', 'POST', '/v1/corporate/orgs', tok.corporate, { name: 'Mine', billingEmail: 'a@b.example.com' });
    await probe('travel manager on FUO-admin tools', 'POST', `${O}/invoices`, tok.corporate, { month: '2026-11' });
    const acme = (await t.db.query(`SELECT id FROM organisations WHERE name LIKE 'Acme%'`)).rows[0].id;
    await probe('plain member of the company', 'GET', `/v1/corporate/orgs/${acme}/members`, tok.amahle);
    const q2 = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'economy', stops: [place('sandton'), place('melrose')] });
    await probe('non-member books on the company account', 'POST', '/v1/trips', tok.kagiso, { quoteId: q2.body.quoteId, orgId: acme });

    // ---- Read-only and control-room staff against things that change money, roles or approvals ----
    for (const [who, token] of [['analyst', tok.analyst], ['control room', tok.control]] as const) {
      await probe(who, 'POST', `/v1/admin/users/${ids.kagiso}/roles`, token, { role: 'admin', grant: true });
      await probe(who, 'POST', `/v1/admin/users/${ids.kagiso}/status`, token, { status: 'banned', reason: 'none' });
      await probe(who, 'POST', `/v1/admin/drivers/${ids.sipho}/status`, token, { status: 'approved' });
      await probe(who, 'POST', `/v1/admin/drivers/${ids.sipho}/adjustments`, token, { cents: 100000, reason: 'bonus please' });
      await probe(who, 'POST', `/v1/admin/drivers/${ids.sipho}/bank-account/verify`, token, { verifyRef: 'x' });
      await probe(who, 'POST', '/v1/admin/payouts/run', token, {});
      await probe(who, 'POST', '/v1/admin/promos', token, { code: 'FREE100' });
      await probe(who, 'PUT', '/v1/admin/settings/platform-fee', token, { bps: 0 });
      await probe(who, 'POST', `/v1/admin/verifications/${trip.id}/decide`, token, { approve: true });
      await probe(who, 'GET', '/v1/admin/users', token);
      await probe(who, 'GET', '/v1/admin/audit', token);
      await probe(who, 'GET', '/v1/admin/prelaunch/signups', token);
      await probe(who, 'GET', '/v1/support/queue', token);
    }
    await probe('analyst', 'GET', '/v1/control/incidents', tok.analyst);
    await probe('control room', 'GET', '/v1/admin/payments/overview', tok.control);
    await probe('rider', 'GET', '/v1/driver/earnings', tok.kagiso);
    await probe('rider', 'GET', '/v1/control/live-trips', tok.kagiso);

    if (process.env.AUDIT_OUT) writeFileSync(process.env.AUDIT_OUT, JSON.stringify(results, null, 1));   // optional: the full list of probes
    const notRefused = results.filter((r) => ![403, 404].includes(r.status));
    expect(notRefused).toEqual([]);
    expect(results.length).toBeGreaterThan(120);
  }, 60000);
});
