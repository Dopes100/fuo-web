/**
 * Promo codes and refer-a-friend, as riders know them from other apps.
 * FUO pays every discount (ledger: Dr promotions); the driver's 80% is always on the full fare, so promos never cost drivers.
 * A code counts as used by a trip unless the trip is cancelled or found no driver.
 * Referral: each rider gets one code; a friend with no paid trips yet gets referral_friend_cents off their first trip,
 * and the owner gets referral_reward_cents in their FUO Wallet once that trip is paid.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, Q } from '../../db/pool.js';
import { badRequest } from '../../lib/errors.js';
import { getSetting } from '../../lib/settings.js';
import { rands } from '../../lib/money.js';
import { post } from './ledger.js';

export const normCode = (c: string) => c.trim().toUpperCase().replace(/[\s-]/g, '');
const LIVE = `t.status NOT IN ('cancelled', 'no_driver')`;

/** What a code is worth on this fare for this rider, or a clear reason why it can't be used. */
export async function evaluate(q: Q, userId: string, rawCode: string, fareCents: number, now: Date) {
  const code = normCode(rawCode);
  const p = await one(q, 'SELECT * FROM promo_codes WHERE code = $1', [code]);
  if (!p || !p.active) throw badRequest('promo_invalid', "That code doesn't exist. Check the spelling.");
  if (p.expires_at && new Date(p.expires_at).getTime() <= now.getTime()) throw badRequest('promo_expired', 'That code has expired');
  if (p.uses_left !== null && p.uses_left <= 0) throw badRequest('promo_used_up', 'That code has been fully used');
  // Same ID number found on another account: promotions wait until a FUO agent has checked it.
  if ((await one(q, 'SELECT promo_hold FROM users WHERE id = $1', [userId]))?.promo_hold) throw badRequest('promo_hold', 'Promotions are paused on your account while we check your details. Contact FUO Support.');
  if (p.owner_id === userId) throw badRequest('promo_own_code', 'Share your code with friends: it is for their first trip');
  const mine = Number((await one(q, `SELECT count(*) n FROM promo_redemptions r JOIN trips t ON t.id = r.trip_id WHERE r.user_id = $1 AND r.code = $2 AND ${LIVE}`, [userId, code]))!.n);
  if (mine >= p.per_user) throw badRequest('promo_already_used', 'You have already used this code');
  if (p.first_trip_only || p.kind === 'referral') {
    const trips = Number((await one(q, `SELECT count(*) n FROM trips t WHERE t.rider_id = $1 AND (t.status = 'completed' OR (${LIVE} AND t.discount_cents > 0 AND t.promo_code IN (SELECT code FROM promo_codes WHERE kind = 'referral' OR first_trip_only)))`, [userId]))!.n);
    if (trips > 0) throw badRequest('promo_first_trip', 'This code is for your first FUO trip');
  }
  const minPay = Number(await getSetting(q, 'promo_min_charge_cents', 1000));
  let off = p.cents_off ?? Math.round((fareCents * p.pct_off) / 100);
  if (p.max_off_cents) off = Math.min(off, p.max_off_cents);
  off = Math.max(0, Math.min(off, fareCents - minPay));
  if (off <= 0) throw badRequest('promo_fare_too_low', `This trip is too short for that code (you always pay at least ${rands(minPay)})`);
  return { code, kind: p.kind as 'promo' | 'referral', centsOff: off, description: p.description || `${rands(off)} off`, rewardCents: p.reward_cents as number, ownerId: p.owner_id as string | null };
}

/** Attach a code to a newly booked trip (inside the booking transaction). */
export async function applyToTrip(q: Q, userId: string, tripId: string, rawCode: string, fareCents: number, now: Date) {
  const e = await evaluate(q, userId, rawCode, fareCents, now);
  await q.query('INSERT INTO promo_redemptions (code, user_id, trip_id, cents) VALUES ($1,$2,$3,$4)', [e.code, userId, tripId, e.centsOff]);
  await q.query('UPDATE trips SET discount_cents = $2, promo_code = $3 WHERE id = $1', [tripId, e.centsOff, e.code]);
  return e;
}

/** After the trip is paid (same transaction as the payment): count the use, and pay the referrer. */
export async function onTripPaid(q: Q, trip: { id: string; promo_code: string | null; discount_cents: number }) {
  if (!trip.promo_code || !trip.discount_cents) return;
  const r = await one(q, 'UPDATE promo_redemptions SET used_at = now() WHERE trip_id = $1 AND used_at IS NULL RETURNING code', [trip.id]);
  if (!r) return;
  const p = await one(q, 'UPDATE promo_codes SET uses_left = CASE WHEN uses_left IS NULL THEN NULL ELSE greatest(uses_left - 1, 0) END WHERE code = $1 RETURNING *', [r.code]);
  if (p?.kind === 'referral' && p.reward_cents > 0) {
    await post(q, { kind: 'referral_reward', refType: 'trip', refId: trip.id, idempotencyKey: `referral:${trip.id}`,
      lines: [{ account: 'promotions', cents: p.reward_cents }, { account: `rider_wallet:${p.owner_id}`, cents: -p.reward_cents }] });
  }
}

/** My refer-a-friend code (made the first time it is asked for) and how it has done. */
export async function myReferral(ctx: Ctx, user: AuthUser) {
  const friend = Number(await getSetting(ctx.db, 'referral_friend_cents', 5000));
  const reward = Number(await getSetting(ctx.db, 'referral_reward_cents', 5000));
  let p = await one(ctx.db, `SELECT * FROM promo_codes WHERE owner_id = $1 AND kind = 'referral'`, [user.id]);
  for (let i = 0; !p && i < 5; i++) {
    const code = 'FUO' + Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');
    p = await one(ctx.db, `INSERT INTO promo_codes (code, kind, owner_id, cents_off, first_trip_only, reward_cents, description)
      VALUES ($1,'referral',$2,$3,true,$4,$5) ON CONFLICT DO NOTHING RETURNING *`, [code, user.id, friend, reward, `${rands(friend)} off your first FUO trip`]);
  }
  const s = await one(ctx.db, `SELECT count(*) FILTER (WHERE used_at IS NOT NULL) paid, count(*) joined FROM promo_redemptions WHERE code = $1`, [p!.code]);
  return { code: p!.code, friendGetsCents: p!.cents_off, youGetCents: p!.reward_cents, friendsJoined: Number(s!.joined), friendsRode: Number(s!.paid), earnedCents: Number(s!.paid) * p!.reward_cents,
    shareText: `Ride with FUO: verified drivers, fixed prices, no cash. Use my code ${p!.code} for ${rands(p!.cents_off)} off your first trip.` };
}
