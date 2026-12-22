/**
 * Pre-authorisation (hold) and final capture, the way riders know it from other ride-hailing apps:
 *
 *  1. Ride requested: the estimate is shown, then a HOLD for it is placed on the chosen card (or FUO Wallet).
 *     No driver is offered the trip until the hold is confirmed by the gateway (server side, never the app).
 *  2. Trip ends: the server works out the final fare and
 *       A. final <= hold  -> capture the final fare, release the rest
 *       B. final == hold  -> capture it all
 *       C. final >  hold  -> raise the hold (incremental) or take the difference as a separate payment;
 *                            if that fails the difference is recorded as owed and the trip is NOT marked paid.
 *  3. Cancelled with no fee, or no driver found: the whole hold is released. With a fee: only the fee is captured.
 *
 * Every gateway call carries an idempotency key, every status change is written to payment_events,
 * and a gateway network failure leaves the capture "pending" for the retry job instead of guessing.
 * Corporate trips (monthly invoice) need no hold. FUO is cashless.
 *
 * Founding Riders reward credit (modules/rewards): when the rider chooses it, unlocked credit is set aside first and the
 * card or wallet hold is only for the rest (none when the credit covers the trip). At settlement the credit pays its part
 * (FUO funds it: Dr reward_credit) and the driver's share is worked out on the full fare as usual.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { AppError, badRequest, conflict, forbidden, notFound, tooMany } from '../../lib/errors.js';
import { allocate, rands } from '../../lib/money.js';
import { getSetting } from '../../lib/settings.js';
import { notify } from '../../lib/notify.js';
import { audit } from '../../lib/audit.js';
import { post, owed, tripPaymentLines, lockWallet } from './ledger.js';
import { receivable } from './splits.js';
import { onTripPaid } from './promos.js';
import { issueReceipt } from './receipts.js';
import { claimIntent, sendIntent } from './service.js';
import { reserveForTrip, redeemForTrip, releaseForTrip, onTripPaid as rewardTripPaid, publishReward } from '../rewards/service.js';
import type { CaptureResult, HoldResult } from '../../providers/payments.js';

/** The rider-facing wording, exactly as FUO specified it. */
export const MSG = {
  hold: (c: number) => `A temporary hold of ${rands(c)} will be placed on your selected payment method. You will only be charged the applicable final fare upon completion of your trip.`,
  authFailed: 'We couldn’t authorise your payment. Please select another payment method or ensure sufficient funds are available.',
  authorised: 'Your payment method has been verified. We’re finding your FUO driver.',
  rewardCovers: 'Your reward credit covers this ride. We’re finding your FUO driver.',
  paid: (c: number) => `Thank you for riding with FUO. Your payment of ${rands(c)} was successful. Your receipt is ready.`,
  paidWithReward: (reward: number, c: number) => c > 0
    ? `Thank you for riding with FUO. ${rands(reward)} of your reward credit and your payment of ${rands(c)} paid for this trip. Your receipt is ready.`
    : `Thank you for riding with FUO. ${rands(reward)} of your reward credit paid for this trip. Your receipt is ready.`,
  released: 'Your temporary payment hold has been released. Your bank may take additional time to update your available balance.',
  unsuccessful: 'We couldn’t complete your payment. Please update your payment method to settle your outstanding balance.',
  bankTimes: 'Banks usually show a released hold or a refund within 3 to 10 working days; some take longer.',
  splitDisclosure: 'Each person accepts and authorises their own share in the FUO app. Any share not accepted and authorised before the trip ends is paid by you.',
};

const CARD_KINDS = ['card', 'apple_pay', 'google_pay'];
const OPEN = ['awaiting_authorisation', 'requires_action', 'authorised', 'capture_pending'];
const ACTION_TIMEOUT_MS = 10 * 60000;
/** Reward credit set aside above the estimate (25%), so a fare that rises on the way is still paid with credit; what is not needed goes back. */
const REWARD_HEADROOM_BPS = 2500;

export async function setStatus(q: Q, tripId: string, status: string, source: string, data: Record<string, unknown> = {}, holdId?: string | null, cents?: number | null) {
  await q.query('UPDATE trips SET payment_status = $2 WHERE id = $1', [tripId, status]);
  await q.query('INSERT INTO payment_events (trip_id, hold_id, status, cents, source, data) VALUES ($1,$2,$3,$4,$5,$6)', [tripId, holdId ?? null, status, cents ?? null, source, data]);
}
const ev = (q: Q, tripId: string, status: string, source: string, data: Record<string, unknown> = {}, holdId?: string | null, cents?: number | null) =>
  q.query('INSERT INTO payment_events (trip_id, hold_id, status, cents, source, data) VALUES ($1,$2,$3,$4,$5,$6)', [tripId, holdId ?? null, status, cents ?? null, source, data]);

/** The estimate the hold is for: fare + waiting fee - promo discount, plus the admin's optional buffer. */
export async function holdAmount(q: Q, t: any) {
  const est = Number(t.fare_cents) + Number(t.waiting_fee_cents) + Number(t.toll_cents ?? 0) - Number(t.discount_cents ?? 0);
  const buf = Number(await getSetting(q, 'hold_buffer_bps', 0));
  return Math.max(100, est + Math.ceil((est * buf) / 10000));
}

export const needsHold = (t: any) => !t.org_id;

/** Too many declines in a short time, or many different cards failing: refuse and flag for the finance team. */
async function checkVelocity(ctx: Ctx, userId: string) {
  const limit = Number(await getSetting(ctx.db, 'auth_fail_limit', 3));
  const r = await one(ctx.db, `SELECT count(*) FILTER (WHERE created_at > $2::timestamptz - interval '15 minutes')::int AS recent,
      count(DISTINCT payment_method_id) FILTER (WHERE created_at > $2::timestamptz - interval '1 hour')::int AS cards
    FROM payment_holds WHERE user_id = $1 AND status = 'authorisation_failed'`, [userId, ctx.now()]);
  if (r.cards >= 4 && !(await one(ctx.db, `SELECT 1 FROM payment_flags WHERE user_id = $1 AND kind = 'card_testing' AND status = 'open'`, [userId]))) {
    await ctx.db.query(`INSERT INTO payment_flags (user_id, kind, detail) VALUES ($1,'card_testing',$2)`, [userId, { cardsDeclinedInHour: r.cards }]);
    await audit(ctx.db, 'system', 'payment.flag.card_testing', 'user', userId, { cards: r.cards });
  }
  if (await one(ctx.db, `SELECT 1 FROM payment_flags WHERE user_id = $1 AND status = 'blocked'`, [userId])) throw forbidden('Payments on this account are paused. Contact FUO support.');
  if (r.recent >= limit || r.cards >= 4) throw tooMany('Too many declined payments. Wait 15 minutes, or contact your bank.');
}

export interface HoldOutcome { state: 'none' | 'authorised' | 'requires_action' | 'awaiting' | 'failed'; holdId?: string; cents?: number; actionUrl?: string | null; reason?: string }

/**
 * Place the hold for a trip (idempotent: a second call returns the first result). Called when the ride is requested,
 * and again by dispatch for scheduled / approved trips before any driver sees them.
 */
