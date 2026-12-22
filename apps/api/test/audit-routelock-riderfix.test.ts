/**
 * AUDIT (reviewer routelock): the rider phone's position is treated as the car's position,
 * with no GPS-quality filter and no check that the rider is in the car.
 * A FAILING test shows the false alarm.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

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
const incidents = (id: string) => t.db.query(`SELECT kind, silent, description, round(ST_Y(location::geometry)::numeric, 4) AS lat, round(ST_X(location::geometry)::numeric, 4) AS lng
  FROM incidents WHERE trip_id = $1 ORDER BY created_at`, [id]).then((r) => r.rows);
const east = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat, lng: p.lng + m / (111320 * Math.cos((p.lat * Math.PI) / 180)) });
const mid = (line: [number, number][]) => { const p = line[Math.floor(line.length / 2)]; return { lat: p[0], lng: p[1] }; };

async function started(extra: Record<string, unknown> = {}) {
  t.clock.t = Date.now();
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, B] })).body;
  const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId, ...extra });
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

describe('AUDIT route watch: the rider phone is not a trusted car position', () => {
  it('one rough rider fix (cell-tower quality, 1.3 km out) must not raise an SOS while the driver GPS is on the road', async () => {
    const a = await started();
    const on = mid(a.line);
    await t.call('POST', '/v1/driver/location', tok.thabo, { ...on, accuracyM: 6 });
    tick(5);
    // The rider's phone is in a bag: the OS hands back a network fix. The app sends no accuracy; the route would strip it anyway.
    const ping = await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, { ...east(on, 1300), accuracyM: 1500 });
    const inc = await incidents(a.id);
    const sms = await t.db.query(`SELECT body FROM notifications WHERE template = 'sos_contact'`);
    await finish(a.id);
    expect(ping.status).toBe(200);
    // The same fix from the DRIVER would be dropped by judgeFix (accuracy > 100 m). From the rider it is an armed-response SOS.
    expect(inc.map((i: any) => `${i.kind}: ${i.description}`)).toEqual([]);
    expect(sms.rowCount).toBe(0);
  });

  it('ride booked for someone else: the booker watching from home must not set off the alarm', async () => {
    await t.db.query(`DELETE FROM notifications WHERE template = 'sos_contact'`);
    const a = await started({ bookedFor: { name: 'Gogo', phone: '0825550402' } });
    const on = mid(a.line);
    await t.call('POST', '/v1/driver/location', tok.thabo, { ...on, accuracyM: 6 });
    tick(5);
    // The booker is at home in Fourways (about 10 km from the Sandton -> Rosebank road) with the trip screen open.
    // apps/mobile useRiderPing() sends this phone's own GPS for every in-progress trip that has a route lock.
    const home = place('fourways');
    const ping = await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, { lat: home.lat, lng: home.lng });
    const inc = await incidents(a.id);
    const sms = await t.db.query(`SELECT body FROM notifications WHERE template = 'sos_contact'`);
    await finish(a.id);
    expect(ping.status).toBe(200);
    expect(inc.map((i: any) => `${i.kind} at ${i.lat},${i.lng}: ${i.description}`)).toEqual([]);
    expect(sms.rowCount).toBe(0);
  });
});
