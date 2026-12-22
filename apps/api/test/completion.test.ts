/**
 * Tests for the features added to finish the platform: uploads, identity checks, help desk and lost items,
 * split fares, masked calls, chat, flights, voice booking, Drive My Car, recordings, payouts, POPIA,
 * push devices, background jobs and metrics. Same real PostgreSQL + Redis as integration.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';
import { deliverQueued } from '../src/modules/notifications/worker.js';
import { backgroundTick, applyRetention } from '../src/jobs.js';
import { buildApp } from '../src/app.js';
import { decrypt } from '../src/lib/crypto.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

/** A valid South African ID number (Luhn check digit) for a date of birth and gender. */
function saId(dob: string, gender: 'female' | 'male', serial = 123) {
  const base = dob.slice(2).replace(/-/g, '') + String((gender === 'male' ? 5000 : 0) + serial).padStart(4, '0') + '08';
  for (let c = 0; c <= 9; c++) {
    const n = base + c;
    let sum = 0;
    for (let i = 0; i < 13; i++) { let d = Number(n[12 - i]); if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; } sum += d; }
    if (sum % 10 === 0) return n;
  }
  throw new Error('unreachable');
}

/** Ask for a signed link, upload bytes to it (local storage), and return the key. */
async function upload(token: string, purpose: string, contentType = 'image/jpeg', bytes = Buffer.from('fake-image-bytes')) {
  const r = await t.call('POST', '/v1/uploads', token, { purpose, contentType, sizeBytes: bytes.length });
  expect(r.status).toBe(200);
  const url = new URL(r.body.upload.url);
  const put = await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': contentType }, payload: bytes });
  expect(put.statusCode).toBe(200);
  return r.body.key as string;
}

/** Book and accept a ride; returns the trip and its PIN. */
async function bookAndAccept(rider: string, driver: string, rideClass: string, stops: any[], extra: Record<string, unknown> = {}) {
  const q = await t.call('POST', '/v1/quotes', tok[rider], { rideClass, stops });
  expect(q.status).toBe(200);
  const trip = await t.call('POST', '/v1/trips', tok[rider], { quoteId: q.body.quoteId, ...extra });
  expect(trip.status).toBe(200);
  const offer = await t.call('GET', '/v1/driver/offer', tok[driver]);
  expect(offer.body?.trip_id).toBe(trip.body.id);
  expect((await t.call('POST', `/v1/offers/${offer.body.id}/accept`, tok[driver])).body.status).toBe('accepted');
  const pin = (await t.call('GET', `/v1/trips/${trip.body.id}`, tok[rider])).body.pin;
  return { trip: trip.body, quote: q.body, pin, offer: offer.body };
}
/** The driver's phone reports a fix at the trip's pickup or drop-off ("arrived" and "complete" check where the driver is). */
async function driveTo(driver: string, tripId: string, end: 'pickup' | 'dropoff') {
  const p = (await t.db.query(`SELECT ST_Y(${end}::geometry) AS lat, ST_X(${end}::geometry) AS lng FROM trips WHERE id = $1`, [tripId])).rows[0];
  await t.call('POST', '/v1/driver/location', tok[driver], { lat: p.lat, lng: p.lng });
}
async function startAndFinish(driver: string, tripId: string, pin: string) {
  await driveTo(driver, tripId, 'pickup');
  expect((await t.call('POST', `/v1/trips/${tripId}/arrived`, tok[driver])).body.status).toBe('arrived');
  expect((await t.call('POST', `/v1/trips/${tripId}/start`, tok[driver], { pin })).body.status).toBe('in_progress');
  await driveTo(driver, tripId, 'dropoff');
  const done = await t.call('POST', `/v1/trips/${tripId}/complete`, tok[driver], {});
  expect(done.status).toBe(200);
  return done.body;
}

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ amahle: '+27825550101', kagiso: '+27715550132', priya: '+27835550177', daniel: '+27605550190',
    thabo: '+27795550111', sipho: '+27615550133', themba: '+27735550226', andile: '+27745550227', mpho: '+27765550228' })) {
    const r = await t.otpLogin(phone);
    tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  for (const s of ['admin', 'control']) tok[s] = (await t.staffLogin(`${s}@fuo.test`)).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.amahle, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/me/payment-methods', tok.priya, { token: 'tok_amex_0005', brand: 'Amex', last4: '0005', expMonth: 5, expYear: 2030 });
  await t.call('POST', '/v1/me/payment-methods', tok.kagiso, { token: 'tok_mc_5555', brand: 'Mastercard', last4: '5555', expMonth: 1, expYear: 2030 });
});
afterAll(async () => { await t?.close(); });

describe('file uploads', () => {
  it('signed upload link: right type and size only, confirm checks the file is really there', async () => {
    expect((await t.call('POST', '/v1/uploads', tok.amahle, { purpose: 'selfie', contentType: 'application/pdf', sizeBytes: 10 })).body.error.code).toBe('file_type');
    expect((await t.call('POST', '/v1/uploads', tok.amahle, { purpose: 'selfie', contentType: 'image/jpeg', sizeBytes: 6 * 1024 * 1024 })).body.error.code).toBe('file_too_large');
    expect((await t.call('POST', '/v1/uploads', tok.amahle, { purpose: 'driver_document', contentType: 'application/pdf', sizeBytes: 10 })).status).toBe(403);

    const r = await t.call('POST', '/v1/uploads', tok.amahle, { purpose: 'selfie', contentType: 'image/png', sizeBytes: 4 });
    expect((await t.call('POST', '/v1/uploads/confirm', tok.amahle, { key: r.body.key })).body.error.code).toBe('upload_missing');
    const url = new URL(r.body.upload.url);
    const tampered = url.pathname + url.search.replace(/sig=[^&]+/, 'sig=AAAA');
    expect((await t.app.inject({ method: 'PUT', url: tampered, headers: { 'content-type': 'image/png' }, payload: Buffer.from('abcd') })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'image/jpeg' }, payload: Buffer.from('abcd') })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'image/png' }, payload: Buffer.from('abcd') })).statusCode).toBe(200);
    const c = await t.call('POST', '/v1/uploads/confirm', tok.amahle, { key: r.body.key });
    expect(c.body).toMatchObject({ status: 'uploaded', sizeBytes: 4 });

    expect((await t.call('POST', '/v1/uploads/download', tok.kagiso, { key: r.body.key })).status).toBe(403);   // not the owner
    const dl = await t.call('POST', '/v1/uploads/download', tok.admin, { key: r.body.key });               // staff may
    const g = new URL(dl.body.url);
    const file = await t.app.inject({ method: 'GET', url: g.pathname + g.search });
    expect(file.body).toBe('abcd');
    expect(file.headers['cache-control']).toContain('no-store');
  });
});

