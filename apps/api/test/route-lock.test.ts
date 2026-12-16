/** Route lock: choose fastest / medium / slowest, change it on the way, and the alarm when the car leaves the road. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { distanceToLine, routeWatchTick, OFF_FOR_S, ANSWER_S } from '../src/modules/trips/routelock.js';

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
});
afterAll(async () => { await t?.close(); });

const tick = (s: number) => { t.clock.t += s * 1000; };
const trip = async (id: string, who = 'rider') => (await t.call('GET', `/v1/trips/${id}`, tok[who])).body;
const incidents = (id: string) => t.db.query('SELECT kind, silent, description FROM incidents WHERE trip_id = $1 ORDER BY created_at', [id]).then((r) => r.rows);
const driverAt = (p: { lat: number; lng: number }) => t.call('POST', '/v1/driver/location', tok.thabo, p);

/** A point the given number of metres east of p. */
const east = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat, lng: p.lng + m / (111320 * Math.cos((p.lat * Math.PI) / 180)) });

/** Books with a route choice, driver accepts and starts with the PIN. Returns the trip id and the locked road. */
async function started(routeChoice?: string) {
  t.clock.t = Date.now();   // offers are timed by the database clock; each test moves the test clock on from here
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, B] })).body;
  const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId, ...(routeChoice ? { routeChoice } : {}) });
  expect(b.status).toBe(200);
  const id = b.body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  const pin = (await trip(id)).pin;
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  const st = await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin });
  expect(st.body.status).toBe('in_progress');
  const tr = await trip(id);
  return { id, pin: pin as string, line: tr.routeLock.line as [number, number][], fare: tr.fareCents };
}
async function finish(id: string) {
  await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
  await t.db.query(`UPDATE trips SET status = 'completed' WHERE id = $1 AND status <> 'completed'`, [id]);
}
const mid = (line: [number, number][]) => { const p = line[Math.floor(line.length / 2)]; return { lat: p[0], lng: p[1] }; };

describe('choosing the road', () => {
  it('offers fastest, medium and slowest, each with its road, marked approximate without a routing provider', async () => {
    const r = await t.call('POST', '/v1/routes/options', tok.rider, { stops: [A, B] });
    expect(r.status).toBe(200);
    expect(r.body.options.map((o: any) => o.choice)).toEqual(['fastest', 'medium', 'slowest']);
    const [f, m, s] = r.body.options;
    expect(f.durationS).toBeLessThanOrEqual(m.durationS);
    expect(m.durationS).toBeLessThanOrEqual(s.durationS);
    for (const o of r.body.options) { expect(o.line.length).toBeGreaterThan(2); expect(o.approximate).toBe(true); }
  });

  it('locks the chosen road on the trip; the fare does not change with the road', async () => {
    const a = await started('slowest');
    const r = await trip(a.id);
    expect(r.routeLock).toMatchObject({ choice: 'slowest', label: 'Slowest', watch: { state: 'ok' } });
    const d = await trip(a.id, 'thabo');
    expect(d.routeLock.warning).toMatch(/Leaving it alerts FUO security/);
    expect(d.routeLock.watch).toBeUndefined();   // the driver never sees the watch
    await finish(a.id);
    const b = await started();
    expect((await trip(b.id)).routeLock.choice).toBe('fastest');   // the default
    expect(b.fare).toBe(a.fare);
    await finish(b.id);
  });

  it('measures distance from the road in metres', () => {
    const line: [number, number][] = [[A.lat, A.lng], [B.lat, B.lng]];
    expect(distanceToLine(A, line)).toBeLessThan(1);
    expect(Math.round(distanceToLine(east(A, 300), line) / 10)).toBeGreaterThan(5);
  });
});

describe('on the way: change route', () => {
  it('only the rider can change it; the driver is told and the watch starts again', async () => {
    const a = await started('slowest');
    expect((await t.call('POST', `/v1/trips/${a.id}/route`, tok.thabo, { choice: 'fastest' })).status).toBe(403);
    const opts = await t.call('GET', `/v1/trips/${a.id}/routes`, tok.rider);
    expect(opts.body.current).toBe('slowest');
    expect(opts.body.options).toHaveLength(3);
    t.events.length = 0;
    const r = await t.call('POST', `/v1/trips/${a.id}/route`, tok.rider, { choice: 'fastest' });
    expect(r.status).toBe(200);
    expect(r.body.choice).toBe('fastest');
    expect(t.events.find((e) => e.channel === `user:${ids.thabo}` && e.event.type === 'route_changed')).toBeTruthy();
    expect((await trip(a.id)).routeLock.choice).toBe('fastest');
    expect((await trip(a.id)).paidWith).toMatch(/•••• \d{4}$|^FUO Wallet$/);
    const ev = await t.db.query(`SELECT data FROM trip_events WHERE trip_id = $1 AND type = 'route_changed'`, [a.id]);
    expect(ev.rows[0].data).toMatchObject({ from: 'slowest', to: 'fastest' });
    expect(ev.rows[0].data.line.length).toBeGreaterThan(1);
    expect(ev.rows[0].data.fromLine.length).toBeGreaterThan(1);
    // The road first approved at booking is kept as it was.
    const o = await t.db.query('SELECT route_original FROM trips WHERE id = $1', [a.id]);
    expect(o.rows[0].route_original.choice).toBe('slowest');
    expect(o.rows[0].route_original.line).toEqual(ev.rows[0].data.fromLine);
    await finish(a.id);
  });
});

