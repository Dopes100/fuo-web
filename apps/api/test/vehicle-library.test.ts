/** Vehicle library: staff upload a photo per make, model and colour; riders see the matching car with its plate. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { canonColour, matches, spellings } from '../src/modules/vehiclelib/service.js';

let t: T;
const tok: Record<string, string> = {};
const A = place('sandton'), B = place('rosebank');

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550391', thabo: '+27795550111' })) tok[k] = (await t.otpLogin(phone)).accessToken;
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
async function upload(token: string, contentType = 'image/png', bytes = PNG) {
  const r = await t.call('POST', '/v1/uploads', token, { purpose: 'vehicle_photo', contentType, sizeBytes: bytes.length });
  if (r.status !== 200) return r;
  const url = new URL(r.body.upload.url);
  const put = await t.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': contentType }, payload: bytes });
  expect(put.statusCode).toBe(200);
  return r;
}
const pathOf = (u: string) => { const x = new URL(u); return x.pathname + x.search; };

describe('matching rules', () => {
  it('reads colours the way drivers type them', () => {
    expect(canonColour('Grey')).toBe('grey');
    expect(canonColour('gray')).toBe('grey');
    expect(canonColour('Platinum Grey')).toBe('grey');
    expect(canonColour('Pearl White')).toBe('white');
    expect(canonColour('Platinum')).toBe('silver');
    expect(canonColour('Navy')).toBe('blue');
    expect(canonColour('sparkly')).toBeNull();
  });
  it('matches make spellings and model aliases, and needs the same colour', () => {
    const v = { id: 'x', make: 'Mercedes-Benz', model: 'V-Class', colour: 'black' as const, aliases: ['V300'], ride_class: null, image_key: 'k', updated_at: new Date() };
    expect(spellings(v).has('mercedesbenzvclass')).toBe(true);
    for (const mm of ['Mercedes-Benz V-Class', 'Mercedes V Class', 'Merc V300', 'V300', 'mercedes benz v300']) expect(matches(v, mm, 'Black')).toBe(true);
    expect(matches(v, 'Mercedes-Benz V-Class', 'White')).toBe(false);     // never a wrong-colour photo
    expect(matches(v, 'Mercedes-Benz C-Class', 'Black')).toBe(false);
    const polo = { ...v, make: 'Volkswagen', model: 'Polo Vivo', colour: 'grey' as const, aliases: [] };
    expect(matches(polo, 'VW Polo Vivo', 'Gray')).toBe(true);
    expect(matches(polo, 'VW Polo', 'Grey')).toBe(false);                 // a Polo is not a Polo Vivo unless staff add the alias
  });
});

describe('vehicle library', () => {
  it('seeds the demo photos: grey Polo Vivo (Saver), white Corolla (Economy), red C-Class (Premium), black V-Class (Executive Shuttle)', async () => {
    const r = await t.call('GET', '/v1/ride-classes', null);
    const by = Object.fromEntries(r.body.map((c: any) => [c.key, c.photo]));
    expect(by.saver).toMatchObject({ make: 'Volkswagen', model: 'Polo Vivo', colour: 'grey' });
    expect(by.premium).toMatchObject({ make: 'Mercedes-Benz', model: 'C-Class', colour: 'red' });
    expect(by.exec).toMatchObject({ make: 'Mercedes-Benz', model: 'V-Class', colour: 'black' });
    expect(by.economy).toMatchObject({ make: 'Toyota', model: 'Corolla', colour: 'white', painted: false });
    // The photo is served as an image anyone can load.
    const img = await t.app.inject({ method: 'GET', url: pathOf(by.saver.url) });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/webp');
    expect(img.rawPayload.length).toBeGreaterThan(10000);
  });

  it('shows the rider the photo of the car that is coming, with its plate', async () => {
    const d1 = driverSeed('d1');
    t.clock.t = Date.now();
    await t.call('POST', '/v1/driver/online', tok.thabo, { lat: d1.lat, lng: d1.lng });
    const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, B] })).body;
    const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId });
    const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
    expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo)).status).toBe(200);
    const trip = (await t.call('GET', `/v1/trips/${b.body.id}`, tok.rider)).body;
    expect(trip.driver).toMatchObject({ vehicle: 'VW Polo Vivo', colour: 'Grey', plate: 'HX 42 KL GP' });
    expect(trip.driver.photoUrl).toMatch(/\/v1\/vehicle-library\/[0-9a-f-]{36}\/photo/);
    expect(trip.driver.photoPainted).toBe(false);
    expect(trip.driver.avatarUrl).toBeNull();   // Thabo has not uploaded a photo
    await t.call('POST', `/v1/trips/${b.body.id}/cancel`, tok.rider, { reason: 'changed_plans' });
  });

  it('only staff can upload library photos; drivers get the photo for their own car when they register it', async () => {
    expect((await upload(tok.rider)).status).toBe(403);
    expect((await t.call('POST', '/v1/admin/vehicle-library', tok.rider, { make: 'Toyota', model: 'Corolla', colour: 'silver', imageKey: 'vehicle_photo/00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000000.png' })).status).toBe(403);

    // A driver changes to a car the library doesn't have yet: no photo (riders see the details and plate only).
    const reg = { rideClass: 'saver', makeModel: 'Toyota Corolla Quest', colour: 'Silver', plate: 'CQ 11 TS GP', seats: 4 };
    let v = await t.call('PUT', '/v1/driver/vehicle', tok.thabo, reg);
    expect(v.status).toBe(200);
    expect(v.body.photo).toBeNull();
    let miss = (await t.call('GET', '/v1/admin/vehicle-library/missing', tok.admin)).body;
    expect(miss.find((m: any) => m.makeModel === 'Toyota Corolla Quest')).toMatchObject({ canonColour: 'silver', count: 1 });

    // Staff upload it.
    const up = await upload(tok.admin);
    expect(up.status).toBe(200);
    expect((await t.call('POST', '/v1/admin/vehicle-library', tok.admin, { make: 'Toyota', model: 'Corolla Quest', colour: 'sparkly', imageKey: up.body.key })).body.error.code).toBe('colour');
    const add = await t.call('POST', '/v1/admin/vehicle-library', tok.admin, { make: 'Toyota', model: 'Corolla Quest', colour: 'Silver', aliases: ['Quest'], imageKey: up.body.key });
    expect(add.status).toBe(200);
    expect(add.body).toMatchObject({ make: 'Toyota', model: 'Corolla Quest', colour: 'silver', replaced: false, demoPhoto: false });
    const img = await t.app.inject({ method: 'GET', url: pathOf(add.body.photoUrl) });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');

    // Now the driver's car has a photo, and it drops off the missing list.
    v = await t.call('PUT', '/v1/driver/vehicle', tok.thabo, reg);
    expect(v.body.photo).toMatchObject({ make: 'Toyota', model: 'Corolla Quest', colour: 'silver' });
    expect((await t.call('GET', '/v1/driver/me', tok.thabo)).body.readiness.vehicle.photo.id).toBe(add.body.id);
    miss = (await t.call('GET', '/v1/admin/vehicle-library/missing', tok.admin)).body;
    expect(miss.find((m: any) => m.makeModel === 'Toyota Corolla Quest')).toBeUndefined();
    const list = (await t.call('GET', '/v1/admin/vehicle-library', tok.admin)).body;
    expect(list.find((e: any) => e.id === add.body.id).vehiclesMatched).toBe(1);

    // The same colour of the same car again replaces the photo instead of adding a second one.
    const up2 = await upload(tok.admin, 'image/jpeg', Buffer.from('ffd8ffe000104a464946', 'hex'));
    const again = await t.call('POST', '/v1/admin/vehicle-library', tok.admin, { make: 'toyota', model: 'corolla quest', colour: 'Silver', imageKey: up2.body.key });
    expect(again.body).toMatchObject({ id: add.body.id, replaced: true });

    // A different colour does not match.
    v = await t.call('PUT', '/v1/driver/vehicle', tok.thabo, { ...reg, colour: 'White' });
    expect(v.body.photo).toBeNull();

    // Back to the grey Polo Vivo for the other tests.
    const d1 = driverSeed('d1');
    v = await t.call('PUT', '/v1/driver/vehicle', tok.thabo, { rideClass: 'saver', makeModel: d1.vehicle, colour: d1.colour, plate: d1.plate, seats: d1.seats });
    expect(v.body.photo).toMatchObject({ model: 'Polo Vivo', colour: 'grey' });
  });

  it('staff can set the example photo for a class, or turn a photo off', async () => {
    const list = (await t.call('GET', '/v1/admin/vehicle-library', tok.admin)).body;
    const quest = list.find((e: any) => e.model === 'Corolla Quest');
    const polo = list.find((e: any) => e.model === 'Polo Vivo');
    expect(polo.demoPhoto).toBe(true);
    expect((await t.call('PATCH', `/v1/admin/vehicle-library/${quest.id}`, tok.admin, { rideClass: 'nope' })).body.error.code).toBe('ride_class');
    expect((await t.call('PATCH', `/v1/admin/vehicle-library/${quest.id}`, tok.admin, { rideClass: 'economy' })).status).toBe(200);
    let classes = (await t.call('GET', '/v1/vehicle-library/classes', null)).body;
    expect(classes.economy).toMatchObject({ model: 'Corolla Quest' });

    // Turned off: no longer matched or shown, but the photo link still works (a trip screen already open doesn't break).
    expect((await t.call('PATCH', `/v1/admin/vehicle-library/${quest.id}`, tok.admin, { active: false })).body.active).toBe(false);
    classes = (await t.call('GET', '/v1/vehicle-library/classes', null)).body;
    expect(classes.economy).toMatchObject({ model: 'Corolla', colour: 'white' });   // back to the seeded example
    expect((await t.call('GET', '/v1/vehicle-library/match?makeModel=Toyota%20Corolla%20Quest&colour=Silver', tok.rider)).body.photo).toBeNull();
    expect((await t.app.inject({ method: 'GET', url: pathOf(quest.photoUrl) })).statusCode).toBe(200);

    // Options for the driver's form.
    const opts = (await t.call('GET', '/v1/vehicle-library/options', tok.thabo)).body;
    expect(opts.colours).toContain('grey');
    expect(opts.models).toContainEqual({ make: 'Volkswagen', model: 'Polo Vivo', colours: ['grey'] });
    expect(opts.models.find((m: any) => m.model === 'Corolla Quest')).toBeUndefined();
  });

  it('blueprint: one white Corolla photo painted in every other colour; the silver one shows for Naledi (Economy)', async () => {
    const list = (await t.call('GET', '/v1/admin/vehicle-library', tok.admin)).body;
    const corolla = list.filter((e: any) => e.make === 'Toyota' && e.model === 'Corolla' && e.active);
    const white = corolla.find((e: any) => e.colour === 'white');
    expect(white).toMatchObject({ painted: false, paintedFrom: null, rideClass: 'economy' });
    expect(corolla).toHaveLength(13);
    for (const e of corolla.filter((x: any) => x.colour !== 'white')) expect(e).toMatchObject({ painted: true, paintedFrom: white.id });

    // d2 Naledi drives a silver Toyota Corolla on Economy: the painted silver photo matches, and says it is painted.
    const m = (await t.call('GET', '/v1/vehicle-library/match?makeModel=Toyota%20Corolla&colour=Silver', tok.rider)).body;
    expect(m.photo).toMatchObject({ make: 'Toyota', model: 'Corolla', colour: 'silver', painted: true });
    expect(corolla.find((e: any) => e.colour === 'silver').vehiclesMatched).toBe(1);
    const img = await t.app.inject({ method: 'GET', url: pathOf(m.photo.url) });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/webp');
    // On a real Economy trip with Naledi, the rider sees the silver photo, marked as painted (the app labels it a colour preview).
    const d2 = driverSeed('d2');
    const naledi = (await t.otpLogin('+27745550122')).accessToken;
    t.clock.t = Date.now();
    await t.call('POST', '/v1/driver/online', naledi, { lat: d2.lat, lng: d2.lng });
    // Naledi uploads her own photo (face). Riders see it once she accepts.
    const ph = await t.call('POST', '/v1/uploads', naledi, { purpose: 'profile_photo', contentType: 'image/png', sizeBytes: PNG.length });
    expect(ph.status).toBe(200);
    const pu = new URL(ph.body.upload.url);
    expect((await t.app.inject({ method: 'PUT', url: pu.pathname + pu.search, headers: { 'content-type': 'image/png' }, payload: PNG })).statusCode).toBe(200);
    expect((await t.call('PUT', '/v1/me/photo', tok.rider, { key: ph.body.key })).body.error.code).toBe('upload_unknown');   // not the rider's file
    expect((await t.call('PUT', '/v1/me/photo', naledi, { key: ph.body.key })).body.photoUrl).toMatch(/^http/);
    expect((await t.call('GET', '/v1/me', naledi)).body.photoUrl).toMatch(/^http/);
    const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'economy', stops: [A, B] })).body;
    const bk = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId });
    const o = await t.call('GET', '/v1/driver/offer', naledi);
    expect((await t.call('POST', `/v1/offers/${o.body.id}/accept`, naledi)).status).toBe(200);
    const trip = (await t.call('GET', `/v1/trips/${bk.body.id}`, tok.rider)).body;
    expect(trip.driver).toMatchObject({ vehicle: 'Toyota Corolla', colour: 'Silver', plate: 'JT 19 PM GP', photoPainted: true });
    expect(trip.driver.photoUrl).toBe(m.photo.url);
    const face = await t.app.inject({ method: 'GET', url: pathOf(trip.driver.avatarUrl) });
    expect(face.statusCode).toBe(200);
    expect(face.rawPayload.equals(PNG)).toBe(true);
    await t.call('POST', `/v1/trips/${bk.body.id}/cancel`, tok.rider, { reason: 'changed_plans' });
    await t.call('POST', '/v1/driver/offline', naledi);
    // A red Corolla gets the painted red one.
    expect((await t.call('GET', '/v1/vehicle-library/match?makeModel=Toyota%20Corolla&colour=Red', tok.rider)).body.photo).toMatchObject({ colour: 'red', painted: true });
  });

  it('blueprint rules: white only, same make and model, and a painted photo never replaces a real one', async () => {
    const list = (await t.call('GET', '/v1/admin/vehicle-library', tok.admin)).body;
    const polo = list.find((e: any) => e.model === 'Polo Vivo' && e.colour === 'grey');
    const white = list.find((e: any) => e.model === 'Corolla' && e.colour === 'white');
    const key = async () => (await upload(tok.admin)).body.key;
    const post = async (b: any) => t.call('POST', '/v1/admin/vehicle-library', tok.admin, b);

    expect((await post({ make: 'Volkswagen', model: 'Polo Vivo', colour: 'red', imageKey: await key(), paintedFrom: polo.id })).body.error.code).toBe('painted_from');  // grey is not a blueprint
    expect((await post({ make: 'Toyota', model: 'Yaris', colour: 'red', imageKey: await key(), paintedFrom: white.id })).body.error.code).toBe('painted_from');       // other model
    expect((await post({ make: 'Toyota', model: 'Corolla', colour: 'white', imageKey: await key(), paintedFrom: white.id })).body.error.code).toBe('painted_from');   // itself

    // A real photo of a blue Corolla replaces the painted one ...
    const real = await post({ make: 'Toyota', model: 'Corolla', colour: 'blue', imageKey: await key() });
    expect(real.body).toMatchObject({ replaced: true, painted: false, paintedFrom: null });
    // ... and repainting from the blueprint afterwards leaves the real photo alone.
    const again = await post({ make: 'Toyota', model: 'Corolla', colour: 'blue', imageKey: await key(), paintedFrom: white.id });
    expect(again.body).toMatchObject({ id: real.body.id, skipped: 'real_photo', painted: false });
    // Repainting a colour that is still painted replaces the painted photo.
    const green = await post({ make: 'Toyota', model: 'Corolla', colour: 'green', imageKey: await key(), paintedFrom: white.id });
    expect(green.body).toMatchObject({ replaced: true, painted: true, paintedFrom: white.id });
    expect((await t.call('GET', '/v1/vehicle-library/match?makeModel=Toyota%20Corolla&colour=Blue', tok.rider)).body.photo).toMatchObject({ painted: false });
  });
});