describe('identity verification (women-only rides depend on it)', () => {
  let newTok = '', newId = '', docId = '';
  it('a new rider is not gender-verified, so women-only booking asks them to verify', async () => {
    const r = await t.otpLogin('+27825550444', { fullName: 'Lindiwe Mokoena' });
    newTok = r.accessToken; newId = r.user.id;
    await t.call('PATCH', '/v1/me', newTok, { gender: 'female' });
    await t.db.query(`UPDATE users SET status = 'active' WHERE id = $1`, [newId]);
    await t.call('POST', '/v1/me/payment-methods', newTok, { token: 'tok_l', brand: 'Visa', last4: '1234', expMonth: 2, expYear: 2031 });
    const q = await t.call('POST', '/v1/quotes', newTok, { rideClass: 'economy', stops: [place('melrose'), place('sandton')], options: { womenOnly: true } });
    expect((await t.call('POST', '/v1/trips', newTok, { quoteId: q.body.quoteId })).body.error.code).toBe('verify_first');
  });

  it('bad ID numbers and under-18s are refused before any provider is called', async () => {
    const doc = await upload(newTok, 'id_document'), selfie = await upload(newTok, 'selfie');
    const bad = saId('1994-03-12', 'female').slice(0, 12) + ((Number(saId('1994-03-12', 'female')[12]) + 1) % 10);
    expect((await t.call('POST', '/v1/me/verification', newTok, { idType: 'sa_id', idNumber: bad, documentKey: doc, selfieKey: selfie })).body.error.code).toBe('id_number');
    expect((await t.call('POST', '/v1/me/verification', newTok, { idType: 'sa_id', idNumber: saId('2012-01-01', 'female'), documentKey: doc, selfieKey: selfie })).body.error.code).toBe('age');
    expect((await t.call('POST', '/v1/me/verification', newTok, { idType: 'sa_id', idNumber: saId('1994-03-12', 'female'), documentKey: selfie, selfieKey: selfie })).body.error.code).toBe('upload_purpose');
  });

  it('a valid SA ID + selfie passes; gender comes from the ID and is then locked', async () => {
    const doc = await upload(newTok, 'id_document'), selfie = await upload(newTok, 'selfie');
    const idNo = saId('1994-03-12', 'female');
    const r = await t.call('POST', '/v1/me/verification', newTok, { idType: 'sa_id', idNumber: idNo, documentKey: doc, selfieKey: selfie });
    expect(r.body.status).toBe('passed');
    const v = await t.call('GET', '/v1/me/verification', newTok);
    expect(v.body).toMatchObject({ verified: true, genderVerified: true });
    expect(v.body.latest.number_last3).toBe(idNo.slice(-3));
    const row = (await t.db.query('SELECT number_enc FROM identity_documents WHERE user_id = $1', [newId])).rows[0];
    expect(row.number_enc).not.toContain(idNo);                                  // encrypted at rest
    expect(decrypt(t.ctx.cfg.DATA_ENCRYPTION_KEY, row.number_enc)).toBe(idNo);
    expect((await t.call('PATCH', '/v1/me', newTok, { gender: 'male' })).body.error.code).toBe('gender_locked');
    expect((await t.call('POST', '/v1/me/verification', newTok, { idType: 'sa_id', idNumber: idNo, documentKey: doc, selfieKey: selfie })).body.error.code).toBe('already_verified');
  });

  it('the same ID on a second account goes to a person; staff approve (four-eyes on own documents)', async () => {
    const other = await t.otpLogin('+27825550445', { fullName: 'Someone Else' });
    const doc = await upload(other.accessToken, 'id_document'), selfie = await upload(other.accessToken, 'selfie');
    const r = await t.call('POST', '/v1/me/verification', other.accessToken, { idType: 'sa_id', idNumber: saId('1994-03-12', 'female'), documentKey: doc, selfieKey: selfie });
    if (r.body.status !== 'review') console.log('DBG', JSON.stringify(r.body));
    expect(r.body.status).toBe('review');
    const queue = await t.call('GET', '/v1/admin/verifications', tok.admin);
    const item = queue.body.find((x: any) => x.user_id === other.user.id);
    expect(item.same_id_on_other_accounts).toBe(1);
    expect(item.id_number).toMatch(/^•••\d{3}$/);                                 // staff never see the full number
    expect((await t.call('GET', '/v1/admin/verifications', tok.amahle)).status).toBe(403);
    docId = item.id;
    expect((await t.call('POST', `/v1/admin/verifications/${docId}/decide`, tok.admin, { approve: false, note: 'ID belongs to another account' })).body.status).toBe('failed');
    expect((await t.call('POST', `/v1/admin/verifications/${docId}/decide`, tok.admin, { approve: true })).status).toBe(409);
  });

  it('passports go to manual review and an approval verifies the person', async () => {
    const p = await t.otpLogin('+27825550446', { fullName: 'Ama Owusu' });
    const doc = await upload(p.accessToken, 'id_document', 'application/pdf'), selfie = await upload(p.accessToken, 'selfie');
    const r = await t.call('POST', '/v1/me/verification', p.accessToken, { idType: 'passport', idNumber: 'G1234567', documentKey: doc, selfieKey: selfie, gender: 'female' });
    if (r.body.status !== 'review') console.log('DBG', JSON.stringify(r.body));
    expect(r.body.status).toBe('review');
    const item = (await t.call('GET', '/v1/admin/verifications', tok.admin)).body.find((x: any) => x.user_id === p.user.id);
    expect((await t.call('POST', `/v1/admin/verifications/${item.id}/decide`, tok.admin, { approve: true })).body.status).toBe('passed');
    expect((await t.call('GET', '/v1/me/verification', p.accessToken)).body.verified).toBe(true);
  });
});

