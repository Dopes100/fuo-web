/**
 * Favourite drivers: a rider saves the driver of a trip they took, and FUO offers their next trips to that driver first
 * when the driver is free, suitable and would reach the pickup at most 5 minutes (favourite_extra_s) after the driver
 * who would be asked anyway. Real HTTP API, PostgreSQL + PostGIS and Redis.
 *   F1  saving needs a trip with that driver that has started; saving twice keeps one; the list never shows a location
 *   F2  the trip screen marks a favourite driver, for the rider only
 *   F3  a favourite 2 km away is asked before a driver 500 m away, and the driver's offer says why
 *   F4  the favourite says no: the nearest driver is asked next, as usual
 *   F5  a favourite who would arrive more than 5 minutes later is not asked first
 *   F6  favourites never break the rules: a FUO Women ride goes to a woman driver, a premium ride to a premium car
 *   F7  "favourites first" turned off: the normal order
 *   F8  only two favourites go ahead of the others on one trip
 *   F9  a busy area: a favourite beyond the nearest 100 free drivers is still found and asked first
 *   F10 up to 20 favourites; removing one; a suspended favourite shows as not available and is never asked
 *   F11 "Download my data" lists favourites; deleting the account removes them
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setup, T, place } from './helpers.js';
import { signAccess } from '../src/lib/tokens.js';
import { positionsOf } from '../src/modules/location/service.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const P = place('sandton');
/** A point this many metres north of the Sandton pickup. */
const north = (m: number) => ({ lat: P.lat + m / 111_320, lng: P.lng });
const RIDERS = { r1: '+27715550901', r2: '+27715550902', r3: '+27715550903', r4: '+27715550904', r5: '+27715550905', amahle: '+27825550101' };

async function reset() {
  await t.db.query(`UPDATE trip_offers SET status = 'cancelled' WHERE status = 'pending'`);
  await t.db.query(`UPDATE trips SET status = 'cancelled' WHERE status NOT IN ('completed','cancelled','no_driver')`);
  await t.redis.del('drivers:geo');
  for (const k of await t.redis.keys('driver:*:state')) await t.redis.del(k);
}
async function online(who: string, metres: number) {
  expect((await t.call('POST', '/v1/driver/online', tok[who], north(metres))).body).toEqual({ online: true });
}
async function book(who: string, rideClass = 'saver', options: Record<string, unknown> = {}) {
  const q = await t.call('POST', '/v1/quotes', tok[who], { rideClass, stops: [P, place('rosebank')], options });
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const r = await t.call('POST', '/v1/trips', tok[who], { quoteId: q.body.quoteId });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string; status: string };
}
const offers = async (tripId: string) => (await t.db.query(`SELECT driver_id, favourite FROM trip_offers WHERE trip_id = $1 ORDER BY offered_at, id`, [tripId])).rows
  .map((o) => ({ driver: Object.keys(ids).find((k) => ids[k] === o.driver_id) ?? o.driver_id, favourite: o.favourite }));
