/**
 * Audit (sec-authz): contact between a driver and a past rider.
 *  - test/support-after-trip.test.ts: "rider and driver can message for 24 hours after the trip, then Help takes over";
 *    "a lost-item case opens the chat again until the item is back".
 *  - src/modules/trips/extras.ts maskedCall(): "Calls are open during the trip, or after it while a lost item is being returned".
 * Chat and calls stay open while a lost_items row is not 'returned' / 'closed' / 'not_found'. Nothing in the code ever writes 'closed'.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

const DAY = 86400000;
let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550132', thabo: driverSeed('d1').phone })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
}, 60000);
afterAll(async () => { await t?.close(); });

describe('"Rider left an item"', () => {
  it('does not give a driver an open line to a past rider that nobody, not even FUO staff, can close', async () => {
    await t.call('POST', '/v1/driver/online', tok.thabo, place('sandton'));
    const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] })).body;
    const id = (await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId })).body.id as string;
    const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
    await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
    await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
    const pin = (await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.pin;
    await t.call('POST', `/v1/trips/${id}/start`, tok.thabo, { pin });
    await t.call('POST', '/v1/driver/location', tok.thabo, place('rosebank'));   // the driver reaches the drop-off ("complete" checks the GPS)
    await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
    expect((await t.call('GET', `/v1/trips/${id}`, tok.rider)).body.status).toBe('completed');
    const say = async (who: string, body: string) => (await t.call('POST', `/v1/trips/${id}/messages`, tok[who], { body })).status;

    t.clock.t += 60 * DAY;                                                         // two months later
    expect(await say('thabo', 'Hi, remember me?')).toBe(400);                      // contact is closed, as designed

    // The driver says the rider left something. No proof is asked, the rider is not asked, staff are not asked.
    const claim = () => t.call('POST', '/v1/support/tickets', tok.thabo, { asRole: 'driver', category: 'found', tripId: id, message: 'Found on the back seat', item: 'Sunglasses' });
    const first = await claim();
    expect(first.status).toBe(200);
    const reopened = await say('thabo', 'I have your sunglasses. Where do you live?');
    const call = await t.call('POST', `/v1/trips/${id}/call`, tok.thabo);
    const second = await claim();                                                  // and again, same trip
    const sms = (await t.db.query(`SELECT count(*)::int AS n FROM notifications WHERE template = 'lost_item_rider' AND channel = 'sms'`)).rows[0].n;

    // FUO staff decide the claim is not genuine and close both cases.
    for (const c of [first, second]) expect((await t.call('POST', `/v1/support/tickets/${c.body.ticketId}/status`, tok.admin, { status: 'closed' })).status).toBe(200);
    const afterStaffClosed = await say('thabo', 'Why are you ignoring me?');
    t.clock.t += 365 * DAY;                                                        // a year later the rider still has not answered
    const aYearLater = await say('thabo', 'Still here.');
    const callAYearLater = await t.call('POST', `/v1/trips/${id}/call`, tok.thabo);
    t.clock.t -= 425 * DAY;

    expect({
      reopenedByTheDriverAloneAfterTwoMonths: reopened === 200 && call.status === 200,
      smsToTheRiderForTwoClaimsOnOneTrip: sms,
      driverCanMessageAfterStaffClosedTheCases: afterStaffClosed === 200,
      driverCanMessageAYearLater: aYearLater === 200, driverCanCallAYearLater: callAYearLater.status === 200,
    }).toEqual({
      reopenedByTheDriverAloneAfterTwoMonths: expect.any(Boolean),                // a policy choice; shown for information
      smsToTheRiderForTwoClaimsOnOneTrip: 1,
      driverCanMessageAfterStaffClosedTheCases: false,
      driverCanMessageAYearLater: false, driverCanCallAYearLater: false,
    });
  });
});
