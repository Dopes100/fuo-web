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
 * Corporate trips (monthly invoice) and cash trips (when an admin enables cash) need no hold.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound, tooMany } from '../../lib/errors.js';
import { allocate, rands } from '../../lib/money.js';
import { getSetting } from '../../lib/settings.js';
import { notify } from '../../lib/notify.js';
import { audit } from '../../lib/audit.js';
import { post, owed, tripPaymentLines } from './ledger.js';
import { receivable } from './splits.js';
import { onTripPaid } from './promos.js';
import { issueReceipt } from './receipts.js';

/** The rider-facing wording, exactly as FUO specified it. */
export const MSG = {
  hold: (c: number) => `A temporary hold of ${rands(c)} will be placed on your selected payment method. You will only be charged the applicable final fare upon completion of your trip.`,
  authFailed: 'We couldn’t authorise your payment. Please select another payment method or ensure sufficient funds are available.',
  authorised: 'Your payment method has been verified. We’re finding your FUO driver.',
  paid: (c: number) => `Thank you for riding with FUO. Your payment of ${rands(c)} was successful. Your receipt is ready.`,
  released: 'Your temporary payment hold has been released. Your bank may take additional time to update your available balance.',
  unsuccessful: 'We couldn’t complete your payment. Please update your payment method to settle your outstanding balance.',
  bankTimes: 'Banks usually show a released hold or a refund within 3 to 10 working days; some take longer.',
  splitDisclosure: 'Each person accepts and authorises their own share in the FUO app. Any share not accepted and authorised before the trip ends is paid by you.',
};

const CARD_KINDS = ['card', 'apple_pay', 'google_pay'];
const OPEN = ['awaiting_authorisation', 'requires_action', 'authorised', 'capture_pending'];
const ACTION_TIMEOUT_MS = 10 * 60000;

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

export const needsHold = (t: any) => !t.org_id && !t.pay_cash;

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
  await checkVelocity(ctx, t.rider_id);
  const cents = await holdAmount(ctx.db, t);
  await ctx.db.query('UPDATE trips SET hold_cents = $2 WHERE id = $1', [tripId, cents]);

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
  await notify(ctx.db, t.rider_id, { template: 'payment_auth_failed', title: 'Payment not authorised', body: MSG.authFailed, sms: 'fallback' });
  await ctx.publish(ch.user(t.rider_id), { type: 'payment', tripId, status: 'authorisation_failed', message: MSG.authFailed });
}

/** Dispatch gate: true when a driver may be offered this trip. */
export async function readyForDispatch(ctx: Ctx, tripId: string): Promise<boolean> {
  const t = await one(ctx.db, 'SELECT id, org_id, pay_cash, payment_status FROM trips WHERE id = $1', [tripId]);
  if (!t || !needsHold(t)) return true;
  if (t.payment_status === 'authorised') return true;
  const r = await placeHold(ctx, tripId);
  if (r.state === 'authorised' || r.state === 'none') return true;
  if (r.state === 'failed') await failTripForPayment(ctx, tripId, r.reason);
  return false;
}

