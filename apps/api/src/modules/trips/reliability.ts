/**
 * Operational reliability: what FUO does when something goes wrong on a trip.
 *
 *   The driver is late or does not come   -> the rider can get another driver for free once the driver is
 *                                             late_grace_s late (default 5 min); after late_auto_s (15 min)
 *                                             FUO does it on its own. Cancelling as "taking too long" is free then.
 *   The payment fails                      -> the trip shows "not paid"; the rider pays again with another card
 *                                             or the wallet. No new booking until it is paid.
 *
 * (Driver cancels -> trips/service.ts cancel(); GPS errors -> location/service.ts ingest();
 *  route deviation -> routelock.ts; SOS -> safety/service.ts.)
 */
import { payBalance, tripPayment } from '../payments/holds.js';
import { rands } from '../../lib/money.js';
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, tx } from '../../db/pool.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { getSetting } from '../../lib/settings.js';
import { audit } from '../../lib/audit.js';
import { assertTransition } from './stateMachine.js';
import { dispatchTrip } from '../dispatch/service.js';
import { chargeTrip } from '../payments/service.js';

/** How late the driver is: due = accepted + the ETA they were offered with. */
export async function lateness(ctx: Ctx, t: any) {
  if (t.status !== 'accepted' || !t.accepted_at || !t.driver_id) return null;
  const off = await one(ctx.db, `SELECT eta_s FROM trip_offers WHERE trip_id = $1 AND driver_id = $2 AND status = 'accepted'
    ORDER BY offered_at DESC LIMIT 1`, [t.id, t.driver_id]);
  const graceS = Number(await getSetting(ctx.db, 'late_grace_s', 300));
  const autoS = Number(await getSetting(ctx.db, 'late_auto_s', 900));
  const due = new Date(t.accepted_at).getTime() + (off?.eta_s ?? 600) * 1000;
  const lateByS = Math.round((ctx.now().getTime() - due) / 1000);
  return { dueAt: new Date(due).toISOString(), lateByS: Math.max(0, lateByS), canSwap: lateByS >= graceS, graceS, autoS };
}

