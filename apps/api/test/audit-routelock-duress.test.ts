/**
 * AUDIT (reviewer routelock): the silent duress PIN.
 *  - at pickup the alarm is filed under the DRIVER: the driver's trusted contacts are texted, the rider's are not,
 *    and the driver can read the alarm in his own data export;
 *  - a duress alarm that carries no phone GPS gets no response unit, although FUO knows where the car is.
 * A FAILING test shows the defect.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { OFF_FOR_S } from '../src/modules/trips/routelock.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const A = place('sandton'), B = place('rosebank');
const RIDER_CONTACT = '+27825550199', DRIVER_CONTACT = '+27825550777';

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550381', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  expect((await t.call('POST', '/v1/me/contacts', tok.rider, { name: 'Mom', phone: RIDER_CONTACT, notifyOnSos: true })).status).toBe(200);
  expect((await t.call('POST', '/v1/me/contacts', tok.thabo, { name: 'Wife', phone: DRIVER_CONTACT, notifyOnSos: true })).status).toBe(200);
});
afterAll(async () => { await t?.close(); });

const tick = (s: number) => { t.clock.t += s * 1000; };
const trip = async (id: string, who = 'rider') => (await t.call('GET', `/v1/trips/${id}`, tok[who])).body;
const east = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat, lng: p.lng + m / (111320 * Math.cos((p.lat * Math.PI) / 180)) });
const mid = (line: [number, number][]) => { const p = line[Math.floor(line.length / 2)]; return { lat: p[0], lng: p[1] }; };
const rev = (p: string) => [...p].reverse().join('');
const incidents = (id: string) => t.db.query(`SELECT i.id, i.kind, i.silent, i.reporter_role, i.status, i.location IS NOT NULL AS has_location,
  (SELECT count(*)::int FROM dispatches d WHERE d.incident_id = i.id) AS units FROM incidents i WHERE i.trip_id = $1 ORDER BY i.created_at`, [id]).then((r) => r.rows);

/** Books, accepts, arrives. Returns the trip id and the PIN the rider sees. */
async function atPickup() {
  t.clock.t = Date.now();
  // Only 3 response units are seeded and only the control room frees them: each scenario starts with all of them free
  // (as freeUnits() does in audit-routelock-sos.test.ts), so "units were available" does not depend on test order.
  await t.db.query(`UPDATE response_units SET status = 'available'`);
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, B] })).body;
  const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId });
  expect(b.status).toBe(200);
  const id = b.body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  const pin = (await trip(id)).pin as string;
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  return { id, pin };
}
async function finish(id: string) {
  await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
  await t.db.query(`UPDATE trips SET status = 'completed' WHERE id = $1 AND status <> 'completed'`, [id]);
}

describe('AUDIT duress PIN at pickup (the rider says the PIN backwards)', () => {
  it("tells the RIDER's trusted contacts, not the driver's, and leaves nothing the driver can read", async () => {
    const a = await atPickup();
    const st = await t.call('POST', `/v1/trips/${a.id}/start`, tok.thabo, { pin: rev(a.pin), location: A });
    expect(st.body.status).toBe('in_progress');
    const inc = await incidents(a.id);
    expect(inc.map((i: any) => i.kind)).toEqual(['duress']);
    const sms = (await t.db.query(`SELECT recipient, body FROM notifications WHERE template = 'sos_contact' ORDER BY created_at`)).rows;
    const exp = await t.call('GET', '/v1/me/export', tok.thabo);
    await finish(a.id);
    const told = sms.map((s: any) => s.recipient);
    // ARCHITECTURE.md: "Typed backwards it still starts the trip, so the driver notices nothing".
    expect({ riderContactTold: told.includes(RIDER_CONTACT), driverContactTold: told.includes(DRIVER_CONTACT), filedUnder: inc[0].reporter_role,
      driverCanReadIt: (exp.body.incidentsReported ?? []).map((i: any) => i.kind) })
      .toEqual({ riderContactTold: true, driverContactTold: false, filedUnder: 'rider', driverCanReadIt: [] });
  });
});

describe('AUDIT duress alarms and the response unit', () => {
  it('reversed PIN at the route check sends a unit, as the plain SOS from the same screen does', async () => {
    // Trip 1: the rider presses Help -> SOS -> nearest unit is sent.
    const a = await atPickup();
    await t.call('POST', `/v1/trips/${a.id}/start`, tok.thabo, { pin: a.pin });
    const line = (await trip(a.id)).routeLock.line as [number, number][];
    const off = east(mid(line), 400);
    await t.call('POST', '/v1/driver/location', tok.thabo, off); tick(OFF_FOR_S); await t.call('POST', '/v1/driver/location', tok.thabo, off);
    expect((await t.call('POST', `/v1/trips/${a.id}/route-check`, tok.rider, { help: true })).body).toEqual({ ok: true, sos: true });
    const help = (await incidents(a.id)).find((i: any) => i.kind === 'sos');
    await finish(a.id);
    expect(help.units).toBe(1);

    // Trip 2: the rider types the PIN backwards (hijack in progress) -> duress.
    const b = await atPickup();
    await t.call('POST', `/v1/trips/${b.id}/start`, tok.thabo, { pin: b.pin });
    await t.call('POST', '/v1/driver/location', tok.thabo, off); tick(OFF_FOR_S); await t.call('POST', '/v1/driver/location', tok.thabo, off);
    expect((await trip(b.id)).routeLock.watch.state).toBe('checking');
    expect((await t.call('POST', `/v1/trips/${b.id}/route-check`, tok.rider, { pin: rev(b.pin) })).body).toEqual({ ok: true });
    const duress = (await incidents(b.id)).find((i: any) => i.kind === 'duress');
    const free = (await t.db.query(`SELECT count(*)::int AS n FROM response_units WHERE status = 'available'`)).rows[0].n;
    await finish(b.id);
    expect(free).toBeGreaterThan(0);                 // units were available
    expect(duress.has_location).toBe(true);          // FUO knows where the car is (driver's last fix)
    expect({ kind: duress.kind, unitsSent: duress.units, status: duress.status }).toEqual({ kind: 'duress', unitsSent: 1, status: 'dispatched' });
  });

  it('reversed PIN at pickup with no GPS in the request still sends a unit to the car', async () => {
    const a = await atPickup();
    await t.call('POST', '/v1/driver/location', tok.thabo, { ...A, accuracyM: 5 });   // FUO has the driver's position
    const st = await t.call('POST', `/v1/trips/${a.id}/start`, tok.thabo, { pin: rev(a.pin) });   // app had no last-known fix to send
    expect(st.body.status).toBe('in_progress');
    const d = (await incidents(a.id)).find((i: any) => i.kind === 'duress');
    const free = (await t.db.query(`SELECT count(*)::int AS n FROM response_units WHERE status = 'available'`)).rows[0].n;
    await finish(a.id);
    expect(free).toBeGreaterThan(0);
    expect(d.has_location).toBe(true);
    expect({ unitsSent: d.units, status: d.status }).toEqual({ unitsSent: 1, status: 'dispatched' });
  });
});