describe('a split fare, chat, quick replies and a masked call on one ride', () => {
  let trip: any, pin: string, quote: any;
  it('booking with a split sends no request until the fare is final', async () => {
    expect((await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'))).body).toEqual({ online: true });
    const b = await bookAndAccept('amahle', 'thabo', 'saver', [place('sandton'), place('rosebank')], { splitWith: ['071 555 0132', '082 555 0101'] });
    trip = b.trip; pin = b.pin; quote = b.quote;
    const rows = (await t.db.query('SELECT payer_phone, status, requested_at FROM fare_splits WHERE trip_id = $1 ORDER BY status', [trip.id])).rows;
    // The booker's own share is recorded as paid; their number in the list is not asked twice.
    expect(rows.map((r) => [r.payer_phone, r.status])).toEqual([['+27825550101', 'paid'], ['+27715550132', 'pending']]);
    expect(rows[1].requested_at).toBeNull();
  });

  it('chat: messages are stored, quick replies depend on who is asking', async () => {
    expect((await t.call('POST', `/v1/trips/${trip.id}/messages`, tok.amahle, { body: 'I am at the main entrance', viaVoice: true })).status).toBe(200);
    expect((await t.call('POST', `/v1/trips/${trip.id}/messages`, tok.thabo, { body: 'Coming, 2 minutes' })).status).toBe(200);
    expect((await t.call('POST', `/v1/trips/${trip.id}/messages`, tok.kagiso, { body: 'hi' })).status).toBe(403);
    const m = await t.call('GET', `/v1/trips/${trip.id}/messages`, tok.thabo);
    expect(m.body.map((x: any) => x.body)).toEqual(['I am at the main entrance', 'Coming, 2 minutes']);
    expect(m.body[0].viaVoice).toBe(true);
    const qr = await t.call('GET', `/v1/trips/${trip.id}/quick-replies`, tok.amahle);
    const qd = await t.call('GET', `/v1/trips/${trip.id}/quick-replies`, tok.thabo);
    expect(qr.body.length).toBeGreaterThan(0);
    expect(qr.body).not.toEqual(qd.body);
  });

  it('masked call connects through FUO during the trip (test mode places no real call)', async () => {
    const r = await t.call('POST', `/v1/trips/${trip.id}/call`, tok.amahle);
    expect(r.body.status).toBe('simulated');
    expect(t.calls.calls.at(-1)).toMatchObject({ from: '+27825550101', to: '+27795550111' });
    expect((await t.call('POST', `/v1/trips/${trip.id}/call`, tok.kagiso)).status).toBe(403);
  });

  it('the friend accepts and authorises their share during the trip (nobody else can accept it for them)', async () => {
    const mine = await t.call('GET', '/v1/me/splits', tok.kagiso);
    const id = mine.body.requests[0].id;
    expect(mine.body.requests[0].status).toBe('pending');
    expect((await t.call('POST', `/v1/splits/${id}/accept`, tok.amahle, {})).status).toBe(403);
    const r = await t.call('POST', `/v1/splits/${id}/accept`, tok.kagiso, {});
    expect(r.body.status).toBe('accepted');
    expect(r.body.note).toContain('temporary hold');
    expect((await t.call('POST', `/v1/splits/${id}/accept`, tok.kagiso, {})).status).toBe(409);
    expect((await t.db.query(`SELECT status FROM payment_holds WHERE split_id = $1`, [id])).rows[0].status).toBe('authorised');
  });

  it('completing captures each share from its own hold; the booker pays only theirs; the driver is credited in full', async () => {
    const done = await startAndFinish('thabo', trip.id, pin);
    const fare = quote.fareCents;
    expect(done.payment.status).toBe('succeeded');
    expect(done.payment.paymentStatus).toBe('payment_successful');
    const share = (await t.db.query(`SELECT share_cents, status FROM fare_splits WHERE trip_id = $1 AND payer_phone = '+27715550132'`, [trip.id])).rows[0];
    expect(share.status).toBe('paid');
    const pi = (await t.db.query(`SELECT amount_cents FROM payment_intents WHERE trip_id = $1 AND user_id = $2`, [trip.id, ids.amahle])).rows[0];
    expect(Number(pi.amount_cents) + Number(share.share_cents)).toBe(quote.totalCents);      // two exact halves of the total
    expect(Math.abs(Number(pi.amount_cents) - Number(share.share_cents))).toBeLessThanOrEqual(1);
    expect(await owed(t.db, `driver_payable:${ids.thabo}`)).toBe(Math.floor((fare * 8000 + 5000) / 10000));
    expect(await owed(t.db, `split_receivable:${trip.id}`)).toBe(0);
    expect((await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced).toBe(true);
  });

  it('calls close after the trip unless a lost item is open', async () => {
    expect((await t.call('POST', `/v1/trips/${trip.id}/call`, tok.amahle)).body.error.code).toBe('call_closed');
  });

  it('declining a share (or not answering before the trip ends) means the booker pays it; the friend is never charged', async () => {
    const b = await bookAndAccept('amahle', 'thabo', 'saver', [place('sandton'), place('melrose')], { splitWith: ['+27715550132'] });
    const id = (await t.call('GET', '/v1/me/splits', tok.kagiso)).body.requests.find((r: any) => r.status === 'pending').id;
    expect((await t.call('POST', `/v1/splits/${id}/decline`, tok.kagiso)).body.status).toBe('declined');
    const done = await startAndFinish('thabo', b.trip.id, b.pin);
    expect(done.payment.status).toBe('succeeded');
    expect((await t.db.query('SELECT status FROM fare_splits WHERE id = $1', [id])).rows[0].status).toBe('booker_charged');
    expect((await t.db.query(`SELECT count(*)::int AS n FROM payment_intents WHERE trip_id = $1 AND user_id = $2`, [b.trip.id, ids.kagiso])).rows[0].n).toBe(0);
    expect((await t.call('POST', `/v1/splits/${id}/accept`, tok.kagiso, {})).status).toBe(409);
    expect(await owed(t.db, `split_receivable:${b.trip.id}`)).toBe(0);
    expect((await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced).toBe(true);
  });
});

describe('help desk and lost items', () => {
  let tripId = '', lostId = '', ticketId = '';
  it('a general question: rider asks, staff reply, the rider sees the reply', async () => {
    const r = await t.call('POST', '/v1/support/tickets', tok.priya, { category: 'acct', message: 'How do I change my number?' });
    expect(r.body.ref).toMatch(/^S-\d+$/);
    ticketId = r.body.ticketId;
    expect((await t.call('GET', `/v1/support/tickets/${ticketId}`, tok.kagiso)).status).toBe(403);
    const q = await t.call('GET', '/v1/support/queue', tok.admin);
    expect(q.body.some((x: any) => x.id === ticketId)).toBe(true);
    expect((await t.call('GET', '/v1/support/queue', tok.priya)).status).toBe(403);
    expect((await t.call('POST', `/v1/support/tickets/${ticketId}/messages`, tok.admin, { body: 'Go to Account, then Phone number.' })).status).toBe(200);
    const mine = await t.call('GET', `/v1/support/tickets/${ticketId}`, tok.priya);
    expect(mine.body.messages).toHaveLength(2);
    expect(mine.body.status).toBe('waiting_on_user');
    expect((await t.call('POST', `/v1/support/tickets/${ticketId}/status`, tok.admin, { status: 'closed' })).status).toBe(200);
    expect((await t.call('POST', `/v1/support/tickets/${ticketId}/messages`, tok.priya, { body: 'thanks' })).body.error.code).toBe('ticket_closed');
    expect((await t.call('GET', '/v1/support/tickets', tok.priya)).body).toHaveLength(1);
  });

  it('lost item: needs a completed trip, the driver confirms, delivery R40 goes 100% to the driver', async () => {
    const trips = (await t.call('GET', '/v1/trips', tok.amahle)).body;
    tripId = trips.find((x: any) => x.status === 'completed').id;
    expect((await t.call('POST', '/v1/support/tickets', tok.amahle, { category: 'lost', message: 'Left my umbrella' })).body.error.code).toBe('trip_required');
    const r = await t.call('POST', '/v1/support/tickets', tok.amahle, { category: 'lost', tripId, item: 'Blue umbrella', message: 'Left it on the back seat' });
    lostId = r.body.lostItemId;
    expect(lostId).toBeTruthy();
    expect((await t.call('POST', `/v1/lost-items/${lostId}/return`, tok.amahle, { method: 'delivery' })).body.error.code).toBe('not_found_yet');
    expect((await t.call('POST', `/v1/lost-items/${lostId}/answer`, tok.sipho, { found: true })).status).toBe(403);
    expect((await t.call('POST', `/v1/lost-items/${lostId}/answer`, tok.thabo, { found: true })).status).toBe(200);
    // While the item is being returned, the rider can call the driver through FUO.
    expect((await t.call('POST', `/v1/trips/${tripId}/call`, tok.amahle)).body.status).toBe('simulated');
    const before = await owed(t.db, `driver_payable:${ids.thabo}`);
    expect((await t.call('POST', `/v1/lost-items/${lostId}/return`, tok.amahle, { method: 'delivery' })).status).toBe(200);
    expect(await owed(t.db, `driver_payable:${ids.thabo}`)).toBe(before + 4000);
    expect((await t.call('POST', `/v1/lost-items/${lostId}/returned`, tok.thabo)).status).toBe(200);
    expect((await t.call('GET', `/v1/lost-items/${lostId}`, tok.amahle)).body.status).toBe('returned');
    expect((await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced).toBe(true);
  });

  it('a safety ticket also raises an incident for the control room', async () => {
    const r = await t.call('POST', '/v1/support/tickets', tok.amahle, { category: 'safety', tripId, message: 'The driver made me uncomfortable' });
    expect(r.status).toBe(200);
    const inc = (await t.db.query(`SELECT i.kind FROM incidents i JOIN sos_alerts a ON a.incident_id = i.id WHERE a.client_ref = $1`, [`ticket:${r.body.ticketId}`])).rows;
    expect(inc[0]?.kind).toBe('unsafe');
  });
});

describe('airport: flights, departure times and moving the pickup', () => {
  it('flight status and suggested pickup (mock provider)', async () => {
    const r = await t.call('GET', '/v1/flights/FA 205?date=2026-12-20', tok.amahle);
    expect(r.body).toMatchObject({ number: 'FA205', provider: 'mock', freeWaitMin: 45 });
    expect(Date.parse(r.body.suggestedPickup) - Date.parse(r.body.estimatedArrival)).toBe(20 * 60000);
    expect((await t.call('GET', '/v1/flights/not-a-flight?date=2026-12-20', tok.amahle)).status).toBe(400);
  });

  it('"catching a flight?": leave early enough for check-in and the drive', async () => {
    const depart = new Date(t.clock.t + 10 * 3600_000).toISOString();
    const r = await t.call('POST', '/v1/flights/departure-pickup', tok.amahle, { departAt: depart, international: true, from: place('sandton') });
    expect(r.body.checkInMin).toBe(180);
    expect(Date.parse(depart) - Date.parse(r.body.pickupAt)).toBeGreaterThanOrEqual((180 + 15 + r.body.driveMin) * 60000);
    const tooLate = new Date(t.clock.t + 60 * 60000).toISOString();
    expect((await t.call('POST', '/v1/flights/departure-pickup', tok.amahle, { departAt: tooLate, international: false, from: place('sandton') })).body.error.code).toBe('too_late');
  });

  it('an airport pickup follows the flight; the background job moves it and tells the rider', async () => {
    const date = new Date(t.clock.t + 24 * 3600_000).toISOString().slice(0, 10);
    const q = await t.call('POST', '/v1/quotes', tok.priya, { rideClass: 'saver', stops: [place('airport'), place('sandton')] });
    const r = await t.call('POST', '/v1/trips', tok.priya, { quoteId: q.body.quoteId, flight: { number: 'FA205', date } });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('scheduled');
    const flight = (await t.call('GET', `/v1/flights/FA205?date=${date}`, tok.priya)).body;
    const row = (await t.db.query('SELECT scheduled_for, flight FROM trips WHERE id = $1', [r.body.id])).rows[0];
    expect(new Date(row.scheduled_for).toISOString()).toBe(flight.suggestedPickup);   // landing + 20 min
    // The flight is now 2 hours late: the next background run (within 12 h of pickup) moves the pickup.
    const late = new Date(Date.parse(flight.estimatedArrival) + 2 * 3600_000).toISOString();
    const real = t.ctx.flights.status;
    t.ctx.flights.status = async () => ({ ...flight, status: 'Delayed 120 min', estimatedArrival: late });
    const saved = t.clock.t;
    t.clock.t = Date.parse(flight.estimatedArrival) - 6 * 3600_000;
    const out: any = await backgroundTick(t.ctx);
    expect(out.flights.moved).toBeGreaterThanOrEqual(1);
    const after = (await t.db.query('SELECT scheduled_for FROM trips WHERE id = $1', [r.body.id])).rows[0];
    expect(new Date(after.scheduled_for).getTime()).toBe(Date.parse(late) + 20 * 60000);
    expect((await t.db.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND template = 'flight_moved'`, [ids.priya])).rows[0].n).toBeGreaterThan(0);
    t.ctx.flights.status = real; t.clock.t = saved;
    expect((await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.priya, {})).body.status).toBe('cancelled');
  });
});

describe('voice booking and place search', () => {
  it('typo-tolerant place search', async () => {
    const r = await t.call('GET', '/v1/places/search?q=sandtn%20city', tok.amahle);
    expect(r.body[0].key).toBe('sandton');
  });
  it('spoken request → destination, stop and ride class (rules engine when AI is off)', async () => {
    const r = await t.call('POST', '/v1/places/match', tok.amahle, { text: 'Take me to Sandton City, stop at Rosebank first, premium please' });
    expect(r.body.destination[0].key).toBe('sandton');
    expect(r.body.stops[0][0].key).toBe('rosebank');
    expect(r.body.parsed.rideClass).toBe('premium');
    expect(r.body.confident).toBe(true);
  });
});

describe('Drive My Car', () => {
  let trip: any, pin: string;
  it('needs car details; goes only to a DMC driver with a support partner who can drive a manual', async () => {
    const q = await t.call('POST', '/v1/quotes', tok.priya, { rideClass: 'dmc', stops: [place('sandton'), place('melrose')] });
    expect((await t.call('POST', '/v1/trips', tok.priya, { quoteId: q.body.quoteId })).body.error.code).toBe('dmc_details');
    await t.call('POST', '/v1/driver/online', tok.andile, at('d27'));   // closer to Sandton? does not drive manual
    await t.call('POST', '/v1/driver/online', tok.themba, at('d26'));
    const r = await t.call('POST', '/v1/trips', tok.priya, { quoteId: q.body.quoteId, dmc: { car: 'Toyota Corolla', registration: 'CA 123 456', gearbox: 'manual', why: 'Tired' } });
    trip = r.body;
    const offers = (await t.db.query('SELECT driver_id FROM trip_offers WHERE trip_id = $1', [trip.id])).rows.map((x) => x.driver_id);
    expect(offers).toEqual([ids.themba]);
    const sent = t.events.find((e) => e.channel === `user:${ids.themba}` && e.event.type === 'offer' && e.event.tripId === trip.id);
    expect(sent!.event.dmc).toMatchObject({ car: 'Toyota Corolla', gearbox: 'manual' });
    const offer = (await t.call('GET', '/v1/driver/offer', tok.themba)).body;
    await t.call('POST', `/v1/offers/${offer.id}/accept`, tok.themba);
    const asRider = (await t.call('GET', `/v1/trips/${trip.id}`, tok.priya)).body;
    pin = asRider.pin;
    expect(asRider.dmc.supportPartner.n).toBe('Lerato Mabena');
  });

  it('a "before" photo is needed before the PIN, an "after" photo before completion', async () => {
    await t.call('POST', `/v1/trips/${trip.id}/arrived`, tok.themba);
    expect((await t.call('POST', `/v1/trips/${trip.id}/start`, tok.themba, { pin })).status).toBe(400);
    const before = await upload(tok.themba, 'dmc_photo');
    expect((await t.call('POST', `/v1/trips/${trip.id}/photos`, tok.themba, { stage: 'after', uploadKey: before })).body.error.code).toBe('stage');
    expect((await t.call('POST', `/v1/trips/${trip.id}/photos`, tok.themba, { stage: 'before', uploadKey: before })).status).toBe(200);
    expect((await t.call('POST', `/v1/trips/${trip.id}/start`, tok.themba, { pin })).body.status).toBe('in_progress');
    expect((await t.call('POST', `/v1/trips/${trip.id}/complete`, tok.themba, {})).status).toBe(400);
    const after = await upload(tok.themba, 'dmc_photo');
    expect((await t.call('POST', `/v1/trips/${trip.id}/photos`, tok.themba, { stage: 'after', uploadKey: after })).status).toBe(200);
    await driveTo('themba', trip.id, 'dropoff');
    expect((await t.call('POST', `/v1/trips/${trip.id}/complete`, tok.themba, {})).status).toBe(200);
    expect((await t.call('GET', `/v1/trips/${trip.id}`, tok.priya)).body.dmc.photos).toHaveLength(2);
  });
});

describe('FUO VIP Escort', () => {
  it('prices R2,000 + R45/km per escort vehicle, needs the escorted car, and goes to an escort driver', async () => {
    const q1 = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'escort', stops: [place('sandton'), place('melrose')] });
    const q2 = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'escort', stops: [place('sandton'), place('melrose')], options: { escortVehicles: 2 } });
    expect(q1.status).toBe(200);
    const km = q1.body.distanceM / 1000;
    expect(q1.body.fareCents).toBe(200000 + Math.round(km * 4500 / 50) * 50);   // R2,000 base + R45/km
    expect(q2.body.fareCents).toBe(200000 + Math.round(km * 9000 / 50) * 50);
    expect(q2.body.lines.map((l: { code: string }) => l.code)).toEqual(['outbound', 'protection', 'officers', 'vat']);
    expect((await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'escort', stops: [place('sandton'), place('melrose')], options: { escortVehicles: 4 } })).status).toBe(400);
    expect((await t.call('POST', '/v1/trips', tok.kagiso, { quoteId: q2.body.quoteId })).body.error.code).toBe('escort_details');
    await t.call('POST', '/v1/driver/online', tok.mpho, at('d28'));
    const r = await t.call('POST', '/v1/trips', tok.kagiso, { quoteId: q2.body.quoteId, escort: { car: 'Mercedes-Benz S-Class', registration: 'ca 777 001' } });
    expect(r.status).toBe(200);
    const offers = (await t.db.query('SELECT driver_id FROM trip_offers WHERE trip_id = $1', [r.body.id])).rows.map((x) => x.driver_id);
    expect(offers).toEqual([ids.mpho]);
    const asRider = (await t.call('GET', `/v1/trips/${r.body.id}`, tok.kagiso)).body;
    expect(asRider.escort).toEqual({ car: 'Mercedes-Benz S-Class', registration: 'CA 777 001', vehicles: 2 });
    expect((await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.kagiso, { reason: 'test' })).status).toBe(200);
    await t.call('POST', '/v1/driver/offline', tok.mpho);
  });
});

describe('trip recordings', () => {
  it('attached within an hour of the trip, kept 30 days, visible to the uploader and staff only', async () => {
    const tripId = (await t.call('GET', '/v1/trips', tok.priya)).body.find((x: any) => x.status === 'completed').id;
    const key = await upload(tok.priya, 'recording', 'audio/mp4');
    const sha = 'a'.repeat(64);
    const r = await t.call('POST', `/v1/trips/${tripId}/recordings`, tok.priya, { uploadKey: key, kind: 'audio', sha256: sha });
    expect(r.status).toBe(200);
    const days = (Date.parse(r.body.retention_until) - Date.now()) / 86400_000;
    expect(Math.round(days)).toBe(30);
    expect((await t.call('GET', `/v1/trips/${tripId}/recordings`, tok.themba)).body).toHaveLength(0);
    const staff = await t.call('GET', `/v1/trips/${tripId}/recordings`, tok.control);
    expect(staff.body[0].download.url).toContain('/v1/uploads/local/');
    expect((await t.call('GET', `/v1/trips/${tripId}/recordings`, tok.kagiso)).status).toBe(403);
  });
});

describe('driver payouts', () => {
  it('bank details are stored encrypted and masked; changing them sends an alert', async () => {
    const r = await t.call('PUT', '/v1/driver/bank-account', tok.thabo, { accountHolder: 'T Mokoena', bankName: 'Capitec', branchCode: '470010', accountType: 'savings', accountNumber: '1234567890' });
    expect(r.status).toBe(200);
    expect((await t.call('GET', '/v1/driver/bank-account', tok.thabo)).body.account).toBe('••••7890');
    const raw = (await t.db.query('SELECT account_enc FROM driver_bank_accounts WHERE driver_id = $1', [ids.thabo])).rows[0].account_enc;
    expect(raw).not.toContain('1234567890');
    expect((await t.db.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND template = 'bank_changed'`, [ids.thabo])).rows[0].n).toBeGreaterThan(0);
    expect((await t.call('PUT', '/v1/driver/bank-account', tok.amahle, { accountHolder: 'x', bankName: 'y', branchCode: '470010', accountType: 'savings', accountNumber: '123456' })).status).toBe(403);
  });

  it('a batch: drivers without bank details are told; the bank file has the full number; marking it paid clears what is owed', async () => {
    const owedThabo = await owed(t.db, `driver_payable:${ids.thabo}`);
    expect(owedThabo).toBeGreaterThan(0);
    await t.db.query(`UPDATE platform_settings SET value = '0' WHERE key = 'earnings_clear_hours'`);
    await t.call('POST', `/v1/admin/drivers/${ids.thabo}/bank-account/verify`, tok.admin, { verifyRef: 'AVS-OK-1' }, await t.stepUp(tok.admin, 'bank_account'));
    const run = await t.call('POST', '/v1/admin/payouts/batches', tok.admin, { minCents: 100 });
    expect(run.body.provider).toBe('manual');
    expect(run.body.batch).toMatch(/^FUO-\d{8}-[A-Z0-9]{4}$/);
    const themba = run.body.payouts.find((p: any) => p.reason === 'no_bank_details');
    expect(themba).toBeTruthy();                                               // Themba (DMC) has no bank details yet
    const file = await t.app.inject({ method: 'GET', url: `/v1/admin/payouts/batches/${run.body.batch}/file`, headers: { authorization: `Bearer ${tok.admin}` } });
    expect(file.headers['content-type']).toContain('text/csv');
    expect(file.body).toContain('1234567890');
    expect(file.body).toContain((owedThabo / 100).toFixed(2));
    const paid = await t.call('POST', `/v1/admin/payouts/batches/${run.body.batch}/paid`, tok.admin, { bankRef: 'CAPITEC-BULK-0001' });
    expect(paid.body.paid).toBe(1);
    expect(await owed(t.db, `driver_payable:${ids.thabo}`)).toBe(0);
    expect((await t.call('GET', '/v1/admin/payouts', tok.admin)).body.some((p: any) => p.batch_ref === run.body.batch && p.status === 'paid')).toBe(true);
    expect((await t.call('GET', '/v1/admin/finance/summary', tok.admin)).body.ledgerBalanced).toBe(true);
  });
});

describe('push notifications', () => {
  it('a registered phone gets push; a token that no longer exists is removed', async () => {
    expect((await t.call('POST', '/v1/me/devices', tok.daniel, { platform: 'android', pushToken: 'ExponentPushToken[daniel-1]' })).status).toBe(200);
    await t.call('POST', '/v1/me/devices', tok.daniel, { platform: 'android', pushToken: 'ExponentPushToken[daniel-1]' });   // same phone again: no duplicate
    expect((await t.db.query('SELECT count(*)::int AS n FROM devices WHERE push_token = $1', ['ExponentPushToken[daniel-1]'])).rows[0].n).toBe(1);
    const { notify } = await import('../src/lib/notify.js');
    const drain = async () => { while ((await deliverQueued(t.ctx, 500)).processed > 0) { /* each message is tried at most 5 times */ } };
    await notify(t.db, ids.daniel, { template: 'test', title: 'Hello', body: 'Your driver is here', sms: 'never' });
    await drain();
    expect(t.push.sent.some((p) => p.title === 'Hello' && p.to === 'ExponentPushToken[daniel-1]')).toBe(true);
    t.push.gone.add('ExponentPushToken[daniel-1]');                               // the app was uninstalled
    await notify(t.db, ids.daniel, { template: 'test', title: 'Again', body: 'Second', sms: 'never' });
    await drain();
    expect((await t.db.query('SELECT push_token FROM devices WHERE user_id = $1', [ids.daniel])).rows[0].push_token).toBeNull();
  });
});

describe('POPIA: consent, download my data, delete my account', () => {
  it('consents are recorded with their version; the latest one counts', async () => {
    await t.call('POST', '/v1/me/consents', tok.daniel, { kind: 'marketing', version: '2026-12', granted: true });
    const r = await t.call('POST', '/v1/me/consents', tok.daniel, { kind: 'marketing', version: '2026-12', granted: false });
    expect(r.body.find((c: any) => c.kind === 'marketing').granted).toBe(false);
  });
  it('export contains my data and is audited', async () => {
    const r = await t.call('GET', '/v1/me/export', tok.daniel);
    expect(r.body.profile.phone).toBe('+27605550190');
    expect(r.body.consents).toHaveLength(2);
    expect((await t.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'privacy.export'`)).rows[0].n).toBe(1);
  });
  it('a driver who is still owed money cannot delete yet; a rider can, and the details are erased', async () => {
    expect((await t.call('DELETE', '/v1/me', tok.themba)).body.error.code).toBe('earnings_owed');
    expect((await t.call('DELETE', '/v1/me', tok.daniel)).body.deleted).toBe(true);
    const u = (await t.db.query('SELECT full_name, phone, status FROM users WHERE id = $1', [ids.daniel])).rows[0];
    expect(u).toEqual({ full_name: 'Deleted user', phone: null, status: 'banned' });
    expect((await t.call('POST', '/v1/auth/refresh', null, { refreshToken: 'x'.repeat(40) })).status).toBe(401);
  });
});

describe('background jobs and monitoring', () => {
  it('retention deletes old chat and GPS but keeps trips that had an incident', async () => {
    await t.db.query(`UPDATE trip_messages SET sent_at = now() - interval '40 days'`);
    const keep = (await t.db.query(`SELECT trip_id FROM incidents WHERE trip_id IS NOT NULL LIMIT 1`)).rows[0]?.trip_id;
    const r = await applyRetention(t.ctx);
    expect(r.chatMessages).toBeGreaterThan(0);
    const left = (await t.db.query('SELECT DISTINCT trip_id FROM trip_messages')).rows.map((x) => x.trip_id);
    for (const id of left) expect(id).toBe(keep);
  });

  it('expired recordings are deleted from storage and the database', async () => {
    const rec = (await t.db.query('SELECT id, storage_key FROM recordings LIMIT 1')).rows[0];
    await t.db.query(`UPDATE recordings SET retention_until = now() - interval '1 day' WHERE id = $1`, [rec.id]);
    expect(await t.storage.head(rec.storage_key)).not.toBeNull();
    const r = await applyRetention(t.ctx);
    expect(r.recordings).toBe(1);
    expect(await t.storage.head(rec.storage_key)).toBeNull();
  });

  it('only one server runs the jobs at a time', async () => {
    const c = await t.db.connect();
    await c.query('SELECT pg_advisory_lock(727001)');
    expect(await backgroundTick(t.ctx)).toEqual({ skipped: true });
    await c.query('SELECT pg_advisory_unlock(727001)');
    c.release();
  });

  it('/metrics is hidden without a token and returns Prometheus text with one', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);
    const app2 = await buildApp({ ...t.ctx, cfg: { ...t.ctx.cfg, METRICS_TOKEN: 'scrape-me' } });
    expect((await app2.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(404);
    const m = await app2.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer scrape-me' } });
    expect(m.body).toMatch(/fuo_trips_24h\{status="completed"\} \d+/);
    expect(m.body).toContain('fuo_drivers_online');
    await app2.close();
  });

  it('health lists every provider in use', async () => {
    const h = await t.call('GET', '/health');
    expect(h.body.providers).toMatchObject({ storage: 'local', push: 'console', calls: 'console', flights: 'mock', kyc: 'mock', payouts: 'manual', ai: 'none', whatsapp: 'none' });
  });
});

describe('browser access (CORS)', () => {
  it('allows PATCH, PUT and DELETE from the web app and console', async () => {
    const r = await t.app.inject({ method: 'OPTIONS', url: '/v1/me', headers: { origin: 'http://localhost:8790', 'access-control-request-method': 'PATCH' } });
    expect(r.headers['access-control-allow-methods']).toMatch(/PATCH/);
    expect(r.headers['access-control-allow-methods']).toMatch(/DELETE/);
  });
});

describe('what the staff console needs', () => {
  it('admin trip list carries the payment ids, so a refund can be started from a trip', async () => {
    const trips = (await t.call('GET', '/v1/admin/trips', tok.admin)).body;
    const paid = trips.find((x: any) => x.payments?.length);
    expect(paid).toBeTruthy();
    const pi = paid.payments[0];
    expect(pi).toMatchObject({ id: expect.any(String), status: expect.any(String), amountCents: expect.any(Number) });
    const r = await t.call('POST', `/v1/admin/payments/${pi.id}/refund`, tok.admin, { cents: 100, reason: 'Console refund test' });
    expect(r.status).toBe(200);
  });

  it('driver list carries document file keys and the Drive My Car settings', async () => {
    const before = (await t.call('GET', '/v1/admin/drivers', tok.admin)).body;
    const d = before.find((x: any) => x.documents?.some((k: any) => k.key));
    expect(d).toBeTruthy();
    expect(before[0]).toHaveProperty('support_partner');
    expect(before[0]).toHaveProperty('dmc_insurance_ref');
    const partner = { name: 'Sizwe Dube', phone: '+27820000001', vehicle: 'Honda PCX', plate: 'AB 12 CD GP' };
    await t.call('PUT', `/v1/admin/drivers/${d.id}/dmc`, tok.admin, { supportPartner: partner, insuranceRef: 'INS-42' });
    const after = (await t.call('GET', '/v1/admin/drivers', tok.admin)).body.find((x: any) => x.id === d.id);
    expect(after).toMatchObject({ support_partner: partner, dmc_insurance_ref: 'INS-42' });
  });

  it('hidden network posts can be listed and restored; moderation, alerts and report reviews are audited', async () => {
    const p = (await t.call('POST', '/v1/network/posts', tok.thabo, { kind: 'news', body: 'Console moderation test post' })).body;
    await t.call('POST', `/v1/admin/network/${p.id}/moderate`, tok.admin, { action: 'hide', reason: 'test' });
    expect((await t.call('GET', '/v1/network/posts', tok.admin)).body.map((x: any) => x.id)).not.toContain(p.id);
    const hidden = (await t.call('GET', '/v1/admin/network/posts?status=hidden', tok.admin)).body;
    expect(hidden.map((x: any) => x.id)).toContain(p.id);
    expect((await t.call('GET', '/v1/admin/network/posts', tok.thabo)).status).toBe(403);
    await t.call('POST', `/v1/admin/network/${p.id}/moderate`, tok.admin, { action: 'restore' });
    await t.call('POST', '/v1/admin/alerts', tok.admin, { audience: 'drivers', title: 'Test alert', body: 'Audit check' });
    const rep = (await t.call('POST', '/v1/safety/reports', tok.thabo, { category: 'other', note: 'Audit check report', location: place('sandton') })).body;
    expect(rep.id).toBeTruthy();
    expect((await t.call('POST', `/v1/admin/risk-reports/${rep.id}/review`, tok.admin, { decision: 'rejected' })).status).toBe(200);
    const actions = (await t.call('GET', '/v1/admin/audit?limit=50', tok.admin)).body.map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['network_post.moderated', 'alert.broadcast', 'risk_report.reviewed']));
  });

  it('a company travel policy and cost centres can be read back', async () => {
    const corp = (await t.staffLogin('corporate@fuo.test')).accessToken;
    const org = (await t.call('GET', '/v1/corporate/orgs', corp)).body[0];
    await t.call('POST', `/v1/corporate/orgs/${org.id}/cost-centres`, corp, { code: 'OPS', name: 'Operations' });
    expect((await t.call('GET', `/v1/corporate/orgs/${org.id}/cost-centres`, corp)).body.map((c: any) => c.code)).toContain('OPS');
    await t.call('PUT', `/v1/corporate/orgs/${org.id}/policy`, corp, { allowedClasses: ['saver', 'comfort'], maxFareCents: 50000, earliestHour: 6, latestHour: 22, requiresReason: true });
    const pol = (await t.call('GET', `/v1/corporate/orgs/${org.id}/policy`, corp)).body;
    expect(pol).toMatchObject({ allowed_classes: ['saver', 'comfort'], earliest_hour: 6, latest_hour: 22, requires_reason: true });
    expect((await t.call('GET', `/v1/corporate/orgs/${org.id}/policy`, tok.amahle)).status).toBe(403);
  });

  it('a signed file link can be shown in an <img> on the console', async () => {
    const key = await upload(tok.amahle, 'selfie');
    await t.call('POST', '/v1/uploads/confirm', tok.amahle, { key });
    const dl = await t.call('POST', '/v1/uploads/download', tok.admin, { key });
    const url = new URL(dl.body.url);
    const r = await t.app.inject({ method: 'GET', url: url.pathname + url.search });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });
});

describe('outside Johannesburg', () => {
  it('Cape Town places can be searched and priced; the Cape Town airport gets the fixed airport fare', async () => {
    const found = (await t.call('GET', '/v1/places?q=waterfront')).body;
    expect(found.map((p: any) => p.key)).toContain('va_waterfront');
    const ap = (await t.call('GET', '/v1/places?q=cape town airport')).body.find((p: any) => p.key === 'cpt_airport');
    expect(ap).toBeTruthy();
    const from = { lat: -33.9036, lng: 18.4207, address: 'V&A Waterfront' };
    const quotes = (await t.call('POST', '/v1/quotes/all', tok.amahle, { stops: [from, { lat: ap.lat, lng: ap.lng, address: ap.name }] })).body;
    expect(quotes.length).toBeGreaterThan(5);
    const saver = quotes.find((q: any) => q.rideClass === 'saver');
    expect(saver.fixed).toBe(true);
    expect(saver.totalCents % 500).toBe(0);
    // A pin dropped anywhere (no named place) is priced too.
    const pin = (await t.call('POST', '/v1/quotes', tok.amahle, { rideClass: 'saver', stops: [{ lat: -33.9249, lng: 18.4241, address: 'Pinned location' }, from] }));
    expect(pin.status).toBe(200);
    expect(pin.body.totalCents).toBeGreaterThan(0);
  });
});

describe('nearest drivers first, then wider circles', () => {
  it('asks the nearest free driver first; on "no" it widens the search, reaching drivers beyond the old 8 km limit', async () => {
    for (const k of ['thabo', 'sipho', 'themba', 'andile']) await t.call('POST', '/v1/driver/offline', tok[k]);
    const ayesha = (await t.otpLogin('+27845550155')).accessToken;
    const pick = place('sandton');
    const north = (km: number) => ({ lat: pick.lat + km / 111.2, lng: pick.lng });
    // Far driver logs in first, near driver last: the order they came online must not matter.
    await t.call('POST', '/v1/driver/online', tok.sipho, north(10));    // 10 km: outside the old fixed 8 km radius
    await t.call('POST', '/v1/driver/online', tok.thabo, north(4));     // 4 km: the 5 km circle
    await t.call('POST', '/v1/driver/online', ayesha, north(1));        // 1 km: the first, 1.5 km circle

    const q = await t.call('POST', '/v1/quotes', tok.kagiso, { rideClass: 'saver', stops: [pick, place('rosebank')] });
    const trip = (await t.call('POST', '/v1/trips', tok.kagiso, { quoteId: q.body.quoteId })).body;
    const asked: string[] = [];
    for (const [name, token] of [['ayesha', ayesha], ['thabo', tok.thabo], ['sipho', tok.sipho]] as const) {
      const offer = (await t.call('GET', '/v1/driver/offer', token)).body;
      expect(offer?.trip_id, `${name} should be asked now`).toBe(trip.id);
      asked.push(name);
      if (name !== 'sipho') expect((await t.call('POST', `/v1/offers/${offer.id}/decline`, token)).body.status).toBe('declined');
      else expect((await t.call('POST', `/v1/offers/${offer.id}/accept`, token)).body.status).toBe('accepted');
    }
    expect(asked).toEqual(['ayesha', 'thabo', 'sipho']);
    const ev = (await t.db.query(`SELECT data FROM trip_events WHERE trip_id = $1 AND type = 'offered' ORDER BY id`, [trip.id])).rows.map((r) => r.data.searchRadiusM);
    expect(ev).toEqual([1500, 5000, 12000]);
    await t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.kagiso, { reason: 'test' });
  });
});