/** Take the trip off a late driver and look for another one. The rider pays nothing extra. */
async function replaceDriver(ctx: Ctx, by: AuthUser | 'system', id: string, why: 'rider_asked' | 'late_auto', lateByS: number) {
  const actor = by === 'system' ? 'system' : 'rider';
  const driverId = await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [id]);
    assertTransition(t.status, 'requested', actor);
    await c.query(`UPDATE trip_offers SET status = 'declined', responded_at = now() WHERE trip_id = $1 AND driver_id = $2 AND status = 'accepted'`, [id, t.driver_id]);
    await c.query(`UPDATE trips SET status = 'requested', driver_id = NULL, vehicle_id = NULL, accepted_at = NULL, arrived_at = NULL, requested_at = now() WHERE id = $1`, [id]);
    await c.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1, 'driver_replaced', $2, $3)`,
      [id, by === 'system' ? null : by.id, { why, lateByS, driverId: t.driver_id }]);
    await audit(c, by, 'trip.driver_replaced', 'trip', id, { why, lateByS, driverId: t.driver_id });
    return t.driver_id as string;
  });
  const t = await one(ctx.db, 'SELECT rider_id FROM trips WHERE id = $1', [id]);
  await ctx.publish(ch.user(t.rider_id), { type: 'trip_status', tripId: id, status: 'requested',
    note: why === 'late_auto' ? 'Your driver was very late, so we are finding you another driver. No extra cost.' : 'We are finding you another driver. No extra cost.' });
  await ctx.publish(ch.user(driverId), { type: 'trip_status', tripId: id, status: 'cancelled', note: 'This trip went to another driver because you were late.' });
  await dispatchTrip(ctx, id);
  return { id, status: 'requested' as const, replaced: true };
}

/** Rider: "Find me another driver" (only once the driver is late). */
export async function newDriver(ctx: Ctx, user: AuthUser, id: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (t.rider_id !== user.id) throw forbidden();
  const late = await lateness(ctx, t);
  if (!late) throw badRequest('no_driver_to_replace', 'You can only swap a driver who is on the way to you');
  if (!late.canSwap) throw badRequest('not_late_yet', `You can ask for another driver once yours is ${Math.round(late.graceS / 60)} minutes late. You can also cancel.`);
  return replaceDriver(ctx, user, id, 'rider_asked', late.lateByS);
}

/** Background job: drivers who are far too late lose the trip to another driver. */
export async function lateWatch(ctx: Ctx) {
  // Only the trips that are already past the automatic swap (accepted + offered ETA + late_auto_s), most overdue first,
  // so on-time pickups can never fill the batch and hide a very late driver.
  const autoS = Number(await getSetting(ctx.db, 'late_auto_s', 900));
  const rows = await ctx.db.query(`SELECT t.* FROM trips t
    LEFT JOIN LATERAL (SELECT eta_s FROM trip_offers o WHERE o.trip_id = t.id AND o.driver_id = t.driver_id AND o.status = 'accepted'
      ORDER BY o.offered_at DESC LIMIT 1) o ON true
    WHERE t.status = 'accepted' AND t.driver_id IS NOT NULL
      AND t.accepted_at + make_interval(secs => coalesce(o.eta_s, 600) + $2) <= $1::timestamptz
    ORDER BY t.accepted_at + make_interval(secs => coalesce(o.eta_s, 600)) LIMIT 100`, [ctx.now(), autoS]);
  let replaced = 0;
  for (const t of rows.rows) {
    const late = await lateness(ctx, t);
    if (late && late.lateByS >= late.autoS) {
      await replaceDriver(ctx, 'system', t.id, 'late_auto', late.lateByS).then(() => replaced++).catch((e) => ctx.log.warn(e, 'late swap failed'));
    }
  }
  return replaced;
}

/** The payment of a completed trip, for the rider's trip screen. */
export async function paymentView(ctx: Ctx, tripId: string) {
  const p = await one(ctx.db, `SELECT status, failure_reason FROM payment_intents WHERE trip_id = $1 AND purpose = 'trip'
    ORDER BY (status = 'succeeded') DESC, created_at DESC LIMIT 1`, [tripId]);
  if (!p) return null;
  const pay = await tripPayment(ctx.db, tripId);
  if (pay.owedCents > 0) {
    const card = await one(ctx.db, `SELECT pm.id FROM trips t JOIN payment_methods pm ON pm.id = t.payment_method_id WHERE t.id = $1`, [tripId]);
    const why = await one(ctx.db, `SELECT failure_reason FROM payment_intents WHERE trip_id = $1 AND status = 'failed' ORDER BY created_at DESC LIMIT 1`, [tripId]);
    return { status: 'failed', reason: why ? reasonText(why.failure_reason) : 'The payment did not go through', owedText: `${rands(pay.owedCents)} of this trip is still owed`, failedMethodId: card?.id ?? null, paymentStatus: pay.status, owedCents: pay.owedCents, finalCents: pay.finalCents };
  }
  // The card that was declined, so the app can mark it and suggest another one.
  const card = p.status === 'failed' ? await one(ctx.db, `SELECT pm.id, pm.last4 FROM trips t JOIN payment_methods pm ON pm.id = t.payment_method_id WHERE t.id = $1`, [tripId]) : null;
  return { status: p.status as string, reason: p.status === 'failed' ? reasonText(p.failure_reason) : null, failedMethodId: card?.id ?? null, paymentStatus: pay.status, owedCents: 0, finalCents: pay.finalCents };
}
const reasonText = (r: string | null) => r === 'insufficient_wallet_balance' ? 'Not enough in your FUO Wallet' : r === 'card_declined' || r === 'declined' ? 'Your card was declined' : 'The payment did not go through';

/** A completed trip of this rider that is still not paid, if any. */
export async function unpaidTrip(q: any, riderId: string) {
  // Either the old charge failed outright, or part of the final fare is still owed (payment_balances).
  return one(q, `SELECT t.id, t.ref FROM trips t WHERE t.rider_id = $1 AND t.status = 'completed' AND (
      (EXISTS (SELECT 1 FROM payment_intents p WHERE p.trip_id = t.id AND p.purpose = 'trip' AND p.status = 'failed')
       AND NOT EXISTS (SELECT 1 FROM payment_intents p WHERE p.trip_id = t.id AND p.purpose = 'trip' AND p.status = 'succeeded')
       AND coalesce(t.payment_status, '') NOT IN ('payment_successful','partially_refunded','fully_refunded','refund_pending'))
      OR EXISTS (SELECT 1 FROM payment_balances b WHERE b.trip_id = t.id AND b.status = 'open'))
    ORDER BY t.completed_at DESC LIMIT 1`, [riderId]);
}

/** Rider: pay a trip again after the payment failed, with another card or the wallet. */
export async function payAgain(ctx: Ctx, user: AuthUser, id: string, b: { paymentMethodId?: string | null; useWallet?: boolean }) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (t.rider_id !== user.id) throw forbidden();
  if (t.status !== 'completed') throw badRequest('not_completed', 'Only a finished trip can be paid');
  // Hold-based trips: part of the final fare is owed -> settle that balance.
  if (await one(ctx.db, `SELECT 1 FROM payment_balances WHERE trip_id = $1 AND status = 'open'`, [id])) {
    const r = await payBalance(ctx, user, id, b);
    await ctx.publish(ch.user(user.id), { type: 'payment', tripId: id, status: 'succeeded' });
    return { ...r, paymentStatus: r.status, status: 'succeeded', reason: null };
  }
  if (await one(ctx.db, `SELECT 1 FROM payment_intents WHERE trip_id = $1 AND purpose = 'trip' AND status = 'succeeded'`, [id])
    || await one(ctx.db, `SELECT 1 FROM trips WHERE id = $1 AND payment_status IN ('payment_successful','partially_refunded','fully_refunded','refund_pending')`, [id])) return { status: 'succeeded', alreadyPaid: true };
  if (!b.useWallet && !b.paymentMethodId) throw badRequest('choose_method', 'Choose a card or your FUO Wallet');
  if (b.paymentMethodId) {
    const pm = await one(ctx.db, 'SELECT id FROM payment_methods WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [b.paymentMethodId, user.id]);
    if (!pm) throw notFound('Card');
  }
  if (!t.org_id) await ctx.db.query('UPDATE trips SET payment_method_id = $2 WHERE id = $1', [id, b.useWallet ? null : b.paymentMethodId]);
  const n = Number((await one(ctx.db, `SELECT count(*) n FROM payment_intents WHERE trip_id = $1 AND purpose = 'trip'`, [id]))!.n);
  const res = await chargeTrip(ctx, id, `trip:${id}:again${n}`);
  await ctx.publish(ch.user(user.id), { type: 'payment', tripId: id, status: res.status });
  return { status: res.status, reason: res.status === 'failed' ? reasonText((res as any).reason ?? null) : null };
}
