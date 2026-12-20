/**
 * Favourite drivers. A rider saves the driver of one of their trips (once the trip has started, so they have met).
 * When a favourite is free, suitable for the trip and not much further away than the driver who would be asked anyway,
 * the trip is offered to them first (dispatch/service.ts). Every other rule still applies.
 *
 * Privacy: riders see a favourite's name, photo, rating, car and how many trips they took together. They never see
 * where the driver is or whether they are online, and nothing tells them that a favourite was asked and said no.
 */
import type { AuthUser, Ctx } from '../../context.js';
import { one, many, tx, type Q } from '../../db/pool.js';
import { conflict, notFound } from '../../lib/errors.js';

export const FAVOURITES_MAX = 20;

/** The rider's favourite drivers, newest first, and whether their trips go to favourites first. */
export async function listFavourites(ctx: Ctx, user: AuthUser) {
  const first = (await one(ctx.db, 'SELECT favourites_first FROM rider_profiles WHERE user_id = $1', [user.id]))?.favourites_first ?? true;
  const rows = await many(ctx.db, `SELECT f.driver_id, f.created_at, u.full_name, u.rating, u.photo_key, u.status, dp.approval_status, v.make_model, v.colour,
      (SELECT count(*)::int FROM trips t WHERE t.rider_id = f.rider_id AND t.driver_id = f.driver_id AND t.status = 'completed') AS trips
    FROM favourite_drivers f JOIN users u ON u.id = f.driver_id LEFT JOIN driver_profiles dp ON dp.user_id = f.driver_id
    LEFT JOIN vehicles v ON v.driver_id = f.driver_id AND v.active
    WHERE f.rider_id = $1 ORDER BY f.created_at DESC`, [user.id]);
  const drivers = await Promise.all(rows.map(async (r) => ({
    driverId: r.driver_id as string, name: r.full_name as string, rating: r.rating == null ? null : Number(r.rating),
    vehicle: (r.make_model as string | null) ?? null, colour: (r.colour as string | null) ?? null,
    avatarUrl: r.photo_key ? (await ctx.storage.signDownload(r.photo_key, 3600)).url : null,
    tripsTogether: r.trips as number, savedAt: r.created_at,
    // Suspended, banned or no longer approved: stays on the list so the rider can remove it, but is never offered a trip.
    available: r.status === 'active' && r.approval_status === 'approved',
  })));
  return { first, max: FAVOURITES_MAX, drivers };
}

/** Save the driver of this trip as a favourite. Saving the same driver again changes nothing. */
export async function addFavourite(ctx: Ctx, user: AuthUser, tripId: string) {
  return tx(ctx.db, async (c) => {
    // One save at a time per rider, so two taps at once cannot both pass the limit.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`favourites:${user.id}`]);
    const t = await one(c, 'SELECT rider_id, driver_id, status FROM trips WHERE id = $1', [tripId]);
    if (!t || t.rider_id !== user.id) throw notFound('Trip');
    if (!t.driver_id || !['in_progress', 'completed'].includes(t.status))
      throw conflict('not_ridden_yet', 'You can save a driver as a favourite once your trip with them has started.');
    const had = await one(c, 'SELECT 1 FROM favourite_drivers WHERE rider_id = $1 AND driver_id = $2', [user.id, t.driver_id]);
    if (!had) {
      const n = (await one(c, 'SELECT count(*)::int AS n FROM favourite_drivers WHERE rider_id = $1', [user.id])).n;
      if (n >= FAVOURITES_MAX) throw conflict('favourites_full', `You can save up to ${FAVOURITES_MAX} favourite drivers. Remove one to add another.`);
      await c.query('INSERT INTO favourite_drivers (rider_id, driver_id, trip_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [user.id, t.driver_id, tripId]);
    }
    return { driverId: t.driver_id as string, favourite: true };
  });
}

export async function removeFavourite(ctx: Ctx, user: AuthUser, driverId: string) {
  const r = await ctx.db.query('DELETE FROM favourite_drivers WHERE rider_id = $1 AND driver_id = $2', [user.id, driverId]);
  return { driverId, favourite: false, removed: (r.rowCount ?? 0) > 0 };
}

/** For dispatch: the rider's favourite drivers, or none when the rider turned "favourites first" off. */
export async function favouritesFor(q: Q, riderId: string): Promise<string[]> {
  return (await many(q, `SELECT f.driver_id FROM favourite_drivers f JOIN rider_profiles rp ON rp.user_id = f.rider_id
    WHERE f.rider_id = $1 AND rp.favourites_first`, [riderId])).map((r) => r.driver_id as string);
}