async function decline(driver: string) {
  const o = await t.call('GET', '/v1/driver/offer', tok[driver]);
  expect((await t.call('POST', `/v1/offers/${o.body.id}/decline`, tok[driver])).status).toBe(200);
}
const favourite = (rider: string, driver: string) => t.db.query('INSERT INTO favourite_drivers (rider_id, driver_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ids[rider], ids[driver]]);
/** A whole trip from Sandton to Rosebank with this driver. */
async function ride(rider: string, driver: string) {
  await reset();
  await online(driver, 300);
  const trip = await book(rider);
  const o = await t.call('GET', '/v1/driver/offer', tok[driver]);
  expect(o.body?.trip_id).toBe(trip.id);
  expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok[driver])).status).toBe(200);
  return trip.id;
}
async function finish(rider: string, driver: string, tripId: string) {
  const pin = (await t.call('GET', `/v1/trips/${tripId}`, tok[rider])).body.pin;
  await t.call('POST', '/v1/driver/location', tok[driver], P);
  await t.call('POST', `/v1/trips/${tripId}/arrived`, tok[driver]);
  expect((await t.call('POST', `/v1/trips/${tripId}/start`, tok[driver], { pin })).body.status).toBe('in_progress');
  await t.call('POST', '/v1/driver/location', tok[driver], place('rosebank'));
  expect((await t.call('POST', `/v1/trips/${tripId}/complete`, tok[driver], { waitedUntilInside: true })).status).toBe(200);
}
/** Approved saver drivers copied from Thabo (as scripts/booking-load-test.ts does). */
async function cloneDrivers(n: number, prefix: string) {
  const drivers = (await t.db.query(`INSERT INTO users (phone, full_name, gender, status)
    SELECT $2 || lpad(g::text, 6, '0'), 'Copy driver', 'male', 'active' FROM generate_series(1, $1) g RETURNING id`, [n, prefix])).rows.map((r) => r.id as string);
  await t.db.query(`INSERT INTO user_roles (user_id, role) SELECT unnest($1::uuid[]), 'driver'`, [drivers]);
  await t.db.query(`INSERT INTO driver_profiles SELECT (jsonb_populate_record(NULL::driver_profiles, to_jsonb(dp) || jsonb_build_object('user_id', d))).*
    FROM driver_profiles dp, unnest($1::uuid[]) d WHERE dp.user_id = $2`, [drivers, ids.thabo]);
  await t.db.query(`INSERT INTO vehicles SELECT (jsonb_populate_record(NULL::vehicles, to_jsonb(v) || jsonb_build_object('id', gen_random_uuid(), 'driver_id', d,
    'plate', 'FV' || upper(substr(md5(d::text), 1, 8))))).* FROM vehicles v, unnest($1::uuid[]) d WHERE v.driver_id = $2 AND v.active`, [drivers, ids.thabo]);
  await t.db.query(`INSERT INTO driver_documents SELECT (jsonb_populate_record(NULL::driver_documents, to_jsonb(x) || jsonb_build_object('id', gen_random_uuid(), 'driver_id', d))).*
    FROM driver_documents x, unnest($1::uuid[]) d WHERE x.driver_id = $2`, [drivers, ids.thabo]);
  const tokens = await Promise.all(drivers.map((id) => signAccess(t.ctx.cfg.JWT_SECRET, 3600, { id, roles: ['driver'], sid: randomUUID() })));
  return { drivers, tokens };
}

beforeAll(async () => {
  t = await setup();
  const people = { ...RIDERS, thabo: '+27795550111', sipho: '+27615550133', ayesha: '+27845550155', lwazi: '+27835550170' };
  for (const [k, phone] of Object.entries(people)) { const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id; }
  for (const k of Object.keys(RIDERS))
    expect((await t.call('POST', '/v1/me/payment-methods', tok[k], { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2030 })).status).toBe(200);
}, 60000);
afterAll(async () => { await t?.close(); });