export async function placeHold(ctx: Ctx, tripId: string): Promise<HoldOutcome> {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (!t) throw notFound('Trip');
  if (!needsHold(t)) return { state: 'none' };
  const ex = await one(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND purpose = 'trip' AND split_id IS NULL ORDER BY created_at DESC LIMIT 1`, [tripId]);
  if (ex && ex.status !== 'authorisation_failed' && ex.status !== 'expired' && ex.status !== 'authorisation_released') {
    if (ex.status === 'requires_action' && Date.now() - new Date(ex.created_at).getTime() > ACTION_TIMEOUT_MS) {
      await ctx.db.query(`UPDATE payment_holds SET status = 'authorisation_failed', failure_reason = '3ds_timeout' WHERE id = $1`, [ex.id]);
      return { state: 'failed', holdId: ex.id, reason: '3ds_timeout' };
    }
    const state = ex.status === 'authorised' || ex.status === 'capture_pending' || ex.status === 'captured' ? 'authorised' : ex.status === 'requires_action' ? 'requires_action' : 'awaiting';
    return { state, holdId: ex.id, cents: Number(ex.amount_cents), actionUrl: ex.action_url };
  }
  if (ex?.status === 'authorisation_failed') return { state: 'failed', holdId: ex.id, reason: ex.failure_reason };
  // Reward credit already covers the whole trip (set aside by an earlier call): there is nothing to hold.
  if (!ex && t.payment_status === 'authorised' && Number(t.reward_reserved_cents) > 0) return { state: 'authorised', cents: 0 };
  await checkVelocity(ctx, t.rider_id);
  const full = await holdAmount(ctx.db, t);
  // Founding Riders reward credit is set aside first; the card or FUO Wallet holds only the rest.
  const rw = t.use_reward ? await reserveForTrip(ctx, tripId, full + Math.ceil((full * REWARD_HEADROOM_BPS) / 10000)) : 0;
  const cents = full - rw > 0 ? Math.max(100, full - rw) : 0;
  await ctx.db.query('UPDATE trips SET hold_cents = $2 WHERE id = $1', [tripId, cents]);
  if (cents === 0) {
    // Paid with reward credit: an internal promotional entry. No card, bank or gateway is contacted.
    await setStatus(ctx.db, tripId, 'authorised', 'system', { source: 'reward', rewardCents: rw }, null, 0);
    return { state: 'authorised', cents: 0 };
  }

  if (!t.payment_method_id) {   // FUO Wallet: move the amount into a hold account; nobody can spend it twice
    return tx(ctx.db, async (c) => {
      const bal = await owed(c, `rider_wallet:${t.rider_id}`);
      const key = `hold:${tripId}:wallet:${ex ? 'r' + Date.now() : '1'}`;
      if (bal < cents) {
        const h = await one(c, `INSERT INTO payment_holds (trip_id, user_id, source, gateway, idempotency_key, amount_cents, status, failure_reason)
          VALUES ($1,$2,'wallet','wallet',$3,$4,'authorisation_failed','insufficient_wallet_balance') RETURNING id`, [tripId, t.rider_id, key, cents]);
        await setStatus(c, tripId, 'authorisation_failed', 'system', { reason: 'insufficient_wallet_balance' }, h!.id, cents);
        return { state: 'failed' as const, holdId: h!.id, reason: 'insufficient_wallet_balance' };
      }
      const h = await one(c, `INSERT INTO payment_holds (trip_id, user_id, source, gateway, idempotency_key, amount_cents, status)
        VALUES ($1,$2,'wallet','wallet',$3,$4,'authorised') RETURNING id`, [tripId, t.rider_id, key, cents]);
      await post(c, { kind: 'wallet_hold', refType: 'payment_hold', refId: h!.id, idempotencyKey: key, lines: [
        { account: `rider_wallet:${t.rider_id}`, cents }, { account: `wallet_hold:${t.rider_id}`, cents: -cents }] });
      await setStatus(c, tripId, 'authorised', 'system', { source: 'wallet' }, h!.id, cents);
      return { state: 'authorised' as const, holdId: h!.id, cents };
    });
  }
  const pm = await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1 AND deleted_at IS NULL', [t.payment_method_id]);
  if (!pm || !CARD_KINDS.includes(pm.kind)) return { state: 'failed', reason: 'payment_method_removed' };
  if (!ctx.gateway.caps.preauth) throw new Error(`Gateway ${ctx.gateway.name} cannot place holds`);
  // The same card is never re-tried for the same trip after a decline: the rider must choose another method.
  const key = `hold:${tripId}:${pm.id}`;
  const ins = await one(ctx.db, `INSERT INTO payment_holds (trip_id, user_id, payment_method_id, source, gateway, idempotency_key, amount_cents)
    VALUES ($1,$2,$3,'card',$4,$5,$6) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`, [tripId, t.rider_id, pm.id, ctx.gateway.name, key, cents]);
  if (!ins) return { state: 'awaiting' };   // another worker is placing it right now
  await setStatus(ctx.db, tripId, 'awaiting_authorisation', 'system', {}, ins.id, cents);
  const r = await ctx.gateway.authorise({ amountCents: cents, token: pm.token, reference: t.ref, idempotencyKey: key, returnUrl: `${ctx.cfg.PUBLIC_URL}/v1/payments/return` });
  return applyAuthResult(ctx, ins.id, tripId, r);
}

export async function applyAuthResult(ctx: Ctx, holdId: string, tripId: string, r: { status: string; gatewayRef: string; actionUrl?: string; expiresAt?: Date; failureReason?: string }): Promise<HoldOutcome> {
  return tx(ctx.db, async (c) => {
    const h = await one(c, 'SELECT * FROM payment_holds WHERE id = $1 FOR UPDATE', [holdId]);
    if (r.status === 'authorised') {
      await c.query(`UPDATE payment_holds SET status = 'authorised', gateway_ref = $2, expires_at = $3, action_url = NULL WHERE id = $1`, [holdId, r.gatewayRef, r.expiresAt ?? null]);
      if (tripId) await setStatus(c, tripId, 'authorised', 'gateway', {}, holdId, Number(h.amount_cents));
      return { state: 'authorised' as const, holdId, cents: Number(h.amount_cents) };
    }
    if (r.status === 'requires_action') {
      await c.query(`UPDATE payment_holds SET status = 'requires_action', gateway_ref = $2, action_url = $3 WHERE id = $1`, [holdId, r.gatewayRef, r.actionUrl ?? null]);
      return { state: 'requires_action' as const, holdId, actionUrl: r.actionUrl ?? null, cents: Number(h.amount_cents) };
    }
    await c.query(`UPDATE payment_holds SET status = 'authorisation_failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [holdId, r.gatewayRef, r.failureReason ?? 'declined']);
    if (tripId) await setStatus(c, tripId, 'authorisation_failed', 'gateway', { reason: r.failureReason }, holdId, Number(h.amount_cents));
    if (tripId) await audit(c, 'system', 'payment.authorisation_failed', 'trip', tripId, { reason: r.failureReason });
    return { state: 'failed' as const, holdId, reason: r.failureReason ?? 'declined' };
  });
}

/** The rider finished 3-D Secure in the bank's page: ask the gateway (never trust the app) how it ended. */
export async function completeAction(ctx: Ctx, user: AuthUser, holdId: string) {
  const h = await one(ctx.db, 'SELECT * FROM payment_holds WHERE id = $1', [holdId]);
  if (!h || h.user_id !== user.id) throw notFound('Payment');
  if (h.status !== 'requires_action') return { state: h.status };
  const r = await ctx.gateway.confirmAction(h.gateway_ref);
  const out = await applyAuthResult(ctx, holdId, h.trip_id, r);
  if (h.trip_id && out.state === 'authorised' && !h.split_id) await notify(ctx.db, user.id, { template: 'payment_authorised', title: 'Payment verified', body: MSG.authorised, sms: 'never' });
  if (h.trip_id && out.state === 'failed' && !h.split_id) await failTripForPayment(ctx, h.trip_id, out.reason);
  return out;
}

