/**
 * Audit (sec-authz): FUO Getaway.
 *  - src/modules/getaway/routes.ts: "Start the holiday (departure day)" / "Finish the holiday. Pays the driver."
 *  - src/modules/getaway/service.ts header: "Money is held in getaway_held:<booking> until the holiday is delivered."
 *  - FUO rule: drivers may only take work while their application is approved.
 *  - docs/STATUS.md: "Booking needs a verified identity" (setting rider_verification.required).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, T } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';

const DAY = 86400000;
const JHB = { lat: -26.1076, lng: 28.0567, address: 'Sandton City, Johannesburg' };
const DBN = { lat: -29.7232, lng: 31.0846, address: 'Umhlanga Rocks, Durban' };
let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};
const plan = (daysAhead: number, nights: number) => ({
  pickup: JHB, destination: DBN, stops: [],
  departAt: new Date(t.clock.t + daysAhead * DAY).toISOString(), returnAt: new Date(t.clock.t + (daysAhead + nights) * DAY).toISOString(),
  adults: 7, children: 2, bags: 9, childSeats: 1, category: 'exec_shuttle', arrangement: 'dedicated', serviceHours: { start: '08:00', end: '18:00' } });

describe('Getaway: what the holiday driver can do, and when', () => {
  beforeAll(async () => {
    t = await setup();
    for (const [k, phone] of Object.entries({ amahle: '+27825550101', priya: '+27835550177', bongani: '+27725550213', mpho: '+27795550224' })) {
      const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
    }
    tok.admin = (await t.staffLogin('admin@fuo.test')).accessToken;
    for (const k of ['amahle', 'priya']) await t.call('POST', '/v1/me/payment-methods', tok[k], { token: `tok_${k}`, brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
  }, 60000);
  afterAll(async () => { await t?.close(); });

  it('a driver cannot start and finish a holiday (and be paid for it) ten days before it departs', async () => {
    const b = await t.call('POST', '/v1/getaway/bookings', tok.amahle, plan(10, 6));
    expect(b.status).toBe(200);
    const id = b.body.id;
    expect((await t.call('POST', `/v1/driver/getaway/offers/${id}/accept`, tok.bongani)).status).toBe(200);
    const paid = await t.call('POST', `/v1/getaway/bookings/${id}/cover`, tok.amahle);
    expect(paid.body.status).toBe('confirmed');                       // fully paid + driver accepted, departure is 10 days away
    const before = await owed(t.db, `driver_payable:${ids.bongani}`);

    // Same minute: the driver "starts" and "finishes" the holiday. Nobody has travelled anywhere.
    const start = await t.call('POST', `/v1/driver/getaway/bookings/${id}/start`, tok.bongani);
    const done = await t.call('POST', `/v1/driver/getaway/bookings/${id}/complete`, tok.bongani);
    const row = (await t.db.query('SELECT status, depart_at > now() + interval \'9 days\' AS still_in_future FROM getaway_bookings WHERE id = $1', [id])).rows[0];
    const cancel = await t.call('POST', `/v1/getaway/bookings/${id}/cancel`, tok.amahle, { reason: 'The holiday never happened' });
    const observed = {
      startAccepted: start.status === 200, completeAccepted: done.status === 200, bookingStatus: row.status, departureStillInFuture: row.still_in_future,
      paidToDriverCents: (await owed(t.db, `driver_payable:${ids.bongani}`)) - before,
      organiserCanStillCancel: cancel.status === 200,
    };
    expect(observed).toEqual({ startAccepted: false, completeAccepted: false, bookingStatus: 'confirmed', departureStillInFuture: true, paidToDriverCents: 0, organiserCanStillCancel: true });
  });

  it('a driver suspended after the offer went out cannot accept the holiday', async () => {
    const b = await t.call('POST', '/v1/getaway/bookings', tok.priya, plan(30, 4));
    expect(b.status).toBe(200);
    const id = b.body.id;
    expect((await t.db.query(`SELECT status FROM getaway_offers WHERE booking_id = $1 AND driver_id = $2`, [id, ids.mpho])).rows[0].status).toBe('offered');
    expect((await t.call('POST', `/v1/admin/drivers/${ids.mpho}/status`, tok.admin, { status: 'suspended', reason: 'Complaint under investigation' })).status).toBe(200);
    expect((await t.call('POST', '/v1/driver/online', tok.mpho, { lat: -26.1, lng: 28.05 })).status).toBe(400);   // on-demand trips: correctly blocked
    const accept = await t.call('POST', `/v1/driver/getaway/offers/${id}/accept`, tok.mpho);
    const row = (await t.db.query('SELECT driver_id FROM getaway_bookings WHERE id = $1', [id])).rows[0];
    expect({ acceptStatus: accept.status, holidayDriverIsTheSuspendedDriver: row.driver_id === ids.mpho }).toEqual({ acceptStatus: 403, holidayDriverIsTheSuspendedDriver: false });
  });
});

describe('Getaway: the rider identity gate', () => {
  beforeAll(async () => { t = await setup({ riderVerification: true }); }, 60000);
  afterAll(async () => { await t?.close(); });

  it('an account that may not even get a ride price cannot book a multi-day holiday with a driver', async () => {
    const r = await t.otpLogin('+27825557311');                       // brand-new account: no profile, no identity check
    const me = await t.call('GET', '/v1/me', r.accessToken);
    expect(me.body).toMatchObject({ accountState: 'profile_incomplete', canBook: false });
    const ride = await t.call('POST', '/v1/quotes', r.accessToken, { rideClass: 'economy', stops: [{ ...JHB }, { lat: -26.1467, lng: 28.0436, address: 'Rosebank' }] });
    expect(ride.status).toBe(403);                                    // the gate works for rides
    const b = await t.call('POST', '/v1/getaway/bookings', r.accessToken, plan(10, 6));
    expect({ status: b.status, code: b.body?.error?.code ?? null, offeredToDrivers: b.body?.offeredTo ?? 0 }).toEqual({ status: 403, code: 'profile_incomplete', offeredToDrivers: 0 });
  });
});