describe('favourite drivers', () => {
  let firstTrip = '';

  it('F1 saving a driver needs a trip with them that has started; saving twice keeps one; no location in the list', async () => {
    const nobody = await t.call('POST', '/v1/me/favourite-drivers', tok.r1, { tripId: randomUUID() });
    expect(nobody.status).toBe(404);
    firstTrip = await ride('r1', 'thabo');
    // Someone else's trip is not found; the rider's own trip before it has started cannot be used yet.
    expect((await t.call('POST', '/v1/me/favourite-drivers', tok.r2, { tripId: firstTrip })).status).toBe(404);
    const early = await t.call('POST', '/v1/me/favourite-drivers', tok.r1, { tripId: firstTrip });
    expect({ status: early.status, code: early.body.error?.code }).toEqual({ status: 409, code: 'not_ridden_yet' });
    await finish('r1', 'thabo', firstTrip);
    const saved = await t.call('POST', '/v1/me/favourite-drivers', tok.r1, { tripId: firstTrip });
    expect({ status: saved.status, body: saved.body }).toEqual({ status: 200, body: { driverId: ids.thabo, favourite: true } });
    expect((await t.call('POST', '/v1/me/favourite-drivers', tok.r1, { tripId: firstTrip })).status).toBe(200);
    const list = (await t.call('GET', '/v1/me/favourite-drivers', tok.r1)).body;
    expect({ first: list.first, max: list.max, n: list.drivers.length }).toEqual({ first: true, max: 20, n: 1 });
    expect(list.drivers[0]).toMatchObject({ driverId: ids.thabo, name: 'Thabo Mokoena', tripsTogether: 1, available: true });
    expect(Object.keys(list.drivers[0]).sort()).toEqual(['available', 'avatarUrl', 'colour', 'driverId', 'name', 'rating', 'savedAt', 'tripsTogether', 'vehicle']);
  });

  it('F2 the trip screen marks the favourite driver for the rider only', async () => {
    expect((await t.call('GET', `/v1/trips/${firstTrip}`, tok.r1)).body.driver.favourite).toBe(true);
    expect((await t.call('GET', `/v1/trips/${firstTrip}`, tok.thabo)).body.driver).not.toHaveProperty('favourite');
    expect((await t.call('GET', `/v1/trips/${firstTrip}`, tok.r2)).status).toBe(403);
  });

  let tripF3 = '';
  it('F3 a favourite 2 km away is asked before a driver 500 m away; the offer tells the driver why', async () => {
    await reset();
    await online('sipho', 500);
    await online('thabo', 2000);   // about 4.3 minutes later than Sipho
    const trip = await book('r1');
    tripF3 = trip.id;
    expect({ status: trip.status, offers: await offers(trip.id) }).toEqual({ status: 'offered', offers: [{ driver: 'thabo', favourite: true }] });
    const sent = t.events.filter((e) => e.event.type === 'offer' && e.event.tripId === trip.id);
    expect(sent.map((e) => [e.channel, e.event.favourite])).toEqual([[`user:${ids.thabo}`, true]]);
    expect((await t.call('GET', '/v1/driver/offer', tok.thabo)).body.favourite).toBe(true);
    const ev = (await t.db.query(`SELECT data FROM trip_events WHERE trip_id = $1 AND type = 'offered'`, [trip.id])).rows[0].data;
    expect(ev).toMatchObject({ driverId: ids.thabo, favourite: true });
  });

  it('F4 the favourite says no: the nearest driver is asked next, as usual', async () => {
    await decline('thabo');
    expect(await offers(tripF3)).toEqual([{ driver: 'thabo', favourite: true }, { driver: 'sipho', favourite: false }]);
    expect((await t.call('GET', '/v1/driver/offer', tok.sipho)).body.favourite).toBe(false);
  });

  it('F5 a favourite who would arrive more than 5 minutes later is not asked first', async () => {
    await reset();
    await online('sipho', 500);
    await online('thabo', 2700);   // about 6 minutes later than Sipho
    const trip = await book('r1');
    expect(await offers(trip.id)).toEqual([{ driver: 'sipho', favourite: false }]);
  });

  it('F6 favourites never break the rules: FUO Women goes to a woman driver, premium to a premium car', async () => {
    await favourite('amahle', 'thabo');
    await reset();
    await online('thabo', 300);
    await online('ayesha', 1000);
    const women = await book('amahle', 'saver', { womenOnly: true });
    expect(await offers(women.id)).toEqual([{ driver: 'ayesha', favourite: false }]);
    await reset();
    await online('thabo', 300);    // saver car, favourite of r1
    await online('lwazi', 1000);   // premium car
    const premium = await book('r1', 'premium');
    expect(await offers(premium.id)).toEqual([{ driver: 'lwazi', favourite: false }]);
  });

  it('F7 with "favourites first" turned off, the normal order applies', async () => {
    expect((await t.call('PATCH', '/v1/me', tok.r1, { favouritesFirst: false })).status).toBe(200);
    expect((await t.call('GET', '/v1/me', tok.r1)).body.favourites_first).toBe(false);
    expect((await t.call('GET', '/v1/me/favourite-drivers', tok.r1)).body.first).toBe(false);
    await reset();
    await online('sipho', 500);
    await online('thabo', 2000);
    const trip = await book('r1');
    expect(await offers(trip.id)).toEqual([{ driver: 'sipho', favourite: false }]);
    expect((await t.call('PATCH', '/v1/me', tok.r1, { favouritesFirst: true })).status).toBe(200);
    expect((await t.call('GET', '/v1/me/favourite-drivers', tok.r1)).body.first).toBe(true);
  });

  it('F8 only two favourites go ahead of the others on one trip', async () => {
    const { drivers, tokens } = await cloneDrivers(1, '+27681');
    ids.copy = drivers[0]; tok.copy = tokens[0];
    for (const d of ['thabo', 'ayesha', 'copy']) await favourite('r2', d);
    await reset();
    await online('sipho', 500);
    await online('thabo', 1700);
    await online('ayesha', 1800);
    await online('copy', 1900);
    const trip = await book('r2');
    await decline('thabo');
    await decline('ayesha');
    expect(await offers(trip.id)).toEqual([{ driver: 'thabo', favourite: true }, { driver: 'ayesha', favourite: true }, { driver: 'sipho', favourite: false }]);
  });

  it('F9 in a busy area, a favourite beyond the nearest 100 free drivers is still asked first', async () => {
    await favourite('r3', 'thabo');
    await reset();
    const { tokens } = await cloneDrivers(101, '+27682');
    for (let i = 0; i < tokens.length; i += 25)
      await Promise.all(tokens.slice(i, i + 25).map((tk, j) => t.call('POST', '/v1/driver/online', tk, { lat: P.lat + ((i + j) % 11 - 5) * 0.0003, lng: P.lng + ((i + j) % 7 - 3) * 0.0003 })));
    await online('thabo', 1500);   // about 4.3 minutes later than the copy driver standing at the pickup
    // The direct lookup that finds him: distance from the pickup, and nothing for a driver who is not online.
    const pos = await positionsOf(t.ctx, [ids.thabo, ids.sipho], P);
    expect(pos.map((p) => p.driverId)).toEqual([ids.thabo]);
    expect(Math.abs(pos[0].distanceM - 1500)).toBeLessThan(5);
    const trip = await book('r3');
    expect((await offers(trip.id))[0]).toEqual({ driver: 'thabo', favourite: true });
    await reset();
  });

  it('F10 up to 20 favourites; removing one; a suspended favourite is shown as not available and never asked', async () => {
    const tripId = await ride('r4', 'sipho');
    await finish('r4', 'sipho', tripId);
    await t.db.query(`INSERT INTO favourite_drivers (rider_id, driver_id) SELECT $1, id FROM users WHERE id NOT IN ($1, $2) ORDER BY created_at LIMIT 20`, [ids.r4, ids.sipho]);
    const full = await t.call('POST', '/v1/me/favourite-drivers', tok.r4, { tripId });
    expect({ status: full.status, code: full.body.error?.code }).toEqual({ status: 409, code: 'favourites_full' });
    const some = (await t.call('GET', '/v1/me/favourite-drivers', tok.r4)).body.drivers[0].driverId;
    expect((await t.call('DELETE', `/v1/me/favourite-drivers/${some}`, tok.r4)).body).toEqual({ driverId: some, favourite: false, removed: true });
    expect((await t.call('DELETE', `/v1/me/favourite-drivers/${some}`, tok.r4)).body.removed).toBe(false);
    expect((await t.call('POST', '/v1/me/favourite-drivers', tok.r4, { tripId })).status).toBe(200);
    expect((await t.call('GET', '/v1/me/favourite-drivers', tok.r4)).body.drivers).toHaveLength(20);

    await t.db.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [ids.ayesha]);
    const mine = (await t.call('GET', '/v1/me/favourite-drivers', tok.r2)).body.drivers;
    expect(mine.find((d: any) => d.driverId === ids.ayesha).available).toBe(false);
    await reset();
    await online('sipho', 500);
    await t.redis.geoadd('drivers:geo', north(1500).lng, north(1500).lat, ids.ayesha);   // her phone still reports
    await t.redis.hset(`driver:${ids.ayesha}:state`, { ...north(1500), at: t.ctx.now().getTime() });
    const trip = await book('r2');
    expect(await offers(trip.id)).toEqual([{ driver: 'sipho', favourite: false }]);
    await t.db.query(`UPDATE users SET status = 'active' WHERE id = $1`, [ids.ayesha]);
  });

  it('F11 "Download my data" lists favourites; deleting the account removes them', async () => {
    const tripId = await ride('r5', 'thabo');
    await finish('r5', 'thabo', tripId);
    expect((await t.call('POST', '/v1/me/favourite-drivers', tok.r5, { tripId })).status).toBe(200);
    const data = (await t.call('GET', '/v1/me/export', tok.r5)).body;
    expect(data.favouriteDrivers.map((f: any) => f.driver)).toEqual(['Thabo']);
    expect(data.riderProfile.favourites_first).toBe(true);
    expect((await t.call('DELETE', '/v1/me', tok.r5)).status).toBe(200);
    expect((await t.db.query('SELECT count(*)::int AS n FROM favourite_drivers WHERE rider_id = $1', [ids.r5])).rows[0].n).toBe(0);
  });
});
