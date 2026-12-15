/**
 * Operational reliability: FUO under real-world problems.
 *   driver cancels -> another driver · rider offline -> trip state recovered · driver leaves route -> safety check
 *   payment fails -> pay again another way · GPS inaccurate -> bad fixes ignored, rider told · SOS -> incident
 *   driver does not come -> free swap, then automatic swap
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { lateWatch } from '../src/modules/trips/reliability.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550161', payer: '+27715550162', thabo: '+27795550111', sipho: '+27615550133' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/me/payment-methods', tok.payer, { token: 'tok_fail', brand: 'Visa', last4: '0002', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  await t.call('POST', '/v1/driver/online', tok.sipho, at('d3'));
});
afterAll(async () => { await t?.close(); });

async function book(who = 'rider') {
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] });
  const r = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId });
  return r;
}
async function accept() {
  for (const k of ['thabo', 'sipho']) {
    const o = await t.call('GET', '/v1/driver/offer', tok[k]);
    if (o.body?.id) { expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok[k])).status).toBe(200); return k; }
  }
  throw new Error('no offer');
}
const other = (k: string) => (k === 'thabo' ? 'sipho' : 'thabo');
/** The test clock jumps ahead; drivers' phones keep reporting, so their positions stay fresh for dispatch. */
async function fresh() { await t.call('POST', '/v1/driver/location', tok.thabo, at('d1')); await t.call('POST', '/v1/driver/location', tok.sipho, at('d3')); }
/** Make the driver late by moving their acceptance back in time (the test clock stays put, so offers do not expire). */
async function lateBy(id: string, dueAt: string, minutes: number) {
  const shift = Math.round((new Date(dueAt).getTime() - t.clock.t) / 1000) + minutes * 60;
  await t.db.query(`UPDATE trips SET accepted_at = accepted_at - make_interval(secs => $2) WHERE id = $1`, [id, shift]);
}
const ll = (k: string) => { const p = place(k); return { lat: p.lat, lng: p.lng }; };