/** Release every open hold of a trip (cancelled with no fee, no driver, booking not completed). */
export async function releaseTrip(ctx: Ctx, tripId: string, why: string, opts: { quiet?: boolean } = {}) {
  const holds = await many(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND status IN ('awaiting_authorisation','requires_action','authorised')`, [tripId]);
  let released = 0;
  for (const h of holds) {
    if (h.source === 'card' && h.gateway_ref) {
      const r = await ctx.gateway.release(h.gateway_ref, `release:${h.id}`);
      if (r.status !== 'released') { await audit(ctx.db, 'system', 'payment.release_failed', 'payment_hold', h.id, { reason: r.failureReason }); continue; }
    }
    await tx(ctx.db, async (c) => {
      const cur = await one(c, 'SELECT * FROM payment_holds WHERE id = $1 FOR UPDATE', [h.id]);
      if (!OPEN.includes(cur.status) || cur.status === 'capture_pending') return;
      if (cur.source === 'wallet' && cur.status === 'authorised') await post(c, { kind: 'wallet_release', refType: 'payment_hold', refId: h.id, idempotencyKey: `release:${h.id}`, lines: [
        { account: `wallet_hold:${cur.user_id}`, cents: Number(cur.amount_cents) }, { account: `rider_wallet:${cur.user_id}`, cents: -Number(cur.amount_cents) }] });
      await c.query(`UPDATE payment_holds SET status = 'authorisation_released', released_cents = amount_cents WHERE id = $1`, [h.id]);
      released += Number(cur.amount_cents);
      if (cur.split_id) await c.query(`UPDATE fare_splits SET status = 'pending' WHERE id = $1 AND status = 'accepted'`, [cur.split_id]);
    });
  }
  if (holds.length) {
    await setStatus(ctx.db, tripId, 'authorisation_released', 'system', { why }, null, released);
    const t = await one(ctx.db, 'SELECT rider_id FROM trips WHERE id = $1', [tripId]);
    if (!opts.quiet && released) await notify(ctx.db, t.rider_id, { template: 'hold_released', title: 'Hold released', body: MSG.released, sms: 'never' });
  }
  return released;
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
  if (!t || !t.hold_cents) return null;
  const f = await finalFare(ctx.db, t), hold = Number(t.hold_cents);
  const notice = Number(await getSetting(ctx.db, 'increase_notice_bps', 1000));
  if (f.totalCents <= hold + Math.round((hold * notice) / 10000)) return null;
  await notify(ctx.db, t.rider_id, { template: 'fare_increase', title: 'Your fare has gone up',
    body: `Your fare is now about ${rands(f.totalCents)} (the hold was ${rands(hold)}). We will ask your bank to cover the difference; you only pay the final fare.`, sms: 'never' });
  const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status = 'authorised' AND source = 'card' ORDER BY created_at DESC LIMIT 1`, [tripId]);
  if (h && ctx.gateway.caps.incremental) {
    const r = await ctx.gateway.increment(h.gateway_ref, f.totalCents, `inc:${h.id}:${f.totalCents}`);
    if (r.status === 'authorised') {
      await ctx.db.query('UPDATE payment_holds SET amount_cents = $2, expires_at = coalesce($3, expires_at) WHERE id = $1', [h.id, f.totalCents, r.expiresAt ?? null]);
      await ctx.db.query('UPDATE trips SET hold_cents = $2 WHERE id = $1', [tripId, f.totalCents]);
      await ev(ctx.db, tripId, 'authorised', 'gateway', { incrementalTo: f.totalCents }, h.id, f.totalCents);
    } else await ev(ctx.db, tripId, 'authorised', 'gateway', { incrementalFailed: r.failureReason }, h.id, hold);
  }
  return { estimateCents: f.totalCents, holdCents: hold };
}

async function lock(ctx: Ctx, key: string) { return !!(await ctx.redis.set(`lock:${key}`, '1', 'PX', 30000, 'NX')); }
async function unlock(ctx: Ctx, key: string) { await ctx.redis.del(`lock:${key}`); }