/** The hold failed: cancel the not-yet-dispatched trip, free the quote so the rider can choose another method. */
export async function failTripForPayment(ctx: Ctx, tripId: string, reason?: string) {
  const t = await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [tripId]);
    if (!t || !['requested', 'scheduled', 'pending_provider'].includes(t.status)) return null;
    await c.query(`UPDATE trips SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'payment_not_authorised' WHERE id = $1`, [tripId]);
    await c.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'payment_not_authorised',$2)`, [tripId, { reason: reason ?? null }]);
    if (t.quote_id) await c.query(`UPDATE quotes SET used_at = NULL WHERE id = $1 AND expires_at > now()`, [t.quote_id]);
    return t;
  });
  if (!t) return;
  await releaseReward(ctx, tripId, 'Payment not authorised');
  await notify(ctx.db, t.rider_id, { template: 'payment_auth_failed', title: 'Payment not authorised', body: MSG.authFailed, sms: 'fallback' });
  await ctx.publish(ch.user(t.rider_id), { type: 'payment', tripId, status: 'authorisation_failed', message: MSG.authFailed });
}

/** Dispatch gate: true when a driver may be offered this trip. */
export async function readyForDispatch(ctx: Ctx, tripId: string): Promise<boolean> {
  const t = await one(ctx.db, 'SELECT id, org_id, payment_status FROM trips WHERE id = $1', [tripId]);
  if (!t || !needsHold(t)) return true;
  if (t.payment_status === 'authorised') return true;
  const r = await placeHold(ctx, tripId);
  if (r.state === 'authorised' || r.state === 'none') return true;
  if (r.state === 'failed') await failTripForPayment(ctx, tripId, r.reason);
  return false;
}

/** Release a card hold at the gateway. A failure or no answer is logged for the finance team (the bank drops a hold when it expires). */
async function gatewayRelease(ctx: Ctx, h: any): Promise<boolean> {
  let reason: string | undefined;
  try {
    const r = await ctx.gateway.release(h.gateway_ref, `release:${h.id}`);
    if (r.status === 'released') return true;
    reason = r.failureReason;
  } catch (e) { reason = (e as Error).message; }
  await audit(ctx.db, 'system', 'payment.release_failed', 'payment_hold', h.id, { reason });
  return false;
}

/**
 * Release every open hold of a trip (cancelled with no fee, no driver, booking not completed).
 * splitsOnly: only the holds of friends who agreed to split (the booker paid a cancellation fee from their own hold).
 */
export async function releaseTrip(ctx: Ctx, tripId: string, why: string, opts: { quiet?: boolean; splitsOnly?: boolean } = {}) {
  const holds = await many(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND status IN ('awaiting_authorisation','requires_action','authorised')
    ${opts.splitsOnly ? 'AND split_id IS NOT NULL' : ''}`, [tripId]);
  let released = 0;
  for (const h of holds) {
    if (h.source === 'card' && h.gateway_ref && !(await gatewayRelease(ctx, h))) continue;
    const ok = await tx(ctx.db, async (c) => {
      const cur = await one(c, 'SELECT * FROM payment_holds WHERE id = $1 FOR UPDATE', [h.id]);
      if (!OPEN.includes(cur.status) || cur.status === 'capture_pending') return false;
      if (cur.source === 'wallet' && cur.status === 'authorised') await post(c, { kind: 'wallet_release', refType: 'payment_hold', refId: h.id, idempotencyKey: `release:${h.id}`, lines: [
        { account: `wallet_hold:${cur.user_id}`, cents: Number(cur.amount_cents) }, { account: `rider_wallet:${cur.user_id}`, cents: -Number(cur.amount_cents) }] });
      await c.query(`UPDATE payment_holds SET status = 'authorisation_released', released_cents = amount_cents WHERE id = $1`, [h.id]);
      released += Number(cur.amount_cents);
      if (cur.split_id) await c.query(`UPDATE fare_splits SET status = 'pending' WHERE id = $1 AND status = 'accepted'`, [cur.split_id]);
      if (opts.splitsOnly) await ev(c, tripId, 'authorisation_released', 'system', { why, split: cur.split_id }, h.id, Number(cur.amount_cents));
      return true;
    });
    if (ok && opts.splitsOnly && !opts.quiet) await notify(ctx.db, h.user_id, { template: 'hold_released', title: 'Hold released', body: `The trip was cancelled, so you pay nothing for your share. ${MSG.released}`, sms: 'never' });
  }
  if (holds.length && !opts.splitsOnly) {
    // A fee still being captured from the booker's hold keeps the trip's status (and the booker is not told their hold is
    // released); the released holds are still recorded.
    const feePending = !!(await one(ctx.db, `SELECT 1 FROM payment_holds WHERE trip_id = $1 AND status = 'capture_pending'`, [tripId]));
    if (feePending) await ev(ctx.db, tripId, 'authorisation_released', 'system', { why }, null, released);
    else await setStatus(ctx.db, tripId, 'authorisation_released', 'system', { why }, null, released);
    const t = await one(ctx.db, 'SELECT rider_id FROM trips WHERE id = $1', [tripId]);
    if (!opts.quiet && released && !feePending) await notify(ctx.db, t.rider_id, { template: 'hold_released', title: 'Hold released', body: MSG.released, sms: 'never' });
  }
  if (!opts.splitsOnly) await releaseReward(ctx, tripId, why === 'no_driver' ? 'No driver found' : 'Ride cancelled');
  return released;
}

/**
 * Reward credit set aside for a trip that ended without being paid goes back to the rider (idempotent). A trip the credit
 * alone was covering (no card or wallet hold) is then no longer "authorised".
 */
export async function releaseReward(ctx: Ctx, tripId: string, why: string) {
  const cents = await releaseForTrip(ctx, tripId, why);
  if (!cents) return 0;
  const t = await one(ctx.db, 'SELECT rider_id, payment_status FROM trips WHERE id = $1', [tripId]);
  if (t.payment_status === 'authorised' && !(await one(ctx.db, `SELECT 1 FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status = ANY($2)`, [tripId, OPEN])))
    await setStatus(ctx.db, tripId, 'authorisation_released', 'system', { why, rewardCents: cents }, null, 0);
  await publishReward(ctx, t.rider_id, 'released');
  return cents;
}

/** Final fare, worked out on the server. Duration is charged only if an admin sets an overtime rate (FUO prices upfront). */
export async function finalFare(q: Q, t: any) {
  let duration = Number(t.duration_cents ?? 0);
  const rate = Number(await getSetting(q, 'overtime_per_min_cents', 0));
  if (rate > 0 && t.started_at && t.completed_at && t.quote_id && !duration) {
    const est = Number((await one(q, 'SELECT duration_s FROM quotes WHERE id = $1', [t.quote_id]))?.duration_s ?? 0);
    const grace = Number(await getSetting(q, 'overtime_grace_min', 10));
    const actualMin = (new Date(t.completed_at).getTime() - new Date(t.started_at).getTime()) / 60000;
    duration = Math.max(0, Math.floor(actualMin - est / 60 - grace)) * rate;
  }
  const parts = {
    fareCents: Number(t.fare_cents), durationCents: duration, waitingFeeCents: Number(t.waiting_fee_cents),
    tollCents: Number(t.toll_cents ?? 0), discountCents: Number(t.discount_cents ?? 0),
  };
  return { ...parts, totalCents: parts.fareCents + parts.durationCents + parts.waitingFeeCents + parts.tollCents - parts.discountCents };
}

