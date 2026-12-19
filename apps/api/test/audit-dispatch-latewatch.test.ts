/**
 * AUDIT (reliability job): lateWatch() reads `SELECT * FROM trips WHERE status = 'accepted' AND accepted_at < now - 5 min LIMIT 100`
 * with no ORDER BY, and only then works out which of those 100 are 15 minutes late. With more than 100 trips whose
 * driver has been on the way for over 5 minutes (normal at a few hundred concurrent trips), the same arbitrary 100
 * rows are read every minute and a driver who is very late on another trip is never replaced.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place } from './helpers.js';
import { lateWatch } from '../src/modules/trips/reliability.js';

let t: T;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t?.close(); });

/** A trip that a driver accepted `acceptedMinAgo` minutes ago with a pickup ETA of `etaS` seconds (rows written directly). */
async function acceptedTrip(i: number, acceptedMinAgo: number, etaS: number) {
  const p = place('sandton'), d = place('rosebank');
  const rider = (await t.db.query(`INSERT INTO users (phone, full_name, status) VALUES ($1, $2, 'active') RETURNING id`, [`+2769${String(1000000 + i)}`, `Rider ${i}`])).rows[0].id;
  const driver = (await t.db.query(`INSERT INTO users (phone, full_name, status) VALUES ($1, $2, 'active') RETURNING id`, [`+2768${String(1000000 + i)}`, `Driver ${i}`])).rows[0].id;
  const quote = (await t.db.query(`INSERT INTO quotes (rider_id, ride_class, stops, distance_m, duration_s, breakdown, total_cents, platform_fee_bps, expires_at)
    VALUES ($1, 'saver', '[]', 5000, 600, '{}', 9000, 2000, now() + interval '2 minutes') RETURNING id`, [rider])).rows[0].id;
  const trip = (await t.db.query(`INSERT INTO trips (rider_id, driver_id, quote_id, ride_class, status, pickup, pickup_address, dropoff, dropoff_address, distance_m, fare_cents, platform_fee_bps,
      requested_at, accepted_at, payment_status)
    VALUES ($1, $2, $3, 'saver', 'accepted', ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, 'Pickup', ST_SetSRID(ST_MakePoint($6, $7), 4326)::geography, 'Drop-off', 5000, 9000, 2000,
      $8::timestamptz - make_interval(mins => $9 + 1), $8::timestamptz - make_interval(mins => $9), 'authorised') RETURNING id`,
    [rider, driver, quote, p.lng, p.lat, d.lng, d.lat, t.ctx.now(), acceptedMinAgo])).rows[0].id;
  await t.db.query(`INSERT INTO trip_offers (trip_id, driver_id, status, distance_m, eta_s, offered_at, expires_at, responded_at)
    VALUES ($1, $2, 'accepted', 6000, $3, $4::timestamptz - make_interval(mins => $5), $4::timestamptz, $4::timestamptz)`, [trip, driver, etaS, t.ctx.now(), acceptedMinAgo]);
  return trip as string;
}

describe('AUDIT reliability: lateWatch looks at an arbitrary 100 trips', () => {
  it('control: with 5 on-time pickups in progress, the 30-minute-late driver IS replaced (passes)', async () => {
    for (let i = 0; i < 5; i++) await acceptedTrip(5000 + i, 6, 1200);
    const late = await acceptedTrip(5999, 40, 600);
    expect(await lateWatch(t.ctx)).toBe(1);
    expect((await t.db.query('SELECT driver_id FROM trips WHERE id = $1', [late])).rows[0].driver_id).toBeNull();
  });

  it('with 100 on-time pickups in progress, a driver who is 30 minutes late on another trip is never replaced', async () => {
    // 100 drivers accepted 6 minutes ago and are due in 20 minutes: on time, nothing to do.
    for (let i = 0; i < 100; i++) await acceptedTrip(i, 6, 1200);
    // One driver accepted 40 minutes ago and was due after 10 minutes: 30 minutes late (auto-swap is at 15).
    const late = await acceptedTrip(999, 40, 600);
    let replaced = 0;
    for (let minute = 0; minute < 3; minute++) replaced += await lateWatch(t.ctx);   // the job runs every minute
    const now = (await t.db.query('SELECT status, driver_id FROM trips WHERE id = $1', [late])).rows[0];
    // Expected: the very late driver loses the trip and the search starts again.
    expect({ replaced, lateTripStatus: now.status, stillWithLateDriver: now.driver_id !== null })
      .toEqual({ replaced: 1, lateTripStatus: expect.stringMatching(/requested|offered|no_driver/), stillWithLateDriver: false });
  });
});