/** Capture one hold for `cents` (0 = release it all). Leaves it capture_pending on a network failure or an async gateway. */
async function captureHold(ctx: Ctx, h: any, cents: number, tripId: string): Promise<'captured' | 'pending' | 'failed' | 'expired'> {
  if (h.status === 'captured') return 'captured';
  if (h.source === 'wallet') return 'captured';    // wallet holds are settled in the ledger by finalise()
  if (cents === 0) { await ctx.gateway.release(h.gateway_ref, `release:${h.id}`); await ctx.db.query(`UPDATE payment_holds SET status = 'authorisation_released', released_cents = amount_cents WHERE id = $1`, [h.id]); return 'captured'; }
  if (h.status === 'authorised' && h.expires_at && new Date(h.expires_at) < ctx.now()) {
    await ctx.db.query(`UPDATE payment_holds SET status = 'expired' WHERE id = $1`, [h.id]);
    await ev(ctx.db, tripId, 'capture_pending', 'system', { holdExpired: true }, h.id, cents);
    return 'expired';
  }
  const r = await ctx.gateway.capture(h.gateway_ref, cents, `capture:${h.id}`);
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
    const due = final - othersPaid;
    const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status IN ('authorised','capture_pending','captured','expired')
      ORDER BY created_at DESC LIMIT 1`, [tripId]);
    if (!h) return { status: 'no_hold' };    // legacy trip: chargeTrip handles it

    let paid = 0, extraPaid = 0, extraFailed = false, feeCents = 0;
    if (h.source === 'wallet') {
      paid = Math.min(due, Number(h.amount_cents) + await owed(ctx.db, `rider_wallet:${t.rider_id}`));
    } else {
      let cap = Math.min(due, Number(h.amount_cents));
      if (due > Number(h.amount_cents) && h.status === 'authorised' && ctx.gateway.caps.incremental) {
        const inc = await ctx.gateway.increment(h.gateway_ref, due, `inc:${h.id}:${due}`);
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
        const pm = await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1', [h.payment_method_id]);
        const key = `extra:${tripId}`;
        const prior = await one(ctx.db, `SELECT * FROM payment_intents WHERE idempotency_key = $1`, [key]);
        const x = prior ? { status: prior.status === 'succeeded' ? 'succeeded' : 'failed', gatewayRef: prior.gateway_ref, feeCents: Number(prior.gateway_fee_cents) }
          : pm && !pm.deleted_at ? await ctx.gateway.charge({ amountCents: rest, token: pm.token, reference: `${t.ref}-extra`, idempotencyKey: key }) : { status: 'failed', gatewayRef: '', feeCents: 0, failureReason: 'payment_method_removed' };
        if (!prior) await ctx.db.query(`INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, gateway_ref, amount_cents, gateway_fee_cents, status, idempotency_key, failure_reason, hold_id)
          VALUES ($1,$2,$3,'trip',$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (idempotency_key) DO NOTHING`,
          [tripId, t.rider_id, h.payment_method_id, ctx.gateway.name, x.gatewayRef, rest, x.feeCents, x.status === 'succeeded' ? 'succeeded' : 'failed', key, (x as any).failureReason ?? null, h.id]);
        if (x.status === 'succeeded') { extraPaid = rest; feeCents += Number(x.feeCents); } else extraFailed = true;
      }
    }
    return await finalise(ctx, t, { holdId: h.id, source: h.source, paid: paid + extraPaid, extraPaid, othersPaid, final, feeCents, extraFailed, parts: f });
  } finally { await unlock(ctx, `settle:${tripId}`); }
}

/** Book the money in the ledger once, issue receipts, set the final status and tell the rider. */
async function finalise(ctx: Ctx, t: any, s: { holdId: string; source: string; paid: number; extraPaid: number; othersPaid: number; final: number; feeCents: number; extraFailed: boolean; parts: any }) {
  const owe = Math.max(0, s.final - s.othersPaid - s.paid);
  const status = owe === 0 ? 'payment_successful' : s.paid + s.othersPaid > 0 ? 'partially_paid' : 'payment_failed';
  const res = await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT payment_status FROM trips WHERE id = $1 FOR UPDATE', [t.id]);
    if (['payment_successful', 'partially_paid', 'payment_failed'].includes(cur.payment_status)) return { duplicate: true, intentId: null as string | null };
    if (s.source === 'wallet') {
      const hold = await one(c, 'SELECT amount_cents FROM payment_holds WHERE id = $1', [s.holdId]);
      await post(c, { kind: 'wallet_release', refType: 'payment_hold', refId: s.holdId, idempotencyKey: `settle-release:${s.holdId}`, lines: [
        { account: `wallet_hold:${t.rider_id}`, cents: Number(hold.amount_cents) }, { account: `rider_wallet:${t.rider_id}`, cents: -Number(hold.amount_cents) }] });
      await c.query(`UPDATE payment_holds SET status = 'captured', captured_cents = $2, released_cents = greatest(amount_cents - $2, 0) WHERE id = $1`, [s.holdId, s.paid]);
    }
    const key = `trip:${t.id}`;
    const pi = s.paid > 0 ? await one(c, `INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, gateway_ref, amount_cents, gateway_fee_cents, status, idempotency_key, hold_id)
      SELECT $1,$2,h.payment_method_id,'trip',$3,h.gateway_ref,$4,$5,'succeeded',$6,h.id FROM payment_holds h WHERE h.id = $7
      ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now() RETURNING id`,
      [t.id, t.rider_id, s.source === 'wallet' ? 'wallet' : ctx.gateway.name, s.paid - s.extraPaid, s.feeCents, key, s.holdId]) : null;
    // Ledger: the whole final fare is booked once. Tolls and waiting go 100% to the driver; overtime is part of the fare.
    await post(c, { kind: 'trip_payment', refType: 'trip', refId: t.id, idempotencyKey: `capture:${t.id}`,
      lines: tripPaymentLines({ fareCents: s.parts.fareCents + s.parts.durationCents, waitingFeeCents: s.parts.waitingFeeCents + s.parts.tollCents, platformFeeBps: t.platform_fee_bps,
        driverId: t.driver_id, source: s.source === 'wallet' ? { kind: 'wallet', riderId: t.rider_id } : { kind: 'card', gatewayFeeCents: s.feeCents },
        split: s.othersPaid ? { tripId: t.id, othersCents: s.othersPaid } : undefined, discountCents: s.parts.discountCents, owed: owe ? { riderId: t.rider_id, cents: owe } : undefined }) });
    if (s.othersPaid) await post(c, { kind: 'split_payment', refType: 'trip', refId: t.id, idempotencyKey: `split-capture:${t.id}`, lines: [
      { account: 'gateway_clearing', cents: s.othersPaid }, { account: receivable(t.id), cents: -s.othersPaid }] });
    if (owe) await c.query(`INSERT INTO payment_balances (trip_id, user_id, cents, reason) VALUES ($1,$2,$3,'trip_balance') ON CONFLICT (trip_id, reason) DO NOTHING`, [t.id, t.rider_id, owe]);
    await setStatus(c, t.id, status, 'system', { final: s.final, paid: s.paid, othersPaid: s.othersPaid, owed: owe }, s.holdId, s.paid);
    const h = await one(c, 'SELECT amount_cents, captured_cents FROM payment_holds WHERE id = $1', [s.holdId]);
    const rel = Number(h.amount_cents) - Number(h.captured_cents);
    if (s.source === 'card' && rel > 0) await ev(c, t.id, 'authorisation_released', 'gateway', { remainderOfHold: rel }, s.holdId, rel);
    await onTripPaid(c, t);
    if (pi) await issueReceipt(c, t.id, 'trip', pi.id);
    const extra = s.extraPaid ? await one(c, `SELECT id FROM payment_intents WHERE idempotency_key = $1`, [`extra:${t.id}`]) : null;
    if (extra) await issueReceipt(c, t.id, 'additional_payment', extra.id);
    await audit(c, 'system', `payment.${status}`, 'trip', t.id, { final: s.final, paid: s.paid, owe });
    return { duplicate: false, intentId: pi?.id ?? null };
  });
  if (!res.duplicate) {
    if (status === 'payment_successful') await notify(ctx.db, t.rider_id, { template: 'trip_paid', title: 'Payment successful', body: MSG.paid(s.paid), sms: 'never' });
    else await notify(ctx.db, t.rider_id, { template: 'payment_unsuccessful', title: 'Payment unsuccessful', body: MSG.unsuccessful, sms: 'always' });
    await ctx.publish(ch.user(t.rider_id), { type: 'payment', tripId: t.id, status, owedCents: owe });
  }
  return { status, paidCents: s.paid, owedCents: owe, finalCents: s.final };
}

/** Cancellation fee: capture just the fee from the hold and release the rest. Never charged twice (one key per trip). */
export async function captureCancellationFee(ctx: Ctx, tripId: string, feeCents: number, kind: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status = 'authorised' ORDER BY created_at DESC LIMIT 1`, [tripId]);
  if (!h) return null;                                      // legacy trip without a hold: caller charges the old way
  if (await one(ctx.db, `SELECT 1 FROM ledger_journals WHERE idempotency_key = $1`, [`${kind}:${tripId}`])) return { status: 'succeeded', duplicate: true };
  const fee = Math.min(feeCents, Number(h.amount_cents));
  let gatewayFee = 0;
  if (h.source === 'card') {
    const r = await captureHold(ctx, h, fee, tripId);
    if (r !== 'captured') { await releaseTrip(ctx, tripId, 'fee_capture_failed', { quiet: true }); return { status: 'failed' }; }
    gatewayFee = Number((await ctx.redis.get(`capfee:${h.id}`)) ?? 0);
  }
  const platform = Math.round((fee * t.platform_fee_bps) / 10000);
  await tx(ctx.db, async (c) => {
    if (h.source === 'wallet') {
      await post(c, { kind: 'wallet_release', refType: 'payment_hold', refId: h.id, idempotencyKey: `settle-release:${h.id}`, lines: [
        { account: `wallet_hold:${t.rider_id}`, cents: Number(h.amount_cents) }, { account: `rider_wallet:${t.rider_id}`, cents: -Number(h.amount_cents) }] });
      await c.query(`UPDATE payment_holds SET status = 'captured', captured_cents = $2, released_cents = amount_cents - $2 WHERE id = $1`, [h.id, fee]);
    }
    await post(c, { kind, refType: 'trip', refId: tripId, idempotencyKey: `${kind}:${tripId}`, lines: [
      { account: h.source === 'card' ? 'gateway_clearing' : `rider_wallet:${t.rider_id}`, cents: fee },
      { account: `driver_payable:${t.driver_id}`, cents: -(fee - platform) },
      ...(platform ? [{ account: 'platform_revenue', cents: -platform }] : []),
      ...(gatewayFee ? [{ account: 'gateway_fees', cents: gatewayFee }, { account: 'gateway_clearing', cents: -gatewayFee }] : []),
    ] });
    const pi = await one(c, `INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, gateway_ref, amount_cents, gateway_fee_cents, status, idempotency_key, hold_id)
      VALUES ($1,$2,$3,'cancellation_fee',$4,$5,$6,$7,'succeeded',$8,$9) ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now() RETURNING id`,
      [tripId, t.rider_id, h.payment_method_id, h.source === 'card' ? ctx.gateway.name : 'wallet', h.gateway_ref, fee, gatewayFee, `${kind}:${tripId}`, h.id]);
    await setStatus(c, tripId, 'payment_successful', 'system', { cancellationFee: fee, releasedRest: Number(h.amount_cents) - fee }, h.id, fee);
    await issueReceipt(c, tripId, 'cancellation_fee', pi!.id);
  });
  if (Number(h.amount_cents) > fee) await notify(ctx.db, t.rider_id, { template: 'hold_released', title: 'Hold released', body: `A ${rands(fee)} cancellation fee was charged. ${MSG.released}`, sms: 'never' });
  return { status: 'succeeded', source: h.source };
}