/** During the trip: when the fare rises well above the hold (new destination, stops, tolls), tell the rider and, where the gateway allows, raise the hold now. */
export async function fareChanged(ctx: Ctx, tripId: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  const rw = Number(t?.reward_reserved_cents ?? 0);   // reward credit set aside: it pays first
  if (!t || (!t.hold_cents && !rw)) return null;
  const f = await finalFare(ctx.db, t), hold = Number(t.hold_cents ?? 0), cover = hold + rw;
  const notice = Number(await getSetting(ctx.db, 'increase_notice_bps', 1000));
  if (f.totalCents <= cover + Math.round((cover * notice) / 10000)) return null;
  await notify(ctx.db, t.rider_id, { template: 'fare_increase', title: 'Your fare has gone up',
    body: rw ? `Your fare is now about ${rands(f.totalCents)}. Your reward credit pays up to ${rands(rw)}; the rest is paid with your ${t.payment_method_id ? 'card' : 'FUO Wallet'}. You only pay the final fare.`
      : `Your fare is now about ${rands(f.totalCents)} (the hold was ${rands(hold)}). We will ask your bank to cover the difference; you only pay the final fare.`, sms: 'never' });
  const want = f.totalCents - rw;   // what the card has to cover
  const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status = 'authorised' AND source = 'card' ORDER BY created_at DESC LIMIT 1`, [tripId]);
  if (h && ctx.gateway.caps.incremental && want > hold) {
    const r = await ctx.gateway.increment(h.gateway_ref, want, `inc:${h.id}:${want}`).catch((e): HoldResult => ({ status: 'failed', gatewayRef: h.gateway_ref, failureReason: (e as Error).message }));
    if (r.status === 'authorised') {
      await ctx.db.query('UPDATE payment_holds SET amount_cents = $2, expires_at = coalesce($3, expires_at) WHERE id = $1', [h.id, want, r.expiresAt ?? null]);
      await ctx.db.query('UPDATE trips SET hold_cents = $2 WHERE id = $1', [tripId, want]);
      await ev(ctx.db, tripId, 'authorised', 'gateway', { incrementalTo: want }, h.id, want);
    } else await ev(ctx.db, tripId, 'authorised', 'gateway', { incrementalFailed: r.failureReason }, h.id, hold);
  }
  return { estimateCents: f.totalCents, holdCents: hold };
}

async function lock(ctx: Ctx, key: string) { return !!(await ctx.redis.set(`lock:${key}`, '1', 'PX', 30000, 'NX')); }
async function unlock(ctx: Ctx, key: string) { await ctx.redis.del(`lock:${key}`); }

/** Capture one hold for `cents` (0 = release it all). Leaves it capture_pending on a network failure or an async gateway. */
async function captureHold(ctx: Ctx, h: any, cents: number, tripId: string): Promise<'captured' | 'pending' | 'failed' | 'expired'> {
  if (h.status === 'captured') return 'captured';
  if (h.status === 'expired') return 'expired';
  if (h.source === 'wallet') return 'captured';    // wallet holds are settled in the ledger by finalise()
  if (cents === 0) { await gatewayRelease(ctx, h); await ctx.db.query(`UPDATE payment_holds SET status = 'authorisation_released', released_cents = amount_cents WHERE id = $1`, [h.id]); return 'captured'; }
  if (h.status === 'authorised' && h.expires_at && new Date(h.expires_at) < ctx.now()) {
    await ctx.db.query(`UPDATE payment_holds SET status = 'expired' WHERE id = $1`, [h.id]);
    await ev(ctx.db, tripId, 'capture_pending', 'system', { holdExpired: true }, h.id, cents);
    return 'expired';
  }
  let r: CaptureResult;
  try {
    r = await ctx.gateway.capture(h.gateway_ref, cents, `capture:${h.id}`);
  } catch (e) {
    // No answer (timeout, network): the outcome is unknown, so the retry job asks again with the same key.
    ctx.log.error({ err: (e as Error).message, hold: h.id }, 'gateway capture call failed');
    r = { status: 'failed', feeCents: 0, failureReason: 'gateway_error' };
  }
  if (r.status === 'captured') {
    await ctx.db.query(`UPDATE payment_holds SET status = 'captured', captured_cents = $2, released_cents = amount_cents - $2, next_attempt_at = NULL WHERE id = $1`, [h.id, cents]);
    await ctx.db.query(`UPDATE payment_holds SET failure_reason = NULL WHERE id = $1`, [h.id]);
    (h as any).feeCents = r.feeCents;
    await ctx.redis.set(`capfee:${h.id}`, String(r.feeCents), 'EX', 86400 * 30);
    return 'captured';
  }
  const attempts = Number(h.capture_attempts) + 1;
  // Retry with backoff: 1, 5, 15, 60 minutes, then every 6 hours (same idempotency key: the gateway never captures twice).
  const wait = [1, 5, 15, 60][attempts - 1] ?? 360;
  await ctx.db.query(`UPDATE payment_holds SET status = 'capture_pending', captured_cents = $2, capture_attempts = $3, next_attempt_at = now() + $4 * interval '1 minute', failure_reason = $5 WHERE id = $1`,
    [h.id, cents, attempts, wait, r.status === 'pending' ? null : r.failureReason ?? 'capture_failed']);
  await ev(ctx.db, tripId, 'capture_pending', r.status === 'pending' ? 'gateway' : 'system', { attempt: attempts, reason: r.failureReason ?? null }, h.id, cents);
  return r.status === 'pending' ? 'pending' : 'failed';
}

/**
 * Settle a completed trip. Safe to call again and again (retry job, webhook, admin): it only ever moves forward.
 * Returns the trip's payment status.
 */
export async function settleTrip(ctx: Ctx, tripId: string): Promise<{ status: string; paidCents?: number; owedCents?: number; finalCents?: number }> {
  if (!(await lock(ctx, `settle:${tripId}`))) return { status: 'capture_pending' };
  try {
    let t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
    if (!t || t.status !== 'completed') throw badRequest('not_completed', 'Only completed trips are settled');
    if (['payment_successful', 'partially_paid', 'payment_failed', 'refund_pending', 'partially_refunded', 'fully_refunded', 'disputed', 'chargeback'].includes(t.payment_status))
      return { status: t.payment_status, finalCents: Number(t.final_cents) };
    const f = await finalFare(ctx.db, t);
    if (t.final_cents == null) {
      await ctx.db.query('UPDATE trips SET final_cents = $2, duration_cents = $3 WHERE id = $1', [tripId, f.totalCents, f.durationCents]);
      t = { ...t, final_cents: f.totalCents, duration_cents: f.durationCents };
    }
    const final = f.totalCents;

    // Split fare: each accepted share is captured from that person's own hold; the booker pays the rest.
    const splits = await many(ctx.db, `SELECT s.*, h.id AS hold_id FROM fare_splits s
      LEFT JOIN payment_holds h ON h.split_id = s.id AND h.status IN ('authorised','capture_pending','captured')
      WHERE s.trip_id = $1 ORDER BY (s.payer_id = $2) DESC, s.id`, [tripId, t.rider_id]);
    let othersPaid = 0;
    if (splits.length > 1) {
      const shares = allocate(final, splits.length);
      for (const [i, s] of splits.entries()) {
        if (i === 0) continue;
        const h = s.hold_id ? await one(ctx.db, 'SELECT * FROM payment_holds WHERE id = $1', [s.hold_id]) : null;
        if (!h) { await ctx.db.query(`UPDATE fare_splits SET status = 'booker_charged', share_cents = $2, responded_at = coalesce(responded_at, now()) WHERE id = $1 AND status IN ('pending','declined')`, [s.id, shares[i]]); continue; }
        const want = Math.min(shares[i], Number(h.amount_cents));
        const r = await captureHold(ctx, h, want, tripId);
        if (r === 'captured') { othersPaid += want; await ctx.db.query(`UPDATE fare_splits SET status = 'paid', share_cents = $2 WHERE id = $1`, [s.id, want]); }
        else if (r === 'expired' || r === 'failed') await ctx.db.query(`UPDATE fare_splits SET status = 'booker_charged', share_cents = $2 WHERE id = $1`, [s.id, shares[i]]);
        if (r === 'pending' || (r === 'failed' && (await one(ctx.db, `SELECT status FROM payment_holds WHERE id = $1`, [h.id]))?.status === 'capture_pending')) {
          await setStatus(ctx.db, tripId, 'capture_pending', 'system', {}, h.id, want);
          return { status: 'capture_pending', finalCents: final };
        }
      }
    }
    // Founding Riders reward credit set aside for this trip pays first (FUO funds it); the card or wallet pays the rest.
    const reserved = Number(t.reward_reserved_cents ?? 0);
    const rw = Math.min(reserved, Math.max(0, final - othersPaid));
    const due = final - othersPaid - rw;
    const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status IN ('authorised','capture_pending','captured','expired')
      ORDER BY created_at DESC LIMIT 1`, [tripId]);
    if (!h && !reserved) return { status: 'no_hold' };    // legacy trip: chargeTrip handles it

    let paid = 0, extraPaid = 0, extraFailed = false, feeCents = 0;
    if (!h) {
      // Paid with reward credit alone (no hold). A fare above the credit set aside is taken from the trip's card as a
      // separate payment, or from the FUO Wallet in finalise(); what cannot be taken is owed.
      if (due > 0 && t.payment_method_id) {
        const x = await extraPayment(ctx, t, t.payment_method_id, null, due);
        if (x.status === 'pending') {
          await setStatus(ctx.db, tripId, 'capture_pending', 'system', { extraPayment: Number(x.amount_cents) }, null, Number(x.amount_cents));
          return { status: 'capture_pending', finalCents: final };
        }
        if (x.status === 'succeeded') { extraPaid = Number(x.amount_cents); feeCents = Number(x.gateway_fee_cents); } else extraFailed = true;
      }
      return await finalise(ctx, t, { holdId: null, source: t.payment_method_id ? 'card' : 'wallet', paid: extraPaid, extraPaid, othersPaid, final, feeCents, extraFailed, parts: f, rewardCents: rw });
    }
    if (h.source === 'wallet') {
      paid = Math.min(due, Number(h.amount_cents) + await owed(ctx.db, `rider_wallet:${t.rider_id}`));
    } else {
      let cap = Math.min(due, Number(h.amount_cents));
      if (due > Number(h.amount_cents) && h.status === 'authorised' && ctx.gateway.caps.incremental) {
        const inc = await ctx.gateway.increment(h.gateway_ref, due, `inc:${h.id}:${due}`).catch((e): HoldResult => ({ status: 'failed', gatewayRef: h.gateway_ref, failureReason: (e as Error).message }));
        if (inc.status === 'authorised') { await ctx.db.query('UPDATE payment_holds SET amount_cents = $2 WHERE id = $1', [h.id, due]); h.amount_cents = due; cap = due; await ev(ctx.db, tripId, 'authorised', 'gateway', { incrementalTo: due }, h.id, due); }
      }
      const r = await captureHold(ctx, h, cap, tripId);
      if (r === 'pending' || r === 'failed') {
        await setStatus(ctx.db, tripId, 'capture_pending', 'system', {}, h.id, cap);
        return { status: 'capture_pending', finalCents: final };
      }
      if (r === 'captured') { paid = cap; feeCents = Number((await ctx.redis.get(`capfee:${h.id}`)) ?? 0); }
      // Hold expired (long or scheduled trip) or the fare went above it: take the rest as a separate payment on the same card.
      const rest = due - paid;
      if (rest > 0) {
        const x = await extraPayment(ctx, t, h.payment_method_id, h.id, rest);
        if (x.status === 'pending') {   // no answer from the bank yet: the retry job asks again with the same key
          await setStatus(ctx.db, tripId, 'capture_pending', 'system', { extraPayment: Number(x.amount_cents) }, h.id, Number(x.amount_cents));
          return { status: 'capture_pending', finalCents: final };
        }
        if (x.status === 'succeeded') { extraPaid = Number(x.amount_cents); feeCents += Number(x.gateway_fee_cents); } else extraFailed = true;
      }
    }
    return await finalise(ctx, t, { holdId: h.id, source: h.source, paid: paid + extraPaid, extraPaid, othersPaid, final, feeCents, extraFailed, parts: f, rewardCents: rw });
  } finally { await unlock(ctx, `settle:${tripId}`); }
}