describe('leaving the road', () => {
  it('within 200 m nothing happens', async () => {
    const a = await started();
    await driverAt(east(mid(a.line), 120)); tick(40); await driverAt(east(mid(a.line), 150));
    await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, mid(a.line));
    await routeWatchTick(t.ctx);
    expect((await trip(a.id)).routeLock.watch.state).toBe('ok');
    expect(await incidents(a.id)).toHaveLength(0);
    await finish(a.id);
  });

  it('off for 30 s: silent control-room alert and "Is everything OK?" to the rider only; the PIN answers it', async () => {
    const a = await started();
    const off = east(mid(a.line), 400);
    await driverAt(off);
    expect((await trip(a.id)).routeLock.watch.state).toBe('off');
    tick(OFF_FOR_S - 5); await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, off); await routeWatchTick(t.ctx);
    expect(await incidents(a.id)).toHaveLength(0);   // not yet: under 30 s
    t.events.length = 0;
    tick(6); await driverAt(off);
    const w = (await trip(a.id)).routeLock.watch;
    expect(w.state).toBe('checking');
    expect(Date.parse(w.expiresAt) - t.clock.t).toBe(ANSWER_S * 1000);
    expect(await incidents(a.id)).toMatchObject([{ kind: 'route_deviation', silent: true }]);
    expect(t.events.find((e) => e.channel === `user:${ids.rider}` && e.event.type === 'route_check')).toBeTruthy();
    expect(t.events.find((e) => e.channel === `user:${ids.thabo}` && /route_check|route_sos/.test(e.event.type))).toBeUndefined();
    expect((await t.call('POST', `/v1/trips/${a.id}/route-check`, tok.rider, { pin: '0000' === a.pin ? '1111' : '0000' })).body.error.code).toBe('pin_wrong');
    expect((await t.call('POST', `/v1/trips/${a.id}/route-check`, tok.thabo, { pin: a.pin })).status).toBe(403);
    const ok = await t.call('POST', `/v1/trips/${a.id}/route-check`, tok.rider, { pin: a.pin });
    expect(ok.body).toEqual({ ok: true });
    expect((await trip(a.id)).routeLock.watch.state).toBe('confirmed');
    // No new question for 3 minutes, even though the car is still off the road.
    tick(60); await driverAt(off); await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, off); await routeWatchTick(t.ctx);
    expect(await incidents(a.id)).toHaveLength(1);
    await finish(a.id);
  });

  it('no answer within 20 s: full SOS (control room, armed response, trusted contacts)', async () => {
    await t.call('POST', '/v1/me/contacts', tok.rider, { name: 'Mom', phone: '+27825550199', notifyOnSos: true });
    const a = await started();
    const off = east(mid(a.line), 400);
    await driverAt(off); tick(OFF_FOR_S); await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, off); await driverAt(off);
    expect((await trip(a.id)).routeLock.watch.state).toBe('checking');
    tick(ANSWER_S - 1); await routeWatchTick(t.ctx);
    expect((await trip(a.id)).routeLock.watch.state).toBe('checking');
    t.events.length = 0;
    tick(2); await routeWatchTick(t.ctx);
    const inc = await incidents(a.id);
    expect(inc.map((i: any) => i.kind)).toEqual(['route_deviation', 'sos']);
    expect(inc[1].description).toMatch(/No answer/);
    expect((await trip(a.id)).routeLock.watch.state).toBe('sos');
    expect(t.events.find((e) => e.channel === `user:${ids.rider}` && e.event.type === 'route_sos')).toBeTruthy();
    expect(t.events.find((e) => e.channel === `user:${ids.thabo}` && e.event.type === 'route_sos')).toBeUndefined();
    const sms = await t.db.query(`SELECT 1 FROM notifications WHERE template = 'sos_contact' AND recipient = '+27825550199'`);
    expect(sms.rowCount).toBeGreaterThan(0);
    // Late answers do not cancel an SOS.
    expect((await t.call('POST', `/v1/trips/${a.id}/route-check`, tok.rider, { pin: a.pin })).body).toEqual({ ok: true, sos: true });
    await finish(a.id);
  });

  it('the PIN backwards looks like OK but raises a silent duress alarm', async () => {
    const a = await started();
    const off = east(mid(a.line), 400);
    await driverAt(off); tick(OFF_FOR_S); await driverAt(off);
    const rev = [...a.pin].reverse().join('');
    const r = await t.call('POST', `/v1/trips/${a.id}/route-check`, tok.rider, { pin: rev });
    if (rev !== a.pin) {
      expect(r.body).toEqual({ ok: true });
      expect((await incidents(a.id)).map((i: any) => [i.kind, i.silent])).toEqual([['route_deviation', true], ['duress', true]]);
    }
    await finish(a.id);
  });

  it('Help raises the SOS at once', async () => {
    const a = await started();
    const off = east(mid(a.line), 400);
    await driverAt(off); tick(OFF_FOR_S); await driverAt(off);
    expect((await t.call('POST', `/v1/trips/${a.id}/route-check`, tok.rider, { help: true })).body).toEqual({ ok: true, sos: true });
    expect((await incidents(a.id)).map((i: any) => i.kind)).toEqual(['route_deviation', 'sos']);
    await finish(a.id);
  });

  it('more than 1 km off the road: SOS at once, no question', async () => {
    const a = await started();
    await driverAt(east(mid(a.line), 1500));
    const inc = await incidents(a.id);
    expect(inc.map((i: any) => i.kind)).toEqual(['sos']);
    expect(inc[0].description).toMatch(/1\.\d km off/);
    await finish(a.id);
  });

  it('going 1 km off while "Is everything OK?" is open is an SOS at once', async () => {
    const a = await started();
    const off = east(mid(a.line), 400);
    await driverAt(off); tick(OFF_FOR_S); await driverAt(off);
    expect((await trip(a.id)).routeLock.watch.state).toBe('checking');
    tick(3); await driverAt(east(mid(a.line), 1600));
    expect((await trip(a.id)).routeLock.watch.state).toBe('sos');
    expect((await incidents(a.id)).map((i: any) => i.kind)).toEqual(['route_deviation', 'sos']);
    await finish(a.id);
  });

  it("the rider's phone alone still catches it when the driver's phone is switched off", async () => {
    const a = await started();
    const off = east(mid(a.line), 400);
    await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, off);
    tick(OFF_FOR_S); await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, off);
    expect((await trip(a.id)).routeLock.watch.state).toBe('checking');
    await finish(a.id);
  });

  it("one phone saying 'on the road' does not hide the other phone saying 'off the road'", async () => {
    const a = await started();
    const off = east(mid(a.line), 400);
    await driverAt(off);
    await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, mid(a.line));
    expect((await trip(a.id)).routeLock.watch.state).toBe('off');
    tick(OFF_FOR_S); await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, mid(a.line)); await driverAt(off);
    expect((await trip(a.id)).routeLock.watch.state).toBe('checking');
    await finish(a.id);
  });

  it("the rider's phone going silent while off the road is an SOS", async () => {
    const a = await started();
    const off = east(mid(a.line), 400);
    await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, mid(a.line));
    await driverAt(off);
    tick(OFF_FOR_S + 1); await driverAt(off);   // the question goes out
    tick(5); await routeWatchTick(t.ctx);       // rider last heard 36 s ago
    const inc = await incidents(a.id);
    expect(inc.at(-1)).toMatchObject({ kind: 'sos' });
    expect(inc.at(-1).description).toMatch(/rider's phone went silent/);
    await finish(a.id);
  });

  it('both phones silent for 60 s during the trip is an SOS, with the last known position', async () => {
    const a = await started();
    await driverAt(mid(a.line)); await t.call('POST', `/v1/trips/${a.id}/ping`, tok.rider, mid(a.line));
    tick(59); await routeWatchTick(t.ctx);
    expect(await incidents(a.id)).toHaveLength(0);
    tick(2); await routeWatchTick(t.ctx);
    const inc = await incidents(a.id);
    expect(inc).toMatchObject([{ kind: 'sos' }]);
    expect(inc[0].description).toMatch(/Both phones went silent/);
    await finish(a.id);
  });

  it('changing the destination locks a new road with the same choice', async () => {
    const a = await started('medium');
    const r = await t.call('POST', `/v1/trips/${a.id}/destination`, tok.rider, place('eastgate'));
    expect(r.status).toBe(200);
    const tr = await trip(a.id);
    expect(tr.routeLock.choice).toBe('medium');
    expect(tr.routeLock.line).not.toEqual(a.line);
    await finish(a.id);
  });
});