describe('operational reliability', () => {
  it('driver cancels: the rider is not cancelled, another driver is found', async () => {
    const id = (await book()).body.id; const k = await accept();
    const r = await t.call('POST', `/v1/trips/${id}/cancel`, tok[k], { reason: 'flat tyre' });
    expect(r.body).toMatchObject({ status: 'requested', refound: true });
    const o = await t.call('GET', '/v1/driver/offer', tok[other(k)]);
    expect(o.body?.trip_id ?? o.body?.tripId ?? o.body?.id).toBeTruthy();
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reason: 'test over' });
  });

  it('passenger loses internet: the live trip is kept on the server and comes back in full', async () => {
    const id = (await book()).body.id; await accept();
    const list = await t.call('GET', '/v1/trips', tok.rider);
    const live = list.body.find((x: any) => x.id === id);
    expect(live.status).toBe('accepted');
    const again = await t.call('GET', `/v1/trips/${id}`, tok.rider);
    expect(again.body.pin).toMatch(/^\d{4}$/);
    expect(again.body.driver.name).toBeTruthy();
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reason: 'test over' });
  });

  it('driver does not arrive: no swap while on time; free swap once late; free cancel when late', async () => {
    const id = (await book()).body.id; const k = await accept();
    const early = await t.call('POST', `/v1/trips/${id}/new-driver`, tok.rider);
    expect(early.body.error.code).toBe('not_late_yet');
    const v = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body;
    expect(v.late).toMatchObject({ canSwap: false, graceS: 300 });
    await lateBy(id, v.late.dueAt, 6);
    expect((await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.late.canSwap).toBe(true);
    await fresh();
    const sw = await t.call('POST', `/v1/trips/${id}/new-driver`, tok.rider);
    expect(sw.body).toMatchObject({ status: 'requested', replaced: true });
    expect(t.events.some((e) => e.channel === `user:${ids[k]}` && e.event.type === 'trip_status' && e.event.status === 'cancelled')).toBe(true);
    const ev = await t.db.query(`SELECT data FROM trip_events WHERE trip_id = $1 AND type = 'driver_replaced'`, [id]);
    expect(ev.rows[0].data.why).toBe('rider_asked');
    // the new driver is late too: cancelling as "taking too long" costs nothing
    const k2 = await accept(); expect(k2).toBe(other(k));
    const v2 = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body;
    await lateBy(id, v2.late.dueAt, 6);
    const c = await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'too_long' });
    expect(c.body.status).toBe('cancelled');
    expect(c.body.cancellationFee).toBeNull();
    expect(c.body.feeNote).toMatch(/late/);
  });

  it('driver does not arrive at all: FUO swaps the driver on its own after 15 minutes late', async () => {
    const id = (await book()).body.id; await accept();
    const v = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body;
    await lateBy(id, v.late.dueAt, 16);
    await fresh();
    expect(await lateWatch(t.ctx)).toBeGreaterThanOrEqual(1);
    const now = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body;
    expect(['requested', 'offered']).toContain(now.status);
    const ev = await t.db.query(`SELECT data FROM trip_events WHERE trip_id = $1 AND type = 'driver_replaced'`, [id]);
    expect(ev.rows[0].data.why).toBe('late_auto');
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reason: 'test over' });
  });

  let gpsTrip = '', gpsDriver = '';
  it('GPS becomes inaccurate: poor and jumping fixes are ignored; the rider is told after 60 s, and again when it is fixed', async () => {
    await fresh(); const id = (await book()).body.id; const k = await accept(); gpsTrip = id; gpsDriver = k;
    const good = await t.call('POST', '/v1/driver/location', tok[k], { ...at(k === 'thabo' ? 'd1' : 'd3'), accuracyM: 8 });
    expect(good.body.trip).toBe(id);
    const n0 = (await t.db.query('SELECT count(*)::int n FROM trip_routes WHERE trip_id = $1', [id])).rows[0].n;
    const fuzzy = await t.call('POST', '/v1/driver/location', tok[k], { lat: -26.2, lng: 28.1, accuracyM: 900 });
    expect(fuzzy.body).toMatchObject({ accepted: false, reason: 'low_accuracy' });
    t.clock.t += 5_000;
    const jump = await t.call('POST', '/v1/driver/location', tok[k], { lat: -25.75, lng: 28.19, accuracyM: 10 });   // Pretoria, 5 s later
    expect(jump.body).toMatchObject({ accepted: false, reason: 'jump' });
    expect((await t.db.query('SELECT count(*)::int n FROM trip_routes WHERE trip_id = $1', [id])).rows[0].n).toBe(n0);   // nothing stored
    expect(t.events.some((e) => e.event.type === 'gps_poor' && e.event.tripId === id)).toBe(false);
    t.clock.t += 61_000;
    await t.call('POST', '/v1/driver/location', tok[k], { lat: -26.2, lng: 28.1, accuracyM: 500 });
    expect(t.events.some((e) => e.channel === `user:${ids.rider}` && e.event.type === 'gps_poor' && e.event.tripId === id)).toBe(true);
    expect((await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.gpsPoor).toBe(true);
    t.clock.t += 5_000;
    const back = await t.call('POST', '/v1/driver/location', tok[k], { ...at(k === 'thabo' ? 'd1' : 'd3'), accuracyM: 6 });
    expect(back.body.trip).toBe(id);
    expect(t.events.some((e) => e.channel === `user:${ids.rider}` && e.event.type === 'gps_ok' && e.event.tripId === id)).toBe(true);
    expect((await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.gpsPoor).toBe(false);
    t.clock.t -= 71_000;   // back to real time, so new offers do not look expired
  });

  it('passenger activates SOS: an emergency incident is opened with the trip and location', async () => {
    const r = await t.call('POST', '/v1/safety/sos', tok.rider, { kind: 'sos', tripId: gpsTrip, location: ll('sandton'), accuracyM: 12, clientRef: 'rel-sos-0001' });
    expect(r.status).toBe(200);
    const inc = await t.db.query('SELECT kind, trip_id FROM incidents WHERE trip_id = $1', [gpsTrip]);
    expect(inc.rows[0]).toMatchObject({ kind: 'sos', trip_id: gpsTrip });
    // sending twice (bad network, retry) opens one incident
    await t.call('POST', '/v1/safety/sos', tok.rider, { kind: 'sos', tripId: gpsTrip, location: ll('sandton'), clientRef: 'rel-sos-0001' });
    expect((await t.db.query('SELECT count(*)::int n FROM incidents WHERE trip_id = $1', [gpsTrip])).rows[0].n).toBe(1);
    void gpsDriver;
  });

  it('a declined card is caught at booking: no driver is offered the trip, and the rider is asked for another method', async () => {
    await fresh();
    const r = await book('payer');
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('payment_not_authorised');
    expect(r.body.error.message).toBe('We couldn’t authorise your payment. Please select another payment method or ensure sufficient funds are available.');
    const trip = (await t.db.query(`SELECT id, status, cancel_reason, payment_status FROM trips WHERE rider_id = $1 ORDER BY requested_at DESC LIMIT 1`, [ids.payer])).rows[0];
    expect([trip.status, trip.cancel_reason, trip.payment_status]).toEqual(['cancelled', 'payment_not_authorised', 'authorisation_failed']);
    expect((await t.db.query('SELECT count(*)::int n FROM trip_offers WHERE trip_id = $1', [trip.id])).rows[0].n).toBe(0);
    for (const k of ['thabo', 'sipho']) expect((await t.call('GET', '/v1/driver/offer', tok[k])).body?.id ?? null).toBeNull();
  });

  it('payment fails after the trip (hold expired, card then declined): the trip shows not paid, a new booking waits, another card settles it', async () => {
    await t.call('POST', '/v1/me/payment-methods', tok.payer, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
    const firstGood = (await t.call('GET', '/v1/me/payment-methods', tok.payer)).body.methods.find((m: any) => m.last4 === '4242');
    await fresh(); const b = await book('payer'); expect(b.status).toBe(200); const id = b.body.id; const k = await accept();
    const pin = (await t.call('GET', `/v1/trips/${id}`, tok.payer)).body.pin;
    await t.call('POST', `/v1/trips/${id}/arrived`, tok[k]);
    expect((await t.call('POST', `/v1/trips/${id}/start`, tok[k], { pin })).body.status).toBe('in_progress');
    // A very long trip: the bank's hold lapsed, and meanwhile the card was stopped.
    await t.db.query(`UPDATE payment_holds SET expires_at = now() - interval '1 day' WHERE trip_id = $1`, [id]);
    await t.db.query(`UPDATE payment_methods SET token = 'tok_fail' WHERE id = $1`, [firstGood.id]);
    const done = await t.call('POST', `/v1/trips/${id}/complete`, tok[k], {});
    expect(done.body.payment.status).toBe('failed');
    expect(done.body.payment.paymentStatus).toBe('payment_failed');
    const v = (await t.call('GET', `/v1/trips/${id}`, tok.payer)).body;
    expect(v.payment).toMatchObject({ status: 'failed', reason: 'Your card was declined', paymentStatus: 'payment_failed' });
    expect(v.payment.owedCents).toBeGreaterThan(0);
    const blocked = await book('payer');
    expect(blocked.body.error.code).toBe('unpaid_trip');
    expect(blocked.body.error.details.tripId).toBe(id);   // the app links straight to the trip to pay
    // same declined card again: still failed, nothing charged twice
    const retry = await t.call('POST', `/v1/trips/${id}/pay`, tok.payer, { paymentMethodId: firstGood.id });
    expect(retry.status).toBe(400);
    // add a working card and pay with it
    await t.call('POST', '/v1/me/payment-methods', tok.payer, { token: 'tok_mc_5454', brand: 'Mastercard', last4: '5454', expMonth: 8, expYear: 2029 });
    const good = (await t.call('GET', '/v1/me/payment-methods', tok.payer)).body.methods.find((m: any) => m.last4 === '5454');
    const paid = await t.call('POST', `/v1/trips/${id}/pay`, tok.payer, { paymentMethodId: good.id });
    expect([paid.body.status, paid.body.paymentStatus]).toEqual(['succeeded', 'payment_successful']);
    expect((await t.call('GET', `/v1/trips/${id}`, tok.payer)).body.payment.paymentStatus).toBe('payment_successful');
    expect((await t.call('POST', `/v1/trips/${id}/pay`, tok.payer, { paymentMethodId: good.id })).body.alreadyPaid).toBe(true);
    const n = await t.db.query(`SELECT count(*)::int n FROM payment_intents WHERE trip_id = $1 AND status = 'succeeded'`, [id]);
    expect(n.rows[0].n).toBe(1);
    const again = await book('payer');
    expect([again.status, again.body?.error?.code ?? null]).toEqual([200, null]);
    await t.call('POST', `/v1/trips/${again.body.id}/cancel`, tok.payer, { reason: 'test over' });
  });
});