/**
 * The part of a fare above what the hold (or the reward credit) covers, taken as a separate payment on the card.
 * Written 'pending' before the card is charged, so settling again (job, webhook) never charges it a second time.
 */
async function extraPayment(ctx: Ctx, t: any, pmId: string, holdId: string | null, cents: number) {
  const pm = await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1', [pmId]);
  const { intent, mine } = await claimIntent(ctx.db, { key: `extra:${t.id}`, userId: t.rider_id, tripId: t.id, pmId, purpose: 'trip', gateway: ctx.gateway.name, cents, holdId });
  let x = intent;
  if (mine) {
    const r = pm && !pm.deleted_at ? await sendIntent(ctx, intent, pm.token, `${t.ref}-extra`) : { status: 'failed' as const, gatewayRef: '', feeCents: 0, failureReason: 'payment_method_removed' };
    if (r) x = await one(ctx.db, `UPDATE payment_intents SET status = $2, gateway_ref = $3, gateway_fee_cents = $4, failure_reason = $5 WHERE id = $1 RETURNING *`,
      [intent.id, r.status === 'succeeded' ? 'succeeded' : 'failed', r.gatewayRef || null, r.feeCents, r.status === 'succeeded' ? null : r.failureReason ?? 'declined']);
  }
  return x;
}

/** Book the money in the ledger once, issue receipts, set the final status and tell the rider. */
async function finalise(ctx: Ctx, t: any, s: { holdId: string | null; source: string; paid: number; extraPaid: number; othersPaid: number; final: number; feeCents: number; extraFailed: boolean; parts: any; rewardCents: number }) {
  const rw = s.rewardCents;   // Founding Riders reward credit that pays part (or all) of the fare; FUO funds it
  const state = () => {
    const owe = Math.max(0, s.final - s.othersPaid - rw - s.paid);
    return { owe, status: owe === 0 ? 'payment_successful' : s.paid + s.othersPaid + rw > 0 ? 'partially_paid' : 'payment_failed' };
  };
  let { owe, status } = state();
  let reward = { counted: 0, unlocked: [] as string[] };
  const res = await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT payment_status FROM trips WHERE id = $1 FOR UPDATE', [t.id]);
    if (['payment_successful', 'partially_paid', 'payment_failed'].includes(cur.payment_status)) return { duplicate: true, intentId: null as string | null };
    if (s.source === 'wallet') {
      // What the wallet pays is worked out again under the wallet lock, so a payment elsewhere at the same moment cannot overdraw it.
      await lockWallet(c, t.rider_id);
      const hold = s.holdId ? await one(c, 'SELECT amount_cents FROM payment_holds WHERE id = $1', [s.holdId]) : null;
      const held = Number(hold?.amount_cents ?? 0);
      s.paid = Math.min(s.final - s.othersPaid - rw, held + await owed(c, `rider_wallet:${t.rider_id}`));
      ({ owe, status } = state());
      if (s.holdId) {
        await post(c, { kind: 'wallet_release', refType: 'payment_hold', refId: s.holdId, idempotencyKey: `settle-release:${s.holdId}`, lines: [
          { account: `wallet_hold:${t.rider_id}`, cents: held }, { account: `rider_wallet:${t.rider_id}`, cents: -held }] });
        await c.query(`UPDATE payment_holds SET status = 'captured', captured_cents = $2, released_cents = greatest(amount_cents - $2, 0) WHERE id = $1`, [s.holdId, s.paid]);
      }
    }
    const key = `trip:${t.id}`, own = s.paid - s.extraPaid;
    // The trip payment from the hold; when the hold had lapsed and the whole fare was a separate charge, that charge is the only payment.
    // Without a hold (reward credit covered the trip), the FUO Wallet pays the rest directly.
    const pi = own <= 0 ? null : s.holdId ? await one(c, `INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, gateway_ref, amount_cents, gateway_fee_cents, status, idempotency_key, hold_id)
      SELECT $1,$2,h.payment_method_id,'trip',$3,h.gateway_ref,$4,$5,'succeeded',$6,h.id FROM payment_holds h WHERE h.id = $7
      ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now() RETURNING id`,
      [t.id, t.rider_id, s.source === 'wallet' ? 'wallet' : ctx.gateway.name, own, s.feeCents, key, s.holdId])
      : await one(c, `INSERT INTO payment_intents (trip_id, user_id, purpose, gateway, amount_cents, status, idempotency_key) VALUES ($1,$2,'trip','wallet',$3,'succeeded',$4)
      ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now() RETURNING id`, [t.id, t.rider_id, own, key]);
    // Ledger: the whole final fare is booked once. Tolls and waiting go 100% to the driver; overtime is part of the fare.
    // Reward credit is booked to FUO's reward_credit expense: the driver's share is still worked out on the full fare.
    const j = await post(c, { kind: 'trip_payment', refType: 'trip', refId: t.id, idempotencyKey: `capture:${t.id}`,
      lines: tripPaymentLines({ fareCents: s.parts.fareCents + s.parts.durationCents, waitingFeeCents: s.parts.waitingFeeCents + s.parts.tollCents, platformFeeBps: t.platform_fee_bps,
        driverId: t.driver_id, source: s.source === 'wallet' ? { kind: 'wallet', riderId: t.rider_id } : { kind: 'card', gatewayFeeCents: s.feeCents },
        split: s.othersPaid ? { tripId: t.id, othersCents: s.othersPaid } : undefined, discountCents: s.parts.discountCents, owed: owe ? { riderId: t.rider_id, cents: owe } : undefined,
        rewardCents: rw }) });
    // The credit that paid moves from "set aside" to "used" (with the driver's part of it on record); any credit not needed goes back.
    if (Number(t.reward_reserved_cents) > 0) await redeemForTrip(c, t, rw, j.journalId, ctx.now());
    if (s.othersPaid) await post(c, { kind: 'split_payment', refType: 'trip', refId: t.id, idempotencyKey: `split-capture:${t.id}`, lines: [
      { account: 'gateway_clearing', cents: s.othersPaid }, { account: receivable(t.id), cents: -s.othersPaid }] });
    if (owe) await c.query(`INSERT INTO payment_balances (trip_id, user_id, cents, reason) VALUES ($1,$2,$3,'trip_balance') ON CONFLICT (trip_id, reason) DO NOTHING`, [t.id, t.rider_id, owe]);
    await setStatus(c, t.id, status, 'system', { final: s.final, paid: s.paid, othersPaid: s.othersPaid, owed: owe, ...(rw ? { rewardCents: rw } : {}) }, s.holdId, s.paid);
    if (s.holdId) {
      const h = await one(c, 'SELECT amount_cents, captured_cents FROM payment_holds WHERE id = $1', [s.holdId]);
      const rel = Number(h.amount_cents) - Number(h.captured_cents);
      if (s.source === 'card' && rel > 0) await ev(c, t.id, 'authorisation_released', 'gateway', { remainderOfHold: rel }, s.holdId, rel);
    }
    await onTripPaid(c, t);
    // Founding Riders: a trip paid in full is checked for the rider's locked reward (and may unlock it, with a push).
    reward = await rewardTripPaid(c, t.id, ctx.now());
    if (pi) await issueReceipt(c, t.id, 'trip', pi.id);
    const extra = s.extraPaid ? await one(c, `SELECT id FROM payment_intents WHERE idempotency_key = $1`, [`extra:${t.id}`]) : null;
    if (extra) await issueReceipt(c, t.id, pi ? 'additional_payment' : 'trip', extra.id);
    if (!pi && !extra && rw > 0) await issueReceipt(c, t.id, 'trip', t.id);   // paid with reward credit alone
    await audit(c, 'system', `payment.${status}`, 'trip', t.id, { final: s.final, paid: s.paid, owe, ...(rw ? { rewardCents: rw } : {}) });
    return { duplicate: false, intentId: pi?.id ?? extra?.id ?? null };
  });
  if (!res.duplicate) {
    if (status === 'payment_successful') await notify(ctx.db, t.rider_id, { template: 'trip_paid', title: 'Payment successful', body: rw ? MSG.paidWithReward(rw, s.paid) : MSG.paid(s.paid), sms: 'never' });
    else await notify(ctx.db, t.rider_id, { template: 'payment_unsuccessful', title: 'Payment unsuccessful', body: MSG.unsuccessful, sms: 'always' });
    await ctx.publish(ch.user(t.rider_id), { type: 'payment', tripId: t.id, status, owedCents: owe });
    if (rw || Number(t.reward_reserved_cents) > 0 || reward.counted || reward.unlocked.length)
      await publishReward(ctx, t.rider_id, reward.unlocked.length ? 'unlocked' : 'updated');
  }
  return { status, paidCents: s.paid, owedCents: owe, finalCents: s.final };
}

