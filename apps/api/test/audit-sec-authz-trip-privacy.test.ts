/**
 * Audit (sec-authz): what the two people on a trip can learn about each other, and who a silent alarm is raised for.
 *  - src/modules/trips/service.ts getTrip(): "Drivers see only the destination area until the PIN is verified".
 *  - src/modules/trips/service.ts verifyPin(): the PIN typed backwards "silently raises a duress incident" for the rider in danger.
 *  - FUO rule: rider and driver phone numbers stay masked (calls go through POST /v1/trips/:id/call).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const metres = (a: [number, number], b: { lat: number; lng: number }) => Math.hypot((a[0] - b.lat) * 111_320, (a[1] - b.lng) * 111_320 * Math.cos(b.lat * Math.PI / 180));

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ amahle: '+27825550101', kagiso: '+27715550132', priya: '+27835550177', thabo: driverSeed('d1').phone })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  tok.control = (await t.staffLogin('control@fuo.test')).accessToken;
  for (const k of ['amahle', 'kagiso', 'priya']) await t.call('POST', '/v1/me/payment-methods', tok[k], { token: `tok_${k}`, brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  await t.call('POST', '/v1/driver/online', tok.thabo, place('sandton'));
}, 60000);
afterAll(async () => { await t?.close(); });

async function bookAndAccept(rider: string, from: string, to: string, extra: Record<string, unknown> = {}) {
  await t.call('POST', '/v1/driver/location', tok.thabo, place(from));
  const q = await t.call('POST', '/v1/quotes', tok[rider], { rideClass: 'saver', stops: [place(from), place(to)] });
  const made = await t.call('POST', '/v1/trips', tok[rider], { quoteId: q.body.quoteId, ...extra });
  expect(made.status, JSON.stringify(made.body).slice(0, 300)).toBe(200);
  const trip = made.body;
  const offer = (await t.call('GET', '/v1/driver/offer', tok.thabo)).body;
  expect(offer, `no offer; trip status ${trip.status}; skipped: ${JSON.stringify((await t.db.query('SELECT type, data FROM trip_events WHERE trip_id = $1', [trip.id])).rows).slice(0, 400)}`).toBeTruthy();
  expect((await t.call('POST', `/v1/offers/${offer.id}/accept`, tok.thabo)).body.status).toBe('accepted');
  return trip;
}

describe('before the PIN', () => {
  it('nothing the driver can fetch gives the exact destination', async () => {
    const drop = place('rosebank');
    const trip = await bookAndAccept('amahle', 'sandton', 'rosebank');
    const view = (await t.call('GET', `/v1/trips/${trip.id}`, tok.thabo)).body;
    const mine = (await t.call('GET', '/v1/trips', tok.thabo)).body.find((x: any) => x.id === trip.id);
    const routes = (await t.call('GET', `/v1/trips/${trip.id}/routes`, tok.thabo)).body;
    const before = t.events.length;
    await t.call('POST', `/v1/trips/${trip.id}/route`, tok.amahle, { choice: routes.options?.[1]?.choice ?? routes.current });   // rider picks another road
    const pushed = t.events.slice(before).find((e) => e.channel === `user:${ids.thabo}` && e.event.type === 'route_changed');
    const end = (line?: [number, number][]) => (line?.length ? Math.round(metres(line[line.length - 1], drop)) : null);
    const pinVerified = !!(await t.db.query('SELECT verified_at FROM pins WHERE trip_id = $1', [trip.id])).rows[0].verified_at;
    await t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.control, { reason: 'audit test' });   // frees the driver for the next test
    expect({
      tripViewDropoff: view.dropoff,                                                   // this part is right: area only
      pinVerified,
      myTripsDropoffAddress: mine?.dropoff_address ?? null,
      routeLockLineEndsMetresFromDropoff: end(view.routeLock?.line),
      routeOptionsLineEndsMetresFromDropoff: end(routes.options?.[0]?.line),
      routeChangedEventLineEndsMetresFromDropoff: end(pushed?.event.line),
    }).toEqual({
      tripViewDropoff: { area: expect.any(String) }, pinVerified: false,
      myTripsDropoffAddress: null, routeLockLineEndsMetresFromDropoff: null, routeOptionsLineEndsMetresFromDropoff: null, routeChangedEventLineEndsMetresFromDropoff: null,
    });
  });
});

describe('phone numbers', () => {
  it('a rider cannot read the driver\'s real phone number', async () => {
    const trip = await bookAndAccept('kagiso', 'sandton', 'melrose', { bookedFor: { name: 'A friend', phone: '+27715550999' } });
    const view = (await t.call('GET', `/v1/trips/${trip.id}`, tok.kagiso)).body;
    expect(JSON.stringify(view.driver)).not.toContain(driverSeed('d1').phone);                 // the trip view itself is clean
    const token = String(view.trackUrl ?? '').split('/').pop();
    const pub = await t.call('GET', `/v1/track/${token}`);                                     // no sign-in; the rider holds the link
    await t.call('POST', `/v1/trips/${trip.id}/cancel`, tok.control, { reason: 'audit test' });
    expect({ trackStatus: pub.status, driverPhoneOnPublicPage: pub.body?.driver?.phone ?? null }).toEqual({ trackStatus: 200, driverPhoneOnPublicPage: null });
  });
});

describe('the PIN typed backwards (silent duress)', () => {
  it('is raised for the rider: the rider\'s contacts are alerted and the driver cannot find out', async () => {
    await t.call('POST', '/v1/me/contacts', tok.priya, { name: 'Priya\'s mother', phone: '+27835550401' });
    await t.call('POST', '/v1/me/contacts', tok.thabo, { name: 'Thabo\'s brother', phone: '+27835550402' });
    const trip = await bookAndAccept('priya', 'melrose', 'maboneng');
    const pin = (await t.call('GET', `/v1/trips/${trip.id}`, tok.priya)).body.pin as string;
    await t.call('POST', `/v1/trips/${trip.id}/arrived`, tok.thabo);
    const start = await t.call('POST', `/v1/trips/${trip.id}/start`, tok.thabo, { pin: [...pin].reverse().join(''), location: place('melrose') });
    expect(start.body.status).toBe('in_progress');
    const inc = (await t.db.query('SELECT * FROM incidents WHERE trip_id = $1', [trip.id])).rows[0];
    expect(inc).toMatchObject({ kind: 'duress', silent: true });
    const sms = (await t.db.query(`SELECT recipient, body FROM notifications WHERE template = 'sos_contact'`)).rows;
    const board = (await t.call('GET', '/v1/control/incidents', tok.control)).body.find((i: any) => i.id === inc.id);
    const exported = (await t.call('GET', '/v1/me/export', tok.thabo)).body;
    expect({
      reporterRole: inc.reporter_role, reporterIsRider: inc.reporter_id === ids.priya,
      controlRoomIsToldToPhone: board.reporter_phone === driverSeed('d1').phone ? 'the driver' : 'the rider',
      riderContactAlerted: sms.some((s) => s.recipient === '+27835550401'),
      driverContactAlerted: sms.some((s) => s.recipient === '+27835550402'),
      alertText: sms[0]?.body.replace(/ on trip.*/, '') ?? null,
      driverSeesItInHisOwnDataExport: (exported.incidentsReported ?? []).some((i: any) => i.kind === 'duress'),
    }).toEqual({
      reporterRole: 'rider', reporterIsRider: true, controlRoomIsToldToPhone: 'the rider',
      riderContactAlerted: true, driverContactAlerted: false,
      alertText: 'FUO SAFETY: Priya Naidoo triggered an emergency alert',
      driverSeesItInHisOwnDataExport: false,
    });
  });
});
