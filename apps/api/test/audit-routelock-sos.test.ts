/**
 * AUDIT (reviewer routelock): SOS and incident reliability.
 * Each test states the safe behaviour; a FAILING test shows the defect.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { routeWatchTick, OFF_FOR_S } from '../src/modules/trips/routelock.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const A = place('sandton'), B = place('rosebank');

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550381', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  tok.control = (await t.staffLogin('control@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

const tick = (s: number) => { t.clock.t += s * 1000; };
const trip = async (id: string, who = 'rider') => (await t.call('GET', `/v1/trips/${id}`, tok[who])).body;
const east = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat, lng: p.lng + m / (111320 * Math.cos((p.lat * Math.PI) / 180)) });
const mid = (line: [number, number][]) => { const p = line[Math.floor(line.length / 2)]; return { lat: p[0], lng: p[1] }; };
const incidents = (id: string) => t.db.query(`SELECT i.id, i.kind, i.status, i.description, (SELECT count(*)::int FROM dispatches d WHERE d.incident_id = i.id) AS units,
  (SELECT array_agg(e.type ORDER BY e.id) FROM incident_events e WHERE e.incident_id = i.id) AS events FROM incidents i WHERE i.trip_id = $1 ORDER BY i.created_at`, [id]).then((r) => r.rows);
const freeUnits = async () => { await t.db.query(`UPDATE response_units SET status = 'available'`); };

async function started() {
  t.clock.t = Date.now();
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, B] })).body;
  const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId });
  expect(b.status).toBe(200);
  const id = b.body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  const pin = (await trip(id)).pin as string;
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  const st = await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin });
  expect(st.body.status).toBe('in_progress');
  return { id, pin, line: (await trip(id)).routeLock.line as [number, number][] };
}
async function finish(id: string) {
  await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
  await t.db.query(`UPDATE trips SET status = 'completed' WHERE id = $1 AND status <> 'completed'`, [id]);
}

describe('AUDIT SOS: "pushes and unit dispatch happen after the commit and may be retried"', () => {
  it('a retry after a failed first attempt still sends the unit and tells the control room', async () => {
    await freeUnits();
    const real = t.ctx.publish; let blips = 0;
    // One Redis hiccup at the worst moment: the incident is saved, the control-room push fails.
    t.ctx.publish = async (c, e) => { if (c === 'control-room' && (e as any).type === 'incident' && !blips++) throw new Error('simulated Redis blip'); return real(c, e); };
    const errs = t.ctx.log.error; t.ctx.log.error = () => {};
    const body = { kind: 'sos', location: { lat: A.lat, lng: A.lng }, accuracyM: 12, clientRef: 'audit-sos-retry-0001' };
    t.events.length = 0;
    const first = await t.call('POST', '/v1/safety/sos', tok.rider, body);
    const second = await t.call('POST', '/v1/safety/sos', tok.rider, body);   // the app retries with the SAME clientRef (sos.tsx)
    t.ctx.publish = real; t.ctx.log.error = errs;
    const inc = (await t.db.query(`SELECT i.status, (SELECT count(*)::int FROM dispatches d WHERE d.incident_id = i.id) AS units FROM incidents i
      JOIN sos_alerts a ON a.incident_id = i.id WHERE a.client_ref = $1`, [body.clientRef])).rows;
    const pushed = t.events.some((e) => e.channel === 'control-room' && e.event.type === 'incident');
    expect(first.status).toBe(500);
    expect(second.status).toBe(200);
    expect(inc).toHaveLength(1);
    expect({ appToldUnitOnTheWay: !!second.body.unit, unitsSent: inc[0].units, incidentStatus: inc[0].status, controlRoomPushed: pushed })
      .toEqual({ appToldUnitOnTheWay: true, unitsSent: 1, incidentStatus: 'dispatched', controlRoomPushed: true });
  });
});

describe('AUDIT route watch: the alarm is committed before it is raised', () => {
  it('a database hiccup while raising the route-lock SOS is retried, not lost', async () => {
    await freeUnits();
    const a = await started();
    await t.db.query(`CREATE OR REPLACE FUNCTION audit_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated database hiccup'; END $$`);
    await t.db.query(`CREATE TRIGGER audit_boom BEFORE INSERT ON incidents FOR EACH ROW EXECUTE FUNCTION audit_boom()`);
    const errs = t.ctx.log.error; let logged = 0; t.ctx.log.error = () => { logged++; };
    const far = east(mid(a.line), 1500);
    await t.call('POST', '/v1/driver/location', tok.thabo, far);            // > 1 km off: SOS at once
    await t.db.query(`DROP TRIGGER audit_boom ON incidents`);                // the hiccup is over
    t.ctx.log.error = errs;
    for (let i = 0; i < 6; i++) { tick(5); await t.call('POST', '/v1/driver/location', tok.thabo, far); await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, far); await routeWatchTick(t.ctx); }
    const inc = await incidents(a.id);
    const watch = (await trip(a.id)).routeLock.watch.state;
    await finish(a.id);
    expect(logged).toBeGreaterThan(0);
    // The rider's app shows "FUO is sending help" (watch 'sos'), so an incident must exist in the control room.
    expect({ riderAppSays: watch, incidentsInControlRoom: inc.map((i: any) => i.kind) }).toEqual({ riderAppSays: 'sos', incidentsInControlRoom: ['sos'] });
  });

  it('after the control room closes a route-lock SOS as a false alarm, the watch protects the rest of the trip', async () => {
    await freeUnits();
    const a = await started();
    const on = mid(a.line);
    await t.call('POST', '/v1/driver/location', tok.thabo, east(on, 1100));   // GPS glitch, 1.1 km out
    const first = await incidents(a.id);
    expect(first.map((i: any) => i.kind)).toEqual(['sos']);
    const closed = await t.call('POST', `/v1/control/incidents/${first[0].id}/false_alarm`, tok.control, { note: 'Called the rider: GPS glitch, all fine.' });
    expect(closed.status).toBe(200);
    // Ten minutes later the car really leaves the road and both phones go dark.
    tick(600); await t.call('POST', '/v1/driver/location', tok.thabo, on); await routeWatchTick(t.ctx);
    tick(10); await t.call('POST', '/v1/driver/location', tok.thabo, east(on, 5000)); await routeWatchTick(t.ctx);
    tick(300); await routeWatchTick(t.ctx);
    const after = await incidents(a.id);
    await finish(a.id);
    expect(after.map((i: any) => `${i.kind}/${i.status}`)).toHaveLength(2);
  });
});

describe('AUDIT control room view', () => {
  it('learns that the rider answered "Is everything OK?" with the PIN', async () => {
    await freeUnits();
    const a = await started();
    const off = east(mid(a.line), 400);
    await t.call('POST', '/v1/driver/location', tok.thabo, off); tick(OFF_FOR_S); await t.call('POST', '/v1/driver/location', tok.thabo, off);
    expect((await t.call('POST', `/v1/trips/${a.id}/route-check`, tok.rider, { pin: a.pin })).body).toEqual({ ok: true });
    const inc = await incidents(a.id);
    const open = (await t.call('GET', '/v1/control/incidents', tok.control)).body.filter((i: any) => i.trip_id === a.id);
    await finish(a.id);
    expect(inc.map((i: any) => i.kind)).toEqual(['route_deviation']);
    // Either the alert is closed/updated, or its timeline says the rider answered.
    expect({ stillListedAsNew: open.some((i: any) => i.status === 'open'), timeline: inc[0].events }).toEqual({ stillListedAsNew: false, timeline: ['raised', 'answered'] });
  });

  it('an online driver with no trip who presses SOS with no GPS fix still gets a location (FUO has his last position)', async () => {
    await freeUnits();
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    const r = await t.call('POST', '/v1/safety/sos', tok.thabo, { kind: 'sos', clientRef: 'audit-sos-driver-0001' });
    const inc = (await t.db.query(`SELECT i.location IS NOT NULL AS has_location, i.reporter_role, (SELECT count(*)::int FROM dispatches d WHERE d.incident_id = i.id) AS units
      FROM incidents i JOIN sos_alerts a ON a.incident_id = i.id WHERE a.client_ref = 'audit-sos-driver-0001'`)).rows[0];
    expect(r.status).toBe(200);
    expect(inc).toEqual({ has_location: true, reporter_role: 'driver', units: 1 });
  });
});