/** Attempts at capturing a cancellation fee (the first one and the job's retries) before the hold is released without it. */
const FEE_TRIES = 5;

/**
 * Cancellation fee: capture just the fee from the hold and release the rest. Never charged twice (one key per trip).
 * The fee is written down 'pending' first: a capture that does not go through now is retried by paymentJobs with the same
 * capture key, and after FEE_TRIES failures, or once the hold has expired, the hold is released without the fee.
 */
export async function captureCancellationFee(ctx: Ctx, tripId: string, feeCents: number, kind: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status = 'authorised' ORDER BY created_at DESC LIMIT 1`, [tripId]);
  if (!h) return null;                                      // legacy trip without a hold: caller charges the old way
  const key = `${kind}:${tripId}`;
  if (await one(ctx.db, `SELECT 1 FROM ledger_journals WHERE idempotency_key = $1`, [key])) return { status: 'succeeded', duplicate: true };
  const pi = await one(ctx.db, `INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, amount_cents, idempotency_key, hold_id)
    VALUES ($1,$2,$3,'cancellation_fee',$4,$5,$6,$7) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
    [tripId, t.rider_id, h.payment_method_id, h.source === 'card' ? ctx.gateway.name : 'wallet', Math.min(feeCents, Number(h.amount_cents)), key, h.id]);
  if (!pi) return { status: 'pending', duplicate: true };
  return collectFee(ctx, t, h, pi);
}

