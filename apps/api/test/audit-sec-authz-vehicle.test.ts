/**
 * Audit (sec-authz): what an approved driver can change about themselves without FUO looking at it again.
 *  - FUO rule: "Drivers must not be allowed to accept trips until their applications have been approved."
 *  - src/modules/drivers/service.ts setVehicle(): "A new or changed vehicle needs re-approval of its registration document."
 *  - src/modules/website/service.ts FACTS: "riders see the driver name, photo, rating, car and plate before pickup".
 * FUO approved Thabo Mokoena to drive a white VW Polo Vivo, plate HX 42 KL GP, on FUO Saver.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ amahle: '+27825550101', thabo: driverSeed('d1').phone })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.amahle, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
}, 60000);
afterAll(async () => { await t?.close(); });

describe('an approved Saver driver', () => {
  it('cannot move himself to Premium in an unchecked car, under another name, and take a Premium trip', async () => {
    const before = (await t.call('GET', '/v1/driver/me', tok.thabo)).body;
    expect(before.readiness.ready).toBe(true);
    expect(before.readiness.vehicle).toMatchObject({ ride_class: 'saver', plate: 'HX 42 KL GP' });

    const v = await t.call('PUT', '/v1/driver/vehicle', tok.thabo, { rideClass: 'premium', makeModel: 'Mercedes-Benz C200', colour: 'black', plate: 'ZZ 99 ZZ GP', seats: 4 });
    const name = await t.call('PATCH', '/v1/me', tok.thabo, { fullName: 'Lwazi Mahlangu' });
    const after = (await t.call('GET', '/v1/driver/me', tok.thabo)).body;
    const online = await t.call('POST', '/v1/driver/online', tok.thabo, place('sandton'));

    // A rider books Premium. Thabo is the only driver online.
    const q = await t.call('POST', '/v1/quotes', tok.amahle, { rideClass: 'premium', stops: [place('sandton'), place('rosebank')] });
    const trip = (await t.call('POST', '/v1/trips', tok.amahle, { quoteId: q.body.quoteId })).body;
    const offer = (await t.call('GET', '/v1/driver/offer', tok.thabo)).body;
    const accepted = offer?.id ? await t.call('POST', `/v1/offers/${offer.id}/accept`, tok.thabo) : null;
    const seen = (await t.call('GET', `/v1/trips/${trip.id}`, tok.amahle)).body;

    expect({
      vehicleChangeStatus: v.status, nameChangeStatus: name.status,
      readyWithoutReapproval: after.readiness.ready, wentOnline: online.status === 200,
      premiumTripOfferedToHim: offer?.trip_id === trip.id, acceptedPremiumTrip: accepted?.body?.status === 'accepted',
      riderSees: seen.driver ? { name: seen.driver.name, vehicle: seen.driver.vehicle, plate: seen.driver.plate } : null,
    }).toEqual({
      vehicleChangeStatus: 200, nameChangeStatus: 200,
      readyWithoutReapproval: false, wentOnline: false,
      premiumTripOfferedToHim: false, acceptedPremiumTrip: false,
      riderSees: null,
    });
  });
});
