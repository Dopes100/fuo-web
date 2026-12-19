/**
 * AUDIT (reviewer routelock): a trip with a stop on the way.
 * When the road is locked again mid-trip (destination change or "change route"), the new line is drawn
 * from the car through EVERY stop of the booking, including the one already visited (nothing records that a stop was reached).
 * The car driving straight to the new drop-off is then "off the route". A FAILING test shows the false alarm.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place } from './helpers.js';
import { routeWatchTick } from '../src/modules/trips/routelock.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
type P = { lat: number; lng: number };
const A = place('rosebank'), S1 = place('sandton'), B = place('fourways'), NEW = place('midrand');

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550381', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

const tick = (s: number) => { t.clock.t += s * 1000; };
const trip = async (id: string, who = 'rider') => (await t.call('GET', `/v1/trips/${id}`, tok[who])).body;
const incidents = (id: string) => t.db.query('SELECT kind, description FROM incidents WHERE trip_id = $1 ORDER BY created_at', [id]).then((r) => r.rows);
const metres = (a: P, b: P) => Math.hypot((a.lat - b.lat) * 111320, (a.lng - b.lng) * 111320 * Math.cos((a.lat * Math.PI) / 180));
const along = (a: P, b: P, f: number): P => ({ lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f });

/** Both phones are in the car and report every 20 s (the real apps: every 5 s and 10 s) at 60 km/h in a straight line. */
async function drive(id: string, from: P, to: P, uptoM = Infinity) {
  const total = metres(from, to), log: string[] = [];
  for (let m = 333; m <= Math.min(total, uptoM); m += 333) {
    tick(20);
    const p = along(from, to, m / total);
    await t.call('POST', '/v1/driver/location', tok.thabo, { ...p, accuracyM: 8 });
    await t.call('POST', `/v1/trips/${id}/ping`, tok.rider, p);
    await routeWatchTick(t.ctx);
    const w = (await trip(id)).routeLock.watch;
    log.push(`${m} m: ${w.state}${w.offM ? ` (${w.offM} m off)` : ""}`);
    if (w.state === 'sos') break;
  }
  return log;
}

describe('AUDIT route lock with a stop on the way', () => {
  it('after the stop, changing the drop-off must lock the road from the car to the new drop-off (not back through the stop)', async () => {
    t.clock.t = Date.now();
    await t.call('POST', '/v1/driver/online', tok.thabo, { lat: A.lat, lng: A.lng });
    const q = await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, S1, B] });
    expect(q.status).toBe(200);
    const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.body.quoteId, routeChoice: 'fastest' });
    expect(b.status).toBe(200);
    const id = b.body.id as string;
    const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
    await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
    const pin = (await trip(id)).pin;
    await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
    expect((await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin, location: { lat: A.lat, lng: A.lng } })).body.status).toBe('in_progress');

    // Pickup -> the stop -> half-way to the booked drop-off, exactly on the locked road: nothing happens (correct).
    const leg1 = await drive(id, A, S1);
    const here = along(S1, B, 0.5);
    const leg2 = await drive(id, S1, here);
    expect([...leg1, ...leg2].filter((l) => !l.endsWith(": ok"))).toEqual([]);
    expect(await incidents(id)).toEqual([]);

    // The rider now changes the drop-off (as in any ride app). The stop was visited 5 km ago.
    const ch = await t.call('POST', `/v1/trips/${id}/destination`, tok.rider, NEW);
    expect(ch.status).toBe(200);
    const line = (await trip(id)).routeLock.line as [number, number][];
    const backThroughStop = line.some((p) => metres({ lat: p[0], lng: p[1] }, S1) < 50);

    // The driver heads straight for the new drop-off.
    const log = await drive(id, here, NEW, 4000);
    const inc = await incidents(id);
    await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
    await t.db.query(`UPDATE trips SET status = 'completed' WHERE id = $1 AND status <> 'completed'`, [id]);
    expect({ newRoadGoesBackThroughTheVisitedStop: backThroughStop, watch: log, alarms: inc.map((i: any) => `${i.kind}: ${i.description}`) })
      .toEqual({ newRoadGoesBackThroughTheVisitedStop: false, watch: log.map((l) => l.replace(/: .*$/, ": ok")), alarms: [] });
  });
});