/** Capture a pending cancellation fee from its hold and book it (at cancel time, by the retry job, or after the gateway's webhook). */
async function collectFee(ctx: Ctx, t: any, h: any, pi: any) {
  const fee = Number(pi.amount_cents), kind = String(pi.idempotency_key).split(':')[0];
  let gatewayFee = 0;
  if (h.source === 'card') {
    const r = await captureHold(ctx, h, fee, t.id);
    if (r !== 'captured') {
      const tries = Number((await one(ctx.db, 'SELECT capture_attempts FROM payment_holds WHERE id = $1', [h.id]))!.capture_attempts);
      if (r === 'expired' || tries >= FEE_TRIES) return dropFee(ctx, t, h, pi, r === 'expired' ? 'hold_expired' : 'capture_failed');
      await setStatus(ctx.db, t.id, 'capture_pending', 'system', { cancellationFee: fee }, h.id, fee);
      return { status: 'pending' };
    }
    gatewayFee = Number((await ctx.redis.get(`capfee:${h.id}`)) ?? 0);
  }
  const platform = Math.round((fee * t.platform_fee_bps) / 10000);
  const booked = await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT status FROM payment_intents WHERE id = $1 FOR UPDATE', [pi.id]);
    if (cur.status !== 'pending') return false;
    if (h.source === 'wallet') {
      await lockWallet(c, t.rider_id);   // before the release, as every wallet payment takes this lock first
      await post(c, { kind: 'wallet_release', refType: 'payment_hold', refId: h.id, idempotencyKey: `settle-release:${h.id}`, lines: [
        { account: `wallet_hold:${t.rider_id}`, cents: Number(h.amount_cents) }, { account: `rider_wallet:${t.rider_id}`, cents: -Number(h.amount_cents) }] });
      await c.query(`UPDATE payment_holds SET status = 'captured', captured_cents = $2, released_cents = amount_cents - $2 WHERE id = $1`, [h.id, fee]);
    }
    await post(c, { kind, refType: 'trip', refId: t.id, idempotencyKey: pi.idempotency_key, lines: [
      { account: h.source === 'card' ? 'gateway_clearing' : `rider_wallet:${t.rider_id}`, cents: fee },
      { account: `driver_payable:${t.driver_id}`, cents: -(fee - platform) },
      ...(platform ? [{ account: 'platform_revenue', cents: -platform }] : []),
      ...(gatewayFee ? [{ account: 'gateway_fees', cents: gatewayFee }, { account: 'gateway_clearing', cents: -gatewayFee }] : []),
    ] });
    await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3, failure_reason = NULL WHERE id = $1`, [pi.id, h.gateway_ref, gatewayFee]);
    await c.query('UPDATE trips SET cancel_fee_cents = $2 WHERE id = $1', [t.id, fee]);
    await setStatus(c, t.id, 'payment_successful', 'system', { cancellationFee: fee, releasedRest: Number(h.amount_cents) - fee }, h.id, fee);
    await issueReceipt(c, t.id, 'cancellation_fee', pi.id);
    return true;
  });
  if (!booked) return { status: 'succeeded', duplicate: true };
  // The booker paid the fee from their own hold: friends who agreed to split the fare pay nothing, so their holds are released.
  await releaseTrip(ctx, t.id, 'cancelled_fee_paid_by_booker', { splitsOnly: true });
  if (Number(h.amount_cents) > fee) await notify(ctx.db, t.rider_id, { template: 'hold_released', title: 'Hold released', body: `A ${rands(fee)} cancellation fee was charged. ${MSG.released}`, sms: 'never' });
  return { status: 'succeeded', source: h.source };
}

/** The fee could not be collected (hold expired, or the capture kept failing): release the hold and record why. */
async function dropFee(ctx: Ctx, t: any, h: any, pi: any, reason: string) {
  const released = reason !== 'hold_expired' && h.gateway_ref ? await gatewayRelease(ctx, h) : false;
  await tx(ctx.db, async (c) => {
    await c.query(`UPDATE payment_intents SET status = 'failed', failure_reason = $2 WHERE id = $1 AND status = 'pending'`, [pi.id, reason]);
    // Not released at the gateway: the bank drops the hold when it expires.
    await c.query(`UPDATE payment_holds SET status = $2, next_attempt_at = NULL, released_cents = amount_cents WHERE id = $1`, [h.id, released ? 'authorisation_released' : 'expired']);
    await setStatus(c, t.id, 'authorisation_released', 'system', { cancellationFeeNotCollected: reason }, h.id, Number(h.amount_cents));
    await audit(c, 'system', 'cancel_fee.not_collected', 'trip', t.id, { reason, cents: Number(pi.amount_cents) });
  });
  await releaseTrip(ctx, t.id, 'cancelled_fee_not_collected', { splitsOnly: true });
  return { status: 'failed', reason };
}

/** Retry a cancellation fee whose capture did not go through (job), or book one the gateway confirmed later (webhook). */
export async function retryFee(ctx: Ctx, intentId: string) {
  const p = await one(ctx.db, `SELECT trip_id FROM payment_intents WHERE id = $1`, [intentId]);
  if (!p || !(await lock(ctx, `settle:${p.trip_id}`))) return null;
  try {
    const pi = await one(ctx.db, `SELECT * FROM payment_intents WHERE id = $1 AND purpose = 'cancellation_fee' AND status = 'pending'`, [intentId]);
    const h = pi ? await one(ctx.db, 'SELECT * FROM payment_holds WHERE id = $1', [pi.hold_id]) : null;
    if (!pi || !h || !['capture_pending', 'captured'].includes(h.status)) return null;
    const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [pi.trip_id]);
    if (h.status === 'capture_pending' && h.expires_at && new Date(h.expires_at) < ctx.now()) return await dropFee(ctx, t, h, pi, 'hold_expired');
    return await collectFee(ctx, t, h, pi);
  } finally { await unlock(ctx, `settle:${p.trip_id}`); }
}

/** Rider: settle money still owed on a trip (capture or extra amount failed) with another card or the wallet. */
export async function payBalance(ctx: Ctx, user: AuthUser, tripId: string, b: { paymentMethodId?: string | null; useWallet?: boolean }) {
  const bal = await one(ctx.db, `SELECT * FROM payment_balances WHERE trip_id = $1 AND user_id = $2 AND status = 'open'`, [tripId, user.id]);
  if (!bal) return { status: 'payment_successful', alreadyPaid: true };
  const paidAlready = { status: 'payment_successful', alreadyPaid: true };
  const pm = b.useWallet ? null : await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [b.paymentMethodId, user.id]);
  if (!b.useWallet && (!pm || !CARD_KINDS.includes(pm.kind))) throw badRequest('choose_method', 'Choose a card or your FUO Wallet');
  // The money still owed and the rider's payment for it are settled in one transaction.
  const settle = async (c: Q, key: string, source: 'card' | 'wallet', fee: number, gatewayRef: string | null) => {
    const cents = Number(bal.cents);
    await post(c, { kind: 'balance_payment', refType: 'trip', refId: tripId, idempotencyKey: key, lines: [
      { account: source === 'card' ? 'gateway_clearing' : `rider_wallet:${user.id}`, cents }, { account: `rider_receivable:${user.id}`, cents: -cents },
      ...(fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : [])] });
    await c.query(`UPDATE payment_balances SET status = 'settled', settled_at = now() WHERE id = $1`, [bal.id]);
    await setStatus(c, tripId, 'payment_successful', 'system', { balancePaid: cents, gatewayRef }, null, cents);
    await rewardTripPaid(c, tripId, ctx.now());   // Founding Riders: now paid in full, so the trip is checked for the reward
    const pi = await one(c, `SELECT id FROM payment_intents WHERE idempotency_key = $1`, [key]);
    await issueReceipt(c, tripId, 'additional_payment', pi!.id);
    return { status: 'payment_successful', paidCents: cents };
  };
  // One payment per owed balance: a second tap waits for the balance row, then finds it settled or its card payment in flight.
  const claim = await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT status FROM payment_balances WHERE id = $1 FOR UPDATE', [bal.id]);
    if (cur.status !== 'open') return { done: paidAlready };
    const cents = Number(bal.cents);
    if (!pm) {   // FUO Wallet: no network call, so it is paid right here
      if (await one(c, `SELECT 1 FROM payment_intents WHERE trip_id = $1 AND purpose = 'balance' AND status = 'pending'`, [tripId])) throw conflict('payment_in_progress', 'This payment is already being processed. Check again in a moment.');
      await lockWallet(c, user.id);
      if ((await owed(c, `rider_wallet:${user.id}`)) < cents) throw badRequest('insufficient_wallet_balance', 'Top up your wallet or choose a card');
      const n = Number((await one(c, `SELECT count(*) n FROM payment_intents WHERE trip_id = $1 AND purpose = 'balance'`, [tripId]))!.n);
      const key = `balance:${tripId}:${n + 1}`;
      await c.query(`INSERT INTO payment_intents (trip_id, user_id, purpose, gateway, amount_cents, status, idempotency_key) VALUES ($1,$2,'balance','wallet',$3,'succeeded',$4)`, [tripId, user.id, cents, key]);
      return { done: await settle(c, key, 'wallet', 0, null) };
    }
    const prior = await many(c, `SELECT * FROM payment_intents WHERE trip_id = $1 AND purpose = 'balance' ORDER BY created_at`, [tripId]);
    const open = prior.find((p) => p.status === 'pending');
    const r = await claimIntent(c, { key: open ? open.idempotency_key : `balance:${tripId}:${prior.length + 1}`, userId: user.id, tripId, pmId: pm.id, purpose: 'balance', gateway: ctx.gateway.name, cents });
    if (!r.mine) throw conflict('payment_in_progress', 'This payment is already being processed. Check again in a moment.');
    return { intent: r.intent };
  });
  if (claim.done) return claim.done;
  const pi = claim.intent;
  const card = pi.payment_method_id === pm.id ? pm : (await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1', [pi.payment_method_id])) ?? pm;
  const r = await sendIntent(ctx, pi, card.token, `bal-${tripId.slice(0, 8)}`);
  if (!r) throw new AppError(502, 'payment_unconfirmed', 'We could not get an answer from the bank. Try again in a minute: the same payment is never taken twice.');
  const out = await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT status FROM payment_balances WHERE id = $1 FOR UPDATE', [bal.id]);
    const p = await one(c, 'SELECT status FROM payment_intents WHERE id = $1 FOR UPDATE', [pi.id]);
    if (p.status !== 'pending') return p.status === 'succeeded' ? paidAlready : null;
    if (r.status !== 'succeeded') {
      await c.query(`UPDATE payment_intents SET status = 'failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [pi.id, r.gatewayRef, r.failureReason ?? 'declined']);
      return null;
    }
    await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3 WHERE id = $1`, [pi.id, r.gatewayRef, r.feeCents]);
    if (cur.status === 'open') return settle(c, pi.idempotency_key, 'card', r.feeCents, r.gatewayRef);
    // Cannot normally happen (one payment per balance at a time); if it does, the money is kept for the rider in the wallet.
    await post(c, { kind: 'balance_overpaid', refType: 'trip', refId: tripId, idempotencyKey: pi.idempotency_key, lines: [
      { account: 'gateway_clearing', cents: Number(pi.amount_cents) }, { account: `rider_wallet:${user.id}`, cents: -Number(pi.amount_cents) },
      ...(r.feeCents ? [{ account: 'gateway_fees', cents: r.feeCents }, { account: 'gateway_clearing', cents: -r.feeCents }] : [])] });
    await audit(c, 'system', 'payment.balance_overpaid', 'trip', tripId, { intentId: pi.id, cents: Number(pi.amount_cents) });
    return paidAlready;
  });
  if (!out) throw badRequest('payment_failed', MSG.unsuccessful);
  return out;
}

/** Split fare: a passenger accepts the invitation and authorises their own share (consent, then a hold on their card). */
export async function acceptShare(ctx: Ctx, user: AuthUser, splitId: string, paymentMethodId?: string) {
  const s = await one(ctx.db, `SELECT s.*, t.status AS trip_status, t.ref, t.rider_id FROM fare_splits s JOIN trips t ON t.id = s.trip_id WHERE s.id = $1`, [splitId]);
  if (!s) throw notFound('Split');
  const me = await one(ctx.db, 'SELECT phone FROM users WHERE id = $1', [user.id]);
  if (s.payer_phone !== me.phone) throw forbidden();
  if (s.status !== 'pending') throw conflict('split_closed', 'This share is already settled');
  if (['completed', 'cancelled', 'no_driver'].includes(s.trip_status)) throw badRequest('split_closed', 'This trip has ended; the booker paid your share');
  await checkVelocity(ctx, user.id);
  const pm = paymentMethodId ? await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [paymentMethodId, user.id])
    : await one(ctx.db, `SELECT * FROM payment_methods WHERE user_id = $1 AND deleted_at IS NULL AND kind = ANY($2) ORDER BY is_default DESC, created_at DESC LIMIT 1`, [user.id, CARD_KINDS]);
  if (!pm || !CARD_KINDS.includes(pm.kind)) throw badRequest('no_card', 'Add a card to authorise your share');
  const cents = Number(s.share_cents), key = `hold:split:${s.id}:${pm.id}`;
  const ins = await one(ctx.db, `INSERT INTO payment_holds (trip_id, user_id, payment_method_id, split_id, source, gateway, idempotency_key, amount_cents)
    VALUES ($1,$2,$3,$4,'card',$5,$6,$7) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`, [s.trip_id, user.id, pm.id, s.id, ctx.gateway.name, key, cents]);
  if (!ins) throw conflict('in_progress', 'Your authorisation is already being processed');
  const r = await ctx.gateway.authorise({ amountCents: cents, token: pm.token, reference: `${s.ref}-split`, idempotencyKey: key });
  const out = await applyAuthResult(ctx, ins.id, '', r);
  await ctx.db.query(`INSERT INTO payment_events (trip_id, hold_id, status, cents, source, data) VALUES ($1,$2,$3,$4,'gateway',$5)`, [s.trip_id, ins.id, out.state === 'authorised' ? 'authorised' : 'authorisation_failed', cents, { split: s.id }]);
  if (out.state === 'authorised') {
    await ctx.db.query(`UPDATE fare_splits SET status = 'accepted', payer_id = $2, responded_at = now() WHERE id = $1`, [s.id, user.id]);
    await notify(ctx.db, s.rider_id, { template: 'split_accepted', title: 'Split fare accepted', body: `A friend accepted and authorised their ${rands(cents)} share.`, sms: 'never' });
  }
  if (out.state === 'failed') throw badRequest('payment_failed', MSG.authFailed);
  return { status: out.state === 'authorised' ? 'accepted' : out.state, holdId: ins.id, shareCents: cents, actionUrl: out.actionUrl ?? null,
    note: `A temporary hold of ${rands(cents)} is placed on your card. You are charged your share of the final fare when the trip ends.` };
}

/** Background job: retry captures, re-place expired holds, time out unfinished 3-D Secure. */
export async function paymentJobs(ctx: Ctx) {
  let retried = 0, timedOut = 0;
  const due = await many(ctx.db, `SELECT DISTINCT h.trip_id FROM payment_holds h JOIN trips t ON t.id = h.trip_id
    WHERE h.status = 'capture_pending' AND h.next_attempt_at <= $1 AND t.status = 'completed' LIMIT 50`, [ctx.now()]);
  for (const d of due) { await settleTrip(ctx, d.trip_id).catch((e) => ctx.log.error({ err: e, trip: d.trip_id }, 'capture retry failed')); retried++; }
  // An extra payment with no answer from the bank (network error, or a crash before it was recorded): settle again, same key.
  const extra = await many(ctx.db, `SELECT p.trip_id FROM payment_intents p JOIN trips t ON t.id = p.trip_id
    WHERE p.idempotency_key LIKE 'extra:%' AND p.status = 'pending' AND t.status = 'completed'
      AND ((p.failure_reason = 'gateway_error' AND p.updated_at < now() - interval '1 minute') OR p.updated_at < now() - interval '10 minutes') LIMIT 50`);
  for (const d of extra) { await settleTrip(ctx, d.trip_id).catch((e) => ctx.log.error({ err: e, trip: d.trip_id }, 'extra payment retry failed')); retried++; }
  // Cancellation fees whose capture did not go through: retried with the same key, or given up and the hold released.
  const fees = await many(ctx.db, `SELECT p.id FROM payment_intents p JOIN payment_holds h ON h.id = p.hold_id
    WHERE p.purpose = 'cancellation_fee' AND p.status = 'pending' AND h.status = 'capture_pending' AND h.next_attempt_at <= $1 LIMIT 50`, [ctx.now()]);
  for (const f of fees) { await retryFee(ctx, f.id).catch((e) => ctx.log.error({ err: e, intent: f.id }, 'cancellation fee retry failed')); retried++; }
  const stuck = await many(ctx.db, `SELECT h.* FROM payment_holds h WHERE h.status IN ('requires_action','awaiting_authorisation') AND h.created_at < $1::timestamptz - interval '10 minutes' LIMIT 50`, [ctx.now()]);
  for (const h of stuck) {
    await ctx.db.query(`UPDATE payment_holds SET status = 'authorisation_failed', failure_reason = coalesce(failure_reason, 'timed_out') WHERE id = $1 AND status IN ('requires_action','awaiting_authorisation')`, [h.id]);
    if (h.trip_id && !h.split_id) await failTripForPayment(ctx, h.trip_id, 'timed_out');
    timedOut++;
  }
  return { retried, timedOut };
}

/** For the rider's trip screen and support: where the money is. */
export async function tripPayment(q: Q, tripId: string) {
  const t = await one(q, 'SELECT payment_status, hold_cents, final_cents, use_reward, reward_reserved_cents, reward_cents FROM trips WHERE id = $1', [tripId]);
  const holds = await many(q, `SELECT id, source, purpose, amount_cents, captured_cents, released_cents, status, expires_at, (split_id IS NOT NULL) AS split FROM payment_holds WHERE trip_id = $1 ORDER BY created_at`, [tripId]);
  const bal = await one(q, `SELECT cents FROM payment_balances WHERE trip_id = $1 AND status = 'open'`, [tripId]);
  const events = await many(q, `SELECT status, cents, source, created_at FROM payment_events WHERE trip_id = $1 ORDER BY id`, [tripId]);
  return { status: t?.payment_status ?? null, holdCents: t?.hold_cents != null ? Number(t.hold_cents) : null, finalCents: t?.final_cents != null ? Number(t.final_cents) : null,
    owedCents: bal ? Number(bal.cents) : 0, holds, events,
    // Founding Riders reward credit: set aside for the trip, and what it paid (FUO pays it; the driver is paid as normal).
    ...(t?.use_reward ? { reward: { reservedCents: Number(t.reward_reserved_cents), usedCents: Number(t.reward_cents) } } : {}) };
}
