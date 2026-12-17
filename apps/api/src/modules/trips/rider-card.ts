/**
 * What a driver sees about the rider: first name, profile photo, rating, completed rides, Identity Verified badge.
 * (Pickup and destination come with the offer and trip as before.) Never: date of birth, ID or passport numbers,
 * gender, selfies, face data or anything else from verification.
 */
import type { Ctx } from '../../context.js';
import { one } from '../../db/pool.js';

export interface RiderCard { firstName: string; photoUrl: string | null; rating: number | null; completedRides: number; identityVerified: boolean }

export async function riderCard(ctx: Ctx, t: { rider_id: string; rider_name?: string | null; rider_rating?: any; rider_photo_key?: string | null; rider_identity?: string | null; options?: any }): Promise<RiderCard> {
  // Confidential VIP bookings: no name and no photo.
  const confidential = !!t.options?.vip?.confidential;
  const n = await one(ctx.db, `SELECT count(*)::int AS n FROM trips WHERE rider_id = $1 AND status = 'completed'`, [t.rider_id]);
  return {
    firstName: confidential ? 'Confidential client' : (t.rider_name || 'FUO rider').split(' ')[0],
    photoUrl: !confidential && t.rider_photo_key ? (await ctx.storage.signDownload(t.rider_photo_key, 900)).url : null,
    rating: t.rider_rating == null ? null : Number(t.rider_rating),
    completedRides: n?.n ?? 0,
    identityVerified: t.rider_identity === 'verified',
  };
}
