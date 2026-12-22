/**
 * AUDIT (reviewer routelock): the "silent phone" rules of the route watch cry wolf.
 * Each test states what a careful reader of docs/STATUS.md expects; a FAILING test shows the false alarm.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { routeWatchTick } from '../src/modules/trips/routelock.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const A = place('sandton'), B = place('rosebank');

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550381', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/me/contacts', tok.rider, { name: 'Mom', phone: '+27825550199', notifyOnSos: true });
});
afterAll(async () => { await t?.close(); });

const tick = (s: number) => { t.clock.t += s * 1000; };
const trip = async (id: string, who = 'rider') => (await t.call('GET', `/v1/trips/${id}`, tok[who])).body;
const incidents = (id: string) => t.db.query('SELECT kind, silent, description FROM incidents WHERE trip_id = $1 ORDER BY created_at', [id]).then((r) => r.rows);
const east = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat, lng: p.lng + m / (111320 * Math.cos((p.lat * Math.PI) / 180)) });
const mid = (line: [number, number][]) => { const p = line[Math.floor(line.length / 2)]; return { lat: p[0], lng: p[1] }; };

async function started() {
  t.clock.t = Date.now();
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, B] })).body;
  const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId });
  expect(b.status).toBe(200);
  const id = b.body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  const pin = (await trip(id)).pin;
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  const st = await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin });
  expect(st.body.status).toBe('in_progress');
  const tr = await trip(id);
  return { id, pin: pin as string, line: tr.routeLock.line as [number, number][] };
}
async function finish(id: string) {
  await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
  await t.db.query(`UPDATE trips SET status = 'completed' WHERE id = $1 AND status <> 'completed'`, [id]);
}

describe('AUDIT route watch: silence is not an emergency', () => {
  it('poor GPS for 65 s (driver phone reporting every 5 s, rider phone in a pocket) must not raise an SOS', async () => {
    const a = await started();
    const on = mid(a.line);
    expect((await t.call('POST', '/v1/driver/location', tok.thabo, { ...on, accuracyM: 8 })).status).toBe(200);
    // Tunnel / urban canyon: the driver's phone keeps talking to FUO, but its fixes are rougher than 100 m.
    for (let i = 0; i < 13; i++) {
      tick(5);
      const r = await t.call('POST', '/v1/driver/location', tok.thabo, { ...on, accuracyM: 150 });
      expect(r.body).toMatchObject({ accepted: false, reason: 'low_accuracy' });
      await routeWatchTick(t.ctx);
    }
    const inc = await incidents(a.id);
    const sms = await t.db.query(`SELECT body FROM notifications WHERE template = 'sos_contact' AND recipient = '+27825550199'`);
    await finish(a.id);
    // STATUS.md: bad fixes "are ignored (so they can't set off a false route-lock alarm)".
    expect(inc.map((i: any) => `${i.kind}: ${i.description}`)).toEqual([]);
    expect(sms.rowCount).toBe(0);
  });

  it('one fix 250 m off the road, rider phone in a pocket: the 30 s grace and the question must still apply', async () => {
    await t.db.query(`DELETE FROM notifications WHERE template = 'sos_contact'`);
    const a = await started();
    const on = mid(a.line);
    tick(40); await t.call('POST', '/v1/driver/location', tok.thabo, on); await routeWatchTick(t.ctx);
    expect(await incidents(a.id)).toHaveLength(0);
    tick(5); await t.call('POST', '/v1/driver/location', tok.thabo, east(on, 250));   // a short detour, or a GPS wobble
    expect((await trip(a.id)).routeLock.watch.state).toBe('off');
    tick(5); await routeWatchTick(t.ctx);                                           // the next 5 s server tick
    const inc = await incidents(a.id);
    const state = (await trip(a.id)).routeLock.watch.state;
    await finish(a.id);
    // routelock.ts header: "more than 200 m for 30 seconds" -> silent alert + question, 20 s to answer. Only 5 s have passed.
    expect(inc.map((i: any) => `${i.kind}: ${i.description}`)).toEqual([]);
    expect(state).toBe('off');
  });
});
