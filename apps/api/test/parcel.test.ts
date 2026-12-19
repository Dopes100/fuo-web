/**
 * Parcel deliveries: the rider names the other person (receiver when sending, sender when receiving).
 * When a driver accepts, that person is sent the driver, car, plate and a live tracking link automatically.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const outbox = async (to: string) =>
  (await t.db.query('SELECT channel, template, body FROM notifications WHERE recipient = $1 ORDER BY created_at', [to])).rows;
const quote = async (k: string, cls: string, from = 'sandton', to = 'rosebank') =>
  (await t.call('POST', '/v1/quotes', tok[k], { rideClass: cls, stops: [place(from), place(to)] })).body.quoteId;
const acceptAs = async (k: string) => {
  const offer = await t.call('GET', '/v1/driver/offer', tok[k]);
  expect(offer.body?.id).toBeTruthy();
  const r = await t.call('POST', `/v1/offers/${offer.body.id}/accept`, tok[k]);
  expect(r.body.status).toBe('accepted');
};

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ priya: '+27835550177', thabo: '+27795550111', musa: '+27615550215' })) {
    tok[k] = (await t.otpLogin(phone)).accessToken;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.priya, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

describe('parcel sender / receiver', () => {
  it('a delivery cannot be booked without the other person', async () => {
    const r = await t.call('POST', '/v1/trips', tok.priya, { quoteId: await quote('priya', 'parcel') });
    expect(r.body.error.code).toBe('parcel_contact');
  });

  it('parcel details are refused on a normal ride, and your own number is refused', async () => {
    const pc = { role: 'sending', name: 'Zanele', phone: '082 555 0400' };
    expect((await t.call('POST', '/v1/trips', tok.priya, { quoteId: await quote('priya', 'saver'), parcel: pc })).body.error.code).toBe('parcel_contact');
    const own = await t.call('POST', '/v1/trips', tok.priya, { quoteId: await quote('priya', 'parcel'), parcel: { ...pc, phone: '083 555 0177' } });
    expect(own.body.error.code).toBe('parcel_contact');
  });

  let tripId = '';
  it('sending: on accept the receiver gets driver, plate and a tracking link (SMS when WhatsApp is not set up)', async () => {
    await t.call('POST', '/v1/driver/online', tok.musa, at('d15'));
    const r = await t.call('POST', '/v1/trips', tok.priya, {
      quoteId: await quote('priya', 'parcel'), parcel: { role: 'sending', name: 'Zanele Dube', phone: '082 555 0400', share: ['sms', 'whatsapp'] },
    });
    expect(r.status).toBe(200);
    tripId = r.body.id;
    expect(await outbox('+27825550400')).toHaveLength(0); // nothing until a driver accepts
    await acceptAs('musa');
    const msgs = await outbox('+27825550400');
    expect(msgs).toHaveLength(1); // no WhatsApp provider configured in tests → one SMS instead
    expect(msgs[0].channel).toBe('sms');
    expect(msgs[0].body).toContain('PC 15 ST GP');
    expect(msgs[0].body).not.toContain('+27615550215');      // the driver's number stays private: calls go through the tracking link
    expect(msgs[0].body).toMatch(/\/t\/[A-Za-z0-9_-]{16}/);
    expect(msgs[0].body).toMatch(/sending you a parcel/);
  });

  it('the driver sees who to call; the rider gets the tracking link', async () => {
    const asDriver = await t.call('GET', `/v1/trips/${tripId}`, tok.musa);
    expect(asDriver.body.parcel).toMatchObject({ role: 'sending', name: 'Zanele Dube', phone: '+27825550400' });
    expect(asDriver.body.trackUrl).toBeUndefined();
    const asRider = await t.call('GET', `/v1/trips/${tripId}`, tok.priya);
    expect(asRider.body.trackUrl).toMatch(/\/t\//);
  });

  it('the tracking link works without signing in and shows driver and plate', async () => {
    const token = (await t.call('GET', `/v1/trips/${tripId}`, tok.priya)).body.trackUrl.split('/t/')[1];
    const r = await t.call('GET', `/v1/track/${token}`);
    expect(r.status).toBe(200);
    expect(r.body.driver.plate).toBe('PC 15 ST GP');
    expect(r.body.driver.phone).toBeUndefined();
    expect(r.body.driver.canCall).toBe(true);
    expect((await t.call('POST', `/v1/track/${token}/call`)).body.status).toBe('simulated');   // masked call to the driver
    expect(r.body.role).toBe('sending');
    expect(JSON.stringify(r.body)).not.toContain('+27825550400');
    const page = await t.app.inject({ method: 'GET', url: `/t/${token}` });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('aria-label="FUO"'); // the FUO logo, drawn from the client's artwork
    expect((await t.call('GET', '/v1/track/not-a-real-token')).status).toBe(404);
  });

  it('cancelled trips stop showing the driver phone', async () => {
    const token = (await t.call('GET', `/v1/trips/${tripId}`, tok.priya)).body.trackUrl.split('/t/')[1];
    await t.call('POST', `/v1/trips/${tripId}/cancel`, tok.priya, { reason: 'test' });
    const r = await t.call('GET', `/v1/track/${token}`);
    expect(r.status).toBe(200);
    expect(r.body.driver?.phone ?? null).toBeNull();
  });

  it('receiving: the sender is told which car will collect', async () => {
    await t.call('POST', '/v1/driver/online', tok.musa, at('d15'));
    const r = await t.call('POST', '/v1/trips', tok.priya, {
      quoteId: await quote('priya', 'parcel', 'melrose', 'sandton'), parcel: { role: 'receiving', name: 'Sam', phone: '0825550401', share: ['sms'] },
    });
    expect(r.status).toBe(200);
    await acceptAs('musa');
    const msgs = await outbox('+27825550401');
    expect(msgs).toHaveLength(1);
    expect(msgs[0].body).toMatch(/collect a parcel from you/);
    expect(msgs[0].body).toContain('PC 15 ST GP');
    await t.call('POST', `/v1/trips/${r.body.id}/cancel`, tok.priya, { reason: 'test' });
  });

  it('trip for someone: the passenger gets the driver, plate and their PIN', async () => {
    await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    const r = await t.call('POST', '/v1/trips', tok.priya, { quoteId: await quote('priya', 'saver'), bookedFor: { name: 'Gogo', phone: '0825550402' } });
    expect(r.status).toBe(200);
    await acceptAs('thabo');
    const msgs = await outbox('+27825550402');
    expect(msgs).toHaveLength(1);
    expect(msgs[0].body).toContain('HX 42 KL GP');
    expect(msgs[0].body).toMatch(/PIN is \d{4}/);
  });
});