/** Rider: settle money still owed on a trip (capture or extra amount failed) with another card or the wallet. */
export async function payBalance(ctx: Ctx, user: AuthUser, tripId: string, b: { paymentMethodId?: string | null; useWallet?: boolean }) {
  const bal = await one(ctx.db, `SELECT * FROM payment_balances WHERE trip_id = $1 AND user_id = $2 AND status = 'open'`, [tripId, user.id]);
  if (!bal) return { status: 'payment_successful', alreadyPaid: true };
  const cents = Number(bal.cents);
  const n = Number((await one(ctx.db, `SELECT count(*) n FROM payment_intents WHERE trip_id = $1 AND purpose = 'balance'`, [tripId]))!.n);
  const key = `balance:${tripId}:${n + 1}`;
  let source = 'wallet', gatewayRef: string | null = null, fee = 0, pmId: string | null = null;
  if (!b.useWallet) {
    const pm = await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [b.paymentMethodId, user.id]);
    if (!pm || !CARD_KINDS.includes(pm.kind)) throw badRequest('choose_method', 'Choose a card or your FUO Wallet');
    const r = await ctx.gateway.charge({ amountCents: cents, token: pm.token, reference: `bal-${tripId.slice(0, 8)}`, idempotencyKey: key });
    await ctx.db.query(`INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, gateway_ref, amount_cents, gateway_fee_cents, status, idempotency_key, failure_reason)
      VALUES ($1,$2,$3,'balance',$4,$5,$6,$7,$8,$9,$10)`, [tripId, user.id, pm.id, ctx.gateway.name, r.gatewayRef, cents, r.feeCents, r.status, key, r.failureReason ?? null]);
    if (r.status !== 'succeeded') throw badRequest('payment_failed', MSG.unsuccessful);
    source = 'card'; gatewayRef = r.gatewayRef; fee = r.feeCents; pmId = pm.id;
  } else if ((await owed(ctx.db, `rider_wallet:${user.id}`)) < cents) throw badRequest('insufficient_wallet_balance', 'Top up your wallet or choose a card');
  return tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT status FROM payment_balances WHERE id = $1 FOR UPDATE', [bal.id]);
    if (cur.status !== 'open') return { status: 'payment_successful', alreadyPaid: true };
    if (source === 'wallet') await c.query(`INSERT INTO payment_intents (trip_id, user_id, purpose, gateway, amount_cents, status, idempotency_key) VALUES ($1,$2,'balance','wallet',$3,'succeeded',$4)`, [tripId, user.id, cents, key]);
    await post(c, { kind: 'balance_payment', refType: 'trip', refId: tripId, idempotencyKey: key, lines: [
      { account: source === 'card' ? 'gateway_clearing' : `rider_wallet:${user.id}`, cents }, { account: `rider_receivable:${user.id}`, cents: -cents },
      ...(fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : [])] });
    await c.query(`UPDATE payment_balances SET status = 'settled', settled_at = now() WHERE id = $1`, [bal.id]);
    await setStatus(c, tripId, 'payment_successful', 'system', { balancePaid: cents, gatewayRef }, null, cents);
    const pi = await one(c, `SELECT id FROM payment_intents WHERE idempotency_key = $1`, [key]);
    await issueReceipt(c, tripId, 'additional_payment', pi!.id);
    void pmId;
    return { status: 'payment_successful', paidCents: cents };
  });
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
  const t = await one(q, 'SELECT payment_status, hold_cents, final_cents FROM trips WHERE id = $1', [tripId]);
  const holds = await many(q, `SELECT id, source, purpose, amount_cents, captured_cents, released_cents, status, expires_at, (split_id IS NOT NULL) AS split FROM payment_holds WHERE trip_id = $1 ORDER BY created_at`, [tripId]);
  const bal = await one(q, `SELECT cents FROM payment_balances WHERE trip_id = $1 AND status = 'open'`, [tripId]);
  const events = await many(q, `SELECT status, cents, source, created_at FROM payment_events WHERE trip_id = $1 ORDER BY id`, [tripId]);
  return { status: t?.payment_status ?? null, holdCents: t?.hold_cents != null ? Number(t.hold_cents) : null, finalCents: t?.final_cents != null ? Number(t.final_cents) : null,
    owedCents: bal ? Number(bal.cents) : 0, holds, events };
}

