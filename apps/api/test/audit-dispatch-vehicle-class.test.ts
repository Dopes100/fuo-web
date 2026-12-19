/**
 * AUDIT (matching / eligibility): the ride class a driver is matched on comes from their active `vehicles` row, and
 * PUT /v1/driver/vehicle lets any approved driver replace that row (class, make, colour, plate, seats) with no review:
 * drivers/service.ts setVehicle() says "A new or changed vehicle needs re-approval of its registration document" but
 * nothing resets a document or the approval. The new class and plate are used by dispatch at once.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550161', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

describe('AUDIT matching: a driver chooses their own ride class and number plate', () => {
  it('an approved Saver driver re-registers as Business with an invented car and plate, and is offered Business trips at once', async () => {
    const before = (await t.call('GET', '/v1/driver/me', tok.thabo)).body.readiness.vehicle;
    expect(before.ride_class).toBe('saver');
    const put = await t.call('PUT', '/v1/driver/vehicle', tok.thabo, { rideClass: 'business', makeModel: 'Mercedes-Benz V-Class', colour: 'Black', plate: 'FAKE 001 GP', seats: 6 });
    const ready = (await t.call('GET', '/v1/driver/me', tok.thabo)).body.readiness;
    const online = await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
    const q = await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'business', stops: [place('sandton'), place('rosebank')] });
    const trip = (await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.body.quoteId })).body;
    const offer = (await t.call('GET', '/v1/driver/offer', tok.thabo)).body;
    if (offer?.id) await t.call('POST', `/v1/offers/${offer.id}/accept`, tok.thabo);
    const seen = (await t.call('GET', `/v1/trips/${trip.id}`, tok.rider)).body;
    // Expected: a changed vehicle / class waits for FUO's review; the driver is not matched on it until then.
    expect({ vehicleSaved: put.status, readyWithoutReview: ready.ready, wentOnline: online.status, businessTripOfferedToSaverDriver: !!offer?.id, riderIsToldToLookFor: seen.driver ? `${seen.driver.vehicle} ${seen.driver.plate}` : null })
      .toEqual({ vehicleSaved: 200, readyWithoutReview: false, wentOnline: 400, businessTripOfferedToSaverDriver: false, riderIsToldToLookFor: null });
  });
});
