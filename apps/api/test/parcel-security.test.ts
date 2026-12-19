/**
 * Parcel security: photo at pickup and at the door, the sender confirms the photo, the drop-off code from the
 * receiver is needed to finish, and a late delivery asks the driver "Are you still OK?" then escalates to security.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { watchParcels, RECOVER_AFTER_MIN } from '../src/modules/trips/parcelguard.js';

let t: T;
const tok: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const MIN = 60_000;
const sms = async (to: string) => (await t.db.query(`SELECT body FROM notifications WHERE recipient = $1 AND channel = 'sms' ORDER BY created_at`, [to])).rows.map((r) => r.body as string);
const trip = (id: string, who = 'priya') => t.call('GET', `/v1/trips/${id}`, tok[who]).then((r) => r.body);
async function upload(token: string) {
  const bytes = Buffer.from('fake-parcel-photo');
  const r = await t.call('POST', '/v1/uploads', token, { purpose: 'parcel_photo', contentType: 'image/jpeg', sizeBytes: bytes.length });
  expect(r.status).toBe(200);
  const url = new URL(r.body.upload.url);
  expect((await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'image/jpeg' }, payload: bytes })).statusCode).toBe(200);
  return r.body.key as string;
}
async function book(role: 'sending' | 'receiving', phone: string, from = 'sandton', to = 'rosebank') {
  await t.call('POST', '/v1/driver/online', tok.musa, at('d15'));
  const quoteId = (await t.call('POST', '/v1/quotes', tok.priya, { rideClass: 'parcel', stops: [place(from), place(to)] })).body.quoteId;
  const r = await t.call('POST', '/v1/trips', tok.priya, { quoteId, parcel: { role, name: role === 'sending' ? 'Zanele' : 'Sam', phone, share: ['sms'] } });
  expect(r.status).toBe(200);
  const offer = await t.call('GET', '/v1/driver/offer', tok.musa);
  expect((await t.call('POST', `/v1/offers/${offer.body.id}/accept`, tok.musa)).body.status).toBe('accepted');
  return r.body.id as string;
}
async function pickUp(id: string) {
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.musa);
  expect((await t.call('POST', `/v1/trips/${id}/photos`, tok.musa, { stage: 'before', uploadKey: await upload(tok.musa) })).status).toBe(200);
  const pin = (await trip(id)).pin;
  expect((await t.call('POST', `/v1/trips/${id}/start`, tok.musa, { pin })).body.status).toBe('in_progress');
}

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ priya: '+27835550177', musa: '+27615550215' })) tok[k] = (await t.otpLogin(phone)).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.priya, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

describe('sending a parcel', () => {
  let id = '', code = '';
  it('the receiver gets a drop-off code with the driver details', async () => {
    id = await book('sending', '0825550500');
    const msg = (await sms('+27825550500')).join('\n');
    code = msg.match(/drop-off code is (\d{4})/)![1];
    expect(msg).toContain('PC 15 ST GP');
    expect((await trip(id)).parcelCheck.deliveryCode).toBeUndefined();   // the rider is the sender: only the receiver has it
  });

  it('the trip cannot start until the driver photographs the parcel', async () => {
    await t.call('POST', `/v1/trips/${id}/arrived`, tok.musa);
    const pin = (await trip(id)).pin;
    expect((await t.call('POST', `/v1/trips/${id}/start`, tok.musa, { pin })).body.error.code).toBe('parcel_photo');
    expect((await t.call('POST', `/v1/trips/${id}/photos`, tok.musa, { stage: 'before', uploadKey: await upload(tok.musa) })).status).toBe(200);
    expect((await t.call('POST', `/v1/trips/${id}/start`, tok.musa, { pin })).body.status).toBe('in_progress');
    const pc = (await trip(id)).parcelCheck;
    expect(pc.pickupPhoto.url).toBeTruthy();
    expect(pc.dueAt).toBeTruthy();
  });

  it('the sender confirms the photo is their parcel (only the person who handed it over can)', async () => {
    const token = (await trip(id)).trackUrl.split('/t/')[1];
    expect((await t.call('POST', `/v1/track/${token}/parcel-check`, null, { ok: true })).status).toBe(403);
    expect((await t.call('POST', `/v1/trips/${id}/parcel-check`, tok.priya, { ok: true })).body.ok).toBe(true);
    expect((await trip(id)).parcelCheck.handover.ok).toBe(true);
    expect((await t.call('GET', `/v1/track/${token}`)).body.parcelPhoto).toBeTruthy();   // the receiver can recognise it
  });

  it('the trip cannot finish without a photo at the door and the receiver\'s code', async () => {
    expect((await t.call('POST', `/v1/trips/${id}/complete`, tok.musa, {})).body.error.code).toBe('parcel_photo');
    await t.call('POST', `/v1/trips/${id}/photos`, tok.musa, { stage: 'after', uploadKey: await upload(tok.musa) });
    expect((await t.call('POST', `/v1/trips/${id}/complete`, tok.musa, {})).body.error.code).toBe('code_needed');
    const wrong = code === '1111' ? '2222' : '1111';
    expect((await t.call('POST', `/v1/trips/${id}/complete`, tok.musa, { deliveryCode: wrong })).body.error.code).toBe('code_wrong');
    expect((await t.db.query('SELECT delivery_attempts FROM trips WHERE id = $1', [id])).rows[0].delivery_attempts).toBe(1);
    await t.call('POST', '/v1/driver/location', tok.musa, place('rosebank'));   // the driver reaches the drop-off ("complete" checks the GPS)
    expect((await t.call('POST', `/v1/trips/${id}/complete`, tok.musa, { deliveryCode: code })).status).toBe(200);
    expect((await trip(id)).status).toBe('completed');
  });
});

describe('receiving a parcel, and a late delivery', () => {
  let id = '', token = '';
  it('the sender gets the pickup PIN; the rider (receiver) sees the drop-off code in the app', async () => {
    id = await book('receiving', '0825550501', 'melrose', 'sandton');
    const msg = (await sms('+27825550501')).join('\n');
    expect(msg).toMatch(/pickup PIN \d{4}/);
    expect((await trip(id)).parcelCheck.deliveryCode).toMatch(/^\d{4}$/);
    expect(msg).not.toContain((await trip(id)).parcelCheck.deliveryCode);
    token = (await trip(id)).trackUrl.split('/t/')[1];
  });

  it('the sender says the photo is NOT their parcel: the control room is alerted', async () => {
    await pickUp(id);
    expect((await t.call('GET', `/v1/track/${token}`)).body.canConfirm).toBe(true);
    const r = await t.call('POST', `/v1/track/${token}/parcel-check`, null, { ok: false, note: 'mine was a blue box' });
    expect(r.body.incident).toMatch(/^INC-/);
    const inc = (await t.db.query(`SELECT kind, severity FROM incidents WHERE trip_id = $1`, [id])).rows;
    expect(inc).toEqual([{ kind: 'parcel_dispute', severity: 4 }]);
  });

  it('past the due time FUO asks the driver "Are you still OK?"; "Yes" gives 10 more minutes', async () => {
    expect((await watchParcels(t.ctx)).asked).toBe(0);   // not late yet
    const due = new Date((await trip(id)).parcelCheck.dueAt).getTime();
    t.clock.t = due + MIN;
    expect((await watchParcels(t.ctx)).asked).toBe(1);
    expect((await trip(id, 'musa')).parcelCheck.stillOkAsked).toBe(true);
    expect((await sms('+27825550501')).some((b) => /running late/.test(b))).toBe(true);
    expect((await t.call('POST', `/v1/trips/${id}/still-ok`, tok.musa, { note: 'traffic on the M1' })).status).toBe(200);
    expect((await trip(id, 'musa')).parcelCheck.stillOkAsked).toBe(false);
    t.clock.t += 5 * MIN;
    expect(await watchParcels(t.ctx)).toEqual({ asked: 0, alerted: 0, recovering: 0 });   // inside the 10 minutes
  });

  it('no answer within 5 minutes: the control room tracks the car', async () => {
    t.clock.t += 6 * MIN;                                // past the extended due time → asked again
    expect((await watchParcels(t.ctx)).asked).toBe(1);
    t.clock.t += 5 * MIN;
    expect((await watchParcels(t.ctx)).alerted).toBe(1);
    // FUO also rings the driver automatically and reads the message out (the console stand-in records it).
    const said = (t.ctx.calls as any).said as { to: string; message: string }[];
    expect(said.some((x) => x.to === '+27615550215' && /late/.test(x.message))).toBe(true);
    const call = (await t.db.query(`SELECT data FROM trip_events WHERE trip_id = $1 AND type = 'parcel_call'`, [id])).rows;
    expect(call.length).toBe(1);
    const inc = (await t.db.query(`SELECT severity, location IS NOT NULL AS has_loc FROM incidents WHERE trip_id = $1 AND kind = 'parcel_late'`, [id])).rows;
    expect(inc).toEqual([{ severity: 4, has_loc: true }]);
    expect((await t.call('GET', `/v1/track/${token}`)).body.security).toBe('control_room');
    expect((await sms('+27825550501')).some((b) => /control room is tracking the car/.test(b))).toBe(true);
  });

  it(`${RECOVER_AFTER_MIN} minutes late whatever the driver says: a response unit is sent`, async () => {
    const first = new Date((await t.db.query('SELECT watch FROM trips WHERE id = $1', [id])).rows[0].watch.firstDue).getTime();
    await t.call('POST', `/v1/trips/${id}/still-ok`, tok.musa, {});
    t.clock.t = first + RECOVER_AFTER_MIN * MIN;
    expect((await watchParcels(t.ctx)).recovering).toBe(1);
    const inc = (await t.db.query(`SELECT i.severity, d.id IS NOT NULL AS dispatched FROM incidents i LEFT JOIN dispatches d ON d.incident_id = i.id
      WHERE i.trip_id = $1 AND i.kind = 'parcel_late' AND i.severity = 5`, [id])).rows;
    expect(inc).toEqual([{ severity: 5, dispatched: true }]);
    expect((await trip(id)).parcelCheck.security).toBe('recovery');
    expect(await watchParcels(t.ctx)).toEqual({ asked: 0, alerted: 0, recovering: 0 });   // only once
  });
});