/**
 * Cash trip (only when an admin enabled cash): the driver collects the final fare in person.
 * FUO's commission is then owed BY the driver, so it is taken from their earnings; a promo discount is paid to them by FUO.
 */
export async function settleCash(ctx: Ctx, tripId: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (t.payment_status === 'payment_successful') return { status: 'payment_successful', finalCents: Number(t.final_cents) };
  const f = await finalFare(ctx.db, t);
  const commission = Math.round(((f.fareCents + f.durationCents) * t.platform_fee_bps) / 10000);
  return tx(ctx.db, async (c) => {
    await c.query('UPDATE trips SET final_cents = $2, duration_cents = $3 WHERE id = $1', [tripId, f.totalCents, f.durationCents]);
    await post(c, { kind: 'cash_trip', refType: 'trip', refId: tripId, idempotencyKey: `cash:${tripId}`, lines: [
      { account: `driver_payable:${t.driver_id}`, cents: commission - f.discountCents },
      { account: 'platform_revenue', cents: -commission },
      ...(f.discountCents ? [{ account: 'promotions', cents: f.discountCents }] : []),
    ] });
    const pi = await one(c, `INSERT INTO payment_intents (trip_id, user_id, purpose, gateway, amount_cents, status, idempotency_key)
      VALUES ($1,$2,'trip','cash',$3,'succeeded',$4) ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now() RETURNING id`, [tripId, t.rider_id, Math.max(1, f.totalCents), `trip:${tripId}`]);
    await setStatus(c, tripId, 'payment_successful', 'system', { cash: true, final: f.totalCents }, null, f.totalCents);
    await onTripPaid(c, t);
    await issueReceipt(c, tripId, 'trip', pi!.id);
    return { status: 'payment_successful', paidCents: f.totalCents, finalCents: f.totalCents, cash: true };
  });
}
