/**
 * Payments: charging trips, wallet, tips, refunds, payouts, receipts.
 * Order of operations for a card charge (so a crash never loses or double-charges money):
 *   1. payment_intent row 'pending' with a unique idempotency key   (committed)
 *   2. gateway.charge(...) with the same idempotency key             (network)
 *   3. intent -> succeeded/failed + ledger journal + invoice         (one transaction)
 * A retry with the same key returns the earlier result.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { splitFare, rands } from '../../lib/money.js';
import { post, owed, balance, tripPaymentLines, FundingSource, lockScope, lockWallet } from './ledger.js';
import { audit } from '../../lib/audit.js';
import { finaliseShares, sendRequests } from './splits.js';
import { onTripPaid } from './promos.js';
import { getSetting } from '../../lib/settings.js';
import { notify } from '../../lib/notify.js';
import { requireStepUp, stepUpForTotal } from '../../lib/stepup.js';
import { MSG, setStatus, finalFare, settleTrip } from './holds.js';
import { issueReceipt } from './receipts.js';
import { availableCents, payoutBlock } from './earnings.js';
import { onTripRefunded } from '../rewards/service.js';
import type { ChargeResult } from '../../providers/payments.js';

export interface Claim { key: string; userId: string | null; tripId?: string | null; pmId?: string | null; purpose: string; gateway: string; cents: number; holdId?: string | null; bookingId?: string | null }

/**
 * Each payment reaches the gateway once. Before any gateway call the intent is written 'pending' under its idempotency
 * key (unique), and only the request that wrote it (mine) sends it; any other request gets that intent back, finished or
 * still with its sender. An intent whose sender got a network error, or went quiet for 10 minutes (crashed), may be
 * taken over by one request and sent again with the same key, which the gateway answers with the first result.
 */
export async function claimIntent(q: Q, i: Claim): Promise<{ intent: any; mine: boolean }> {
  const ins = await one(q, `INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, amount_cents, idempotency_key, hold_id, getaway_booking_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
    [i.tripId ?? null, i.userId, i.pmId ?? null, i.purpose, i.gateway, i.cents, i.key, i.holdId ?? null, i.bookingId ?? null]);
  if (ins) return { intent: ins, mine: true };
  const back = await one(q, `UPDATE payment_intents SET failure_reason = NULL, updated_at = now() WHERE idempotency_key = $1 AND status = 'pending'
    AND (failure_reason = 'gateway_error' OR updated_at < now() - interval '10 minutes') RETURNING *`, [i.key]);
  if (back) return { intent: back, mine: true };
  return { intent: await one(q, 'SELECT * FROM payment_intents WHERE idempotency_key = $1', [i.key]), mine: false };
}

/**
 * The next attempt of a payment that may be tried again after a decline (a tip, an owed balance). Call inside tx() under
 * that payment's lock. Returns the attempt that went through (done), or a claimed 'pending' attempt (intent); neither
 * means an attempt is still with its sender.
 */
async function nextAttempt(c: Q, key: (n: number) => string, i: Omit<Claim, 'key'>): Promise<{ done?: any; intent?: any }> {
  const prior = await many(c, `SELECT * FROM payment_intents WHERE trip_id = $1 AND purpose = $2 ORDER BY created_at`, [i.tripId, i.purpose]);
  const done = prior.find((p) => p.status !== 'failed' && p.status !== 'pending');
  if (done) return { done };
  const open = prior.find((p) => p.status === 'pending');
  const r = await claimIntent(c, { ...i, key: open ? open.idempotency_key : key(prior.length) });
  return r.mine ? { intent: r.intent } : {};
}

/**
 * The attempts so far of a payment whose attempts are keyed base, base:2, base:3... (a lost-item delivery fee, a
 * cancellation fee without a card hold, a holiday share, a split share). Each is found by its unique key. Returns the one
 * that went through (done), the one still waiting for the bank (open), and the key the next attempt gets.
 */
export async function attemptState(q: Q, base: string): Promise<{ done?: any; open?: any; nextKey: string }> {
  const prior: any[] = [];
  for (;;) {
    const p = await one(q, 'SELECT * FROM payment_intents WHERE idempotency_key = $1', [prior.length ? `${base}:${prior.length + 1}` : base]);
    if (!p) break;
    prior.push(p);
  }
  return { done: prior.find((p) => p.status !== 'failed' && p.status !== 'pending'), open: prior.find((p) => p.status === 'pending'),
    nextKey: prior.length ? `${base}:${prior.length + 1}` : base };
}

/**
 * The next card attempt of such a payment. Call inside tx() while holding the lock of what is being paid. Returns the
 * attempt that went through (done), or a claimed 'pending' attempt to send (intent). Neither means an attempt is still
 * with its sender, or was started by another payer: only a request that `mayResend` accepts sends an open attempt again.
 * After a decline the next attempt gets a new key, so the bank never answers it with the earlier decline.
 */
export async function claimAttempt(c: Q, base: string, i: Omit<Claim, 'key'>, mayResend: (open: any) => boolean): Promise<{ done?: any; intent?: any }> {
  const s = await attemptState(c, base);
  if (s.done) return { done: s.done };
  if (s.open && !mayResend(s.open)) return {};
  const r = await claimIntent(c, { ...i, key: s.open?.idempotency_key ?? s.nextKey });
  return r.mine ? { intent: r.intent } : {};
}

/** Send a claimed intent to the gateway. A network error leaves it 'pending' (outcome unknown, marked gateway_error) and returns null. */
export async function sendIntent(ctx: Ctx, pi: any, token: string, reference: string): Promise<ChargeResult | null> {
  try {
    return await ctx.gateway.charge({ amountCents: Number(pi.amount_cents), token, reference, idempotencyKey: pi.idempotency_key });
  } catch (e) {
    ctx.log.error({ err: (e as Error).message, intent: pi.id }, 'gateway charge call failed');
    await ctx.db.query(`UPDATE payment_intents SET failure_reason = 'gateway_error' WHERE id = $1 AND status = 'pending'`, [pi.id]);
    return null;
  }
}
export const unconfirmed = () => new AppError(502, 'payment_unconfirmed', 'We could not get an answer from the bank. Try again in a minute: the same payment is never taken twice.');
export const inProgress = () => conflict('payment_in_progress', 'This payment is already being processed. Check again in a moment.');
/** The card a claimed intent was made with (a request that takes over an intent sends it with the same card). */
export const cardOf = (q: Q, pi: any) => one(q, 'SELECT * FROM payment_methods WHERE id = $1', [pi.payment_method_id]);

/**
 * Company credit limit, checked when an employee books: what the company already owes FUO, plus its trips still under way,
 * plus this trip must stay within credit_limit_cents (0 means no credit). The company row is locked for the booking's
 * transaction, so two employees booking at the same moment cannot both pass the limit.
 */
export async function checkCompanyCredit(c: Q, orgId: string, cents: number) {
  const o = await one(c, 'SELECT credit_limit_cents FROM organisations WHERE id = $1 FOR UPDATE', [orgId]);
  if (!o) throw notFound('Company account');
  const owes = await balance(c, `corporate_receivable:${orgId}`);
  const open = Number((await one(c, `SELECT coalesce(sum(fare_cents + waiting_fee_cents + toll_cents - discount_cents), 0)::bigint AS s FROM trips
    WHERE org_id = $1 AND status IN ('pending_provider','scheduled','requested','offered','accepted','arrived','in_progress')`, [orgId]))!.s);
  if (owes + open + cents > Number(o.credit_limit_cents))
    throw badRequest('credit_limit', 'This trip would take your company account past its credit limit. Ask your company’s FUO administrator, or pay for this trip yourself.');
}

export async function defaultMethod(q: Q, userId: string) {
  return one(q, `SELECT * FROM payment_methods WHERE user_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at DESC LIMIT 1`, [userId]);
}

export async function walletBalance(q: Q, userId: string) {
  return owed(q, `rider_wallet:${userId}`);
}

/** Build the receipt shown to the rider and stored on the invoice. Every deduction is visible. */
export function receipt(trip: any, extra: { method: string }) {
  // Extra trip time is part of the fare; tolls go 100% to the driver, like waiting time and tips.
  const toll = Number(trip.toll_cents ?? 0), fare = trip.fare_cents + Number(trip.duration_cents ?? 0);
  const s = splitFare(fare, trip.platform_fee_bps, trip.waiting_fee_cents + toll + trip.tip_cents);
  return {
    tripRef: trip.ref, rideClass: trip.ride_class, from: trip.pickup_address, to: trip.dropoff_address,
    distanceKm: +(trip.distance_m / 1000).toFixed(1), paidWith: extra.method,
    fareCents: trip.fare_cents, durationCents: fare - trip.fare_cents, waitingFeeCents: trip.waiting_fee_cents, tollCents: toll, tipCents: trip.tip_cents,
    discountCents: trip.discount_cents ?? 0, promoCode: trip.promo_code ?? null,
    totalCents: fare + trip.waiting_fee_cents + toll + trip.tip_cents - (trip.discount_cents ?? 0),
    breakdown: {
      platformFeeBps: trip.platform_fee_bps,
      platformFeeCents: s.platformFee,
      driverFareShareCents: s.driverFromFare,
      driverExtrasCents: s.extrasToDriver,
      driverTotalCents: s.driverTotal,
      note: `FUO keeps ${trip.platform_fee_bps / 100}% of the fare (${rands(s.platformFee)}). The driver gets ${rands(s.driverTotal)}, including 100% of tips, tolls and waiting fees. Card fees are paid by FUO. There are no other deductions.${trip.discount_cents ? ` Your ${rands(trip.discount_cents)} promo discount is paid by FUO, not the driver.` : ''}${Number(trip.reward_cents ?? 0) ? ` Your ${rands(Number(trip.reward_cents))} reward credit is paid by FUO, not the driver.` : ''}`,
    },
  };
}

/** Fare part (fare + extra time, 20% to FUO) and extras (waiting time + tolls, 100% to the driver) of a trip payment. */
type Parts = { fareCents: number; extrasCents: number };
const PAID = ['payment_successful', 'partially_refunded', 'fully_refunded', 'refund_pending', 'disputed', 'chargeback'];

/** Charge a completed trip. Idempotent: calling twice charges once. */
export async function chargeTrip(ctx: Ctx, tripId: string, keyOverride?: string) {
  let trip = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (!trip) throw notFound('Trip');
  if (trip.status !== 'completed') throw badRequest('not_completed', 'Only completed trips are charged');
  // A trip with a hold is paid from that hold (settleTrip and its retry job): charging the card here too would take the fare twice.
  // So is a trip with Founding Riders reward credit set aside (settleTrip uses the credit first).
  if (Number(trip.reward_reserved_cents) > 0
    || await one(ctx.db, `SELECT 1 FROM payment_holds WHERE trip_id = $1 AND split_id IS NULL AND status IN ('authorised','capture_pending','captured','expired')`, [tripId])) {
    const s = await settleTrip(ctx, tripId);
    if (PAID.includes(s.status)) return { status: 'succeeded', duplicate: true };
    return s.status === 'capture_pending' ? { status: 'pending', reason: 'capture_pending' } : { status: 'failed', reason: s.status };
  }
  // Tolls and extra time are paid like the fare (the company is billed for them too); tolls go 100% to the driver.
  const f = await finalFare(ctx.db, trip);
  if (trip.final_cents == null) {
    await ctx.db.query('UPDATE trips SET final_cents = $2, duration_cents = $3 WHERE id = $1 AND final_cents IS NULL', [trip.id, f.totalCents, f.durationCents]);
    trip = { ...trip, final_cents: f.totalCents, duration_cents: f.durationCents };
  }
  const parts: Parts = { fareCents: f.fareCents + f.durationCents, extrasCents: f.waitingFeeCents + f.tollCents };
  const amount = parts.fareCents + parts.extrasCents;
  // A payment of this trip still waiting for the bank's answer is sent again under its own key, never under a second one.
  // (Split shares are also trip payments, under split: keys: those belong to the friend who pays them.)
  const open = await one(ctx.db, `SELECT idempotency_key FROM payment_intents WHERE trip_id = $1 AND purpose = 'trip' AND status = 'pending' AND idempotency_key LIKE 'trip:%' ORDER BY created_at LIMIT 1`, [tripId]);
  const key = open?.idempotency_key ?? keyOverride ?? `trip:${trip.id}`;   // a new key when the rider pays again after a failed payment
  // Split fare: the booker pays their own share now; the rest is requested from the others.
  const bookerShare = await tx(ctx.db, (c) => finaliseShares(c, trip, amount));
  const split = bookerShare === null ? undefined : { tripId: trip.id, othersCents: amount - bookerShare };
  const res = await chargeTripInner(ctx, trip, amount, parts, key, split);
  if (split && res.status === 'succeeded' && !(res as any).duplicate) await sendRequests(ctx, trip.id);
  return res;
}

async function chargeTripInner(ctx: Ctx, trip: any, amount: number, parts: Parts, key: string, split?: { tripId: string; othersCents: number }) {
  const due = amount - (split?.othersCents ?? 0) - (trip.discount_cents ?? 0);

  // Corporate and wallet: no network call, one transaction.
  if (trip.org_id || !trip.payment_method_id) {
    const pm = trip.payment_method_id ? await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1', [trip.payment_method_id]) : null;
    const source: FundingSource = trip.org_id ? { kind: 'corporate', orgId: trip.org_id } : { kind: 'wallet', riderId: trip.rider_id };
    if (pm && pm.kind === 'card') return chargeCard(ctx, trip, pm, due, parts, key, split);
    return tx(ctx.db, async (c) => {
      await lockScope(c, `pay:${key}`);
      if (source.kind === 'wallet') await lockWallet(c, trip.rider_id);
      const ex = await one(c, 'SELECT * FROM payment_intents WHERE idempotency_key = $1', [key]);
      if (ex) return { status: ex.status, intentId: ex.id, duplicate: true };
      if (source.kind === 'wallet' && (await walletBalance(c, trip.rider_id)) < due) {
        const pi = await one(c, `INSERT INTO payment_intents (trip_id, user_id, purpose, gateway, amount_cents, status, idempotency_key, failure_reason)
          VALUES ($1,$2,'trip','wallet',$3,'failed',$4,'insufficient_wallet_balance') RETURNING id`, [trip.id, trip.rider_id, due, key]);
        return { status: 'failed', intentId: pi!.id, reason: 'insufficient_wallet_balance' };
      }
      const pi = await one(c, `INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, amount_cents, status, idempotency_key)
        VALUES ($1,$2,$3,'trip',$4,$5,'succeeded',$6) RETURNING id`, [trip.id, trip.rider_id, pm?.id ?? null, source.kind, due, key]);
      await post(c, { kind: 'trip_payment', refType: 'trip', refId: trip.id, idempotencyKey: key,
        lines: tripPaymentLines({ fareCents: parts.fareCents, waitingFeeCents: parts.extrasCents, platformFeeBps: trip.platform_fee_bps, driverId: trip.driver_id, source, split, discountCents: trip.discount_cents ?? 0 }) });
      await onTripPaid(c, trip);
      await c.query('INSERT INTO invoices (trip_id, rider_id, data) VALUES ($1,$2,$3) ON CONFLICT (trip_id) DO NOTHING',
        [trip.id, trip.rider_id, receipt(trip, { method: source.kind === 'corporate' ? 'Company account' : 'FUO Wallet' })]);
      return { status: 'succeeded', intentId: pi!.id };
    });
  }
  const pm = await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1', [trip.payment_method_id]);
  return chargeCard(ctx, trip, pm, due, parts, key, split);
}

async function chargeCard(ctx: Ctx, trip: any, pm: any, amount: number, parts: Parts, key: string, split?: { tripId: string; othersCents: number }) {
  const { intent: pi, mine } = await claimIntent(ctx.db, { key, userId: trip.rider_id, tripId: trip.id, pmId: pm.id, purpose: 'trip', gateway: ctx.gateway.name, cents: amount });
  if (!mine) return { status: pi.status, intentId: pi.id, duplicate: true };
  const card = pi.payment_method_id === pm.id ? pm : (await cardOf(ctx.db, pi)) ?? pm;
  const r = await sendIntent(ctx, pi, card.token, trip.ref);
  if (!r) return { status: 'pending', intentId: pi.id };
  return tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [pi.id]);
    if (cur.status !== 'pending') return { status: cur.status, intentId: cur.id, duplicate: true };
    if (r.status === 'failed') {
      await c.query(`UPDATE payment_intents SET status = 'failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.failureReason ?? 'declined']);
      await audit(c, 'system', 'payment.failed', 'trip', trip.id, { reason: r.failureReason });
      return { status: 'failed', intentId: cur.id, reason: r.failureReason };
    }
    await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.feeCents]);
    await post(c, { kind: 'trip_payment', refType: 'trip', refId: trip.id, idempotencyKey: cur.idempotency_key,
      lines: tripPaymentLines({ fareCents: parts.fareCents, waitingFeeCents: parts.extrasCents, platformFeeBps: trip.platform_fee_bps, driverId: trip.driver_id,
        source: { kind: 'card', gatewayFeeCents: r.feeCents }, split, discountCents: trip.discount_cents ?? 0 }) });
    await onTripPaid(c, trip);
    await c.query('INSERT INTO invoices (trip_id, rider_id, data) VALUES ($1,$2,$3) ON CONFLICT (trip_id) DO NOTHING',
      [trip.id, trip.rider_id, receipt(trip, { method: `${card.brand ?? 'Card'} •••• ${card.last4 ?? ''}` })]);
    return { status: 'succeeded', intentId: cur.id };
  });
}

/** Book a paid tip: 100% to the driver, the card fee paid by FUO. Runs inside the payment's transaction. */
async function bookTip(c: Q, trip: any, userId: string, cents: number, key: string, card: { feeCents: number } | null) {
  const fee = card?.feeCents ?? 0;
  const lines = [
    { account: card ? 'gateway_clearing' : `rider_wallet:${userId}`, cents },
    { account: `driver_payable:${trip.driver_id}`, cents: -cents },       // 100% of the tip to the driver
    ...(fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : []),
  ];
  const j = await post(c, { kind: 'tip', refType: 'trip', refId: trip.id, idempotencyKey: key, lines });
  await c.query('INSERT INTO tips (trip_id, rider_id, driver_id, amount_cents, journal_id) VALUES ($1,$2,$3,$4,$5)', [trip.id, userId, trip.driver_id, cents, j.journalId]);
  await c.query('UPDATE trips SET tip_cents = $2 WHERE id = $1', [trip.id, cents]);
  await c.query(`UPDATE invoices SET data = jsonb_set(jsonb_set(data, '{tipCents}', to_jsonb($2::bigint)), '{totalCents}', to_jsonb((data->>'totalCents')::bigint + $2)) WHERE trip_id = $1`, [trip.id, cents]);
}

export async function tip(ctx: Ctx, user: AuthUser, tripId: string, cents: number) {
  const trip = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (!trip) throw notFound('Trip');
  if (trip.rider_id !== user.id) throw forbidden();
  if (trip.status !== 'completed') throw badRequest('not_completed', 'You can tip after the trip');
  if (cents < 500 || cents > 100000) throw badRequest('tip_range', 'Tips are R5 to R1,000');
  const pm = await defaultMethod(ctx.db, user.id);
  const tipped = () => conflict('already_tipped', 'You already tipped on this trip');
  // One tip per trip: a second tap waits for this lock, then finds the first tap's tip (or its card payment still in flight).
  const claim = await tx(ctx.db, async (c) => {
    await lockScope(c, `tip:${trip.id}`);
    if (await one(c, 'SELECT 1 FROM tips WHERE trip_id = $1', [trip.id])) throw tipped();
    if (pm?.kind === 'card') {
      const a = await nextAttempt(c, (n) => (n ? `tip:${trip.id}:${n + 1}` : `tip:${trip.id}`), { userId: user.id, tripId: trip.id, pmId: pm.id, purpose: 'tip', gateway: ctx.gateway.name, cents });
      if (a.done) throw tipped();
      if (!a.intent) throw inProgress();
      return a.intent;
    }
    // FUO Wallet: no network call, so the whole tip is this one transaction (the wallet lock stops two tips spending the same money).
    if (await one(c, `SELECT 1 FROM payment_intents WHERE trip_id = $1 AND purpose = 'tip' AND status = 'pending'`, [trip.id])) throw inProgress();
    await lockWallet(c, user.id);
    if ((await walletBalance(c, user.id)) < cents) throw badRequest('insufficient_wallet_balance', 'Top up your wallet first');
    await bookTip(c, trip, user.id, cents, `tip:${trip.id}`, null);
    return null;
  });
  let paid = cents;
  if (claim) {
    const card = claim.payment_method_id === pm.id ? pm : (await cardOf(ctx.db, claim)) ?? pm;
    const r = await sendIntent(ctx, claim, card.token, `${trip.ref}-tip`);
    if (!r) throw unconfirmed();
    paid = Number(claim.amount_cents);
    const ok = await tx(ctx.db, async (c) => {
      const cur = await one(c, 'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [claim.id]);
      if (cur.status !== 'pending') return cur.status === 'succeeded';
      if (r.status !== 'succeeded') {
        await c.query(`UPDATE payment_intents SET status = 'failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.failureReason ?? 'declined']);
        return false;
      }
      await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.feeCents]);
      await bookTip(c, trip, user.id, paid, cur.idempotency_key, { feeCents: r.feeCents });
      return true;
    });
    if (!ok) throw badRequest('payment_failed', r.failureReason ?? 'Card declined');
  }
  await ctx.publish(ch.user(trip.driver_id), { type: 'tip', tripId: trip.id, cents: paid });
  return { tipCents: paid, toDriverCents: paid };
}

export async function topUp(ctx: Ctx, user: AuthUser, cents: number, idempotencyKey: string) {
  if (cents < 2000 || cents > 500000) throw badRequest('topup_range', 'Top-ups are R20 to R5,000');
  const pm = await one(ctx.db, `SELECT * FROM payment_methods WHERE user_id = $1 AND kind = 'card' AND deleted_at IS NULL ORDER BY is_default DESC LIMIT 1`, [user.id]);
  if (!pm) throw badRequest('no_card', 'Add a card first');
  const key = `topup:${user.id}:${idempotencyKey}`;
  // The same key twice (a retry, a double tap): only the first request charges the card; the other gets its result.
  const { intent: pi, mine } = await claimIntent(ctx.db, { key, userId: user.id, pmId: pm.id, purpose: 'wallet_topup', gateway: ctx.gateway.name, cents });
  if (!mine) {
    if (pi.status === 'pending') throw inProgress();
    if (pi.status === 'failed') throw badRequest('payment_failed', pi.failure_reason ?? 'Card declined');
    return { status: pi.status, balanceCents: await walletBalance(ctx.db, user.id), duplicate: true };
  }
  const card = pi.payment_method_id === pm.id ? pm : (await cardOf(ctx.db, pi)) ?? pm;
  const r = await sendIntent(ctx, pi, card.token, `topup-${idempotencyKey}`);
  if (!r) throw unconfirmed();
  const amount = Number(pi.amount_cents);
  const out = await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [pi.id]);
    if (cur.status !== 'pending') return { status: cur.status, balanceCents: await walletBalance(c, user.id), duplicate: true };
    if (r.status !== 'succeeded') {
      await c.query(`UPDATE payment_intents SET status = 'failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.failureReason ?? 'declined']);
      return null;
    }
    await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.feeCents]);
    await post(c, { kind: 'wallet_topup', refType: 'user', refId: user.id, idempotencyKey: key, lines: [
      { account: 'gateway_clearing', cents: amount }, { account: `rider_wallet:${user.id}`, cents: -amount },
      ...(r.feeCents ? [{ account: 'gateway_fees', cents: r.feeCents }, { account: 'gateway_clearing', cents: -r.feeCents }] : []),
    ] });
    return { status: 'succeeded', balanceCents: await walletBalance(c, user.id) };
  });
  if (!out) throw badRequest('payment_failed', r.failureReason ?? 'Card declined');
  return out;
}

/** Refund part or all of a trip payment. The fare refund is shared by FUO and the driver in the same 20/80 proportion. */
/**
 * Refund all or part of a payment. Steps: refund row 'pending' (committed) -> gateway refund with the
 * refund's id as idempotency key -> finishRefund (ledger, statuses, refund receipt, notice to the rider).
 * When the gateway answers 'pending' the trip shows refund_pending until the gateway webhook confirms it.
 * Refunds above the refund_step_up_cents setting need a fresh step-up code (x-fuo-step-up header).
 */
export async function refund(ctx: Ctx, admin: AuthUser, intentId: string, cents: number, reason: string, stepUpToken?: string | string[]) {
  const limit = Number(await getSetting(ctx.db, 'refund_step_up_cents', 100000));
  const { pi, rf } = await tx(ctx.db, async (c) => {
    // One refund of a payment at a time: a second one waits here, then counts the first in what is already refunded.
    const pi = await one(c, 'SELECT p.* FROM payment_intents p WHERE p.id = $1 FOR UPDATE', [intentId]);
    if (!pi) throw notFound('Payment');
    if (!['succeeded', 'partially_refunded', 'refund_pending'].includes(pi.status)) throw badRequest('not_refundable', 'Only successful payments can be refunded');
    const already = Number((await one(c, `SELECT coalesce(sum(amount_cents),0) AS s FROM refunds WHERE payment_intent_id = $1 AND status IN ('succeeded','pending')`, [intentId]))!.s);
    if (cents < 1 || already + cents > Number(pi.amount_cents)) throw badRequest('refund_too_large', `At most ${rands(Number(pi.amount_cents) - already)} can still be refunded`);
    // A top-up refund goes back to the card, so that money must still be in the wallet; it leaves the wallet now.
    if (pi.purpose === 'wallet_topup') {
      await lockWallet(c, pi.user_id);
      const left = await walletBalance(c, pi.user_id);
      if (left < cents) throw badRequest('wallet_spent', `Only ${rands(left)} of this top-up is still in the FUO Wallet. Refund at most that.`);
    }
    // The limit counts this admin's refunds of the last 24 hours, so a large refund cannot be split into small ones.
    const stepUp = await stepUpForTotal(ctx, c, admin, { action: 'refund', kind: 'payment.refund_requested', cents, limit, token: stepUpToken });
    const rf = await one(c, `INSERT INTO refunds (payment_intent_id, amount_cents, reason, status, created_by, step_up) VALUES ($1,$2,$3,'pending',$4,$5) RETURNING id`,
      [intentId, cents, reason, admin.id, stepUp]);
    if (pi.purpose === 'wallet_topup') await post(c, { kind: 'refund_reserve', refType: 'refund', refId: rf!.id, idempotencyKey: `refund-reserve:${rf!.id}`, lines: [
      { account: `rider_wallet:${pi.user_id}`, cents }, { account: `wallet_hold:${pi.user_id}`, cents: -cents }] });
    await audit(c, admin, 'payment.refund_requested', 'payment_intent', intentId, { cents, reason, refundId: rf!.id, stepUp });
    return { pi, rf: rf! };
  });
  if (['wallet', 'corporate'].includes(pi.gateway)) return finishRefund(ctx, rf.id, null);
  let r: { status: 'succeeded' | 'pending' | 'failed'; refundRef: string };
  try {
    r = await ctx.gateway.refund(pi.gateway_ref, cents, `refund:${rf.id}`);
  } catch (e) {
    ctx.log.error({ err: (e as Error).message, refundId: rf.id }, 'gateway refund call failed');
    r = { status: 'pending', refundRef: '' };   // unknown outcome: keep it pending; the webhook or an admin settles it
  }
  if (r.status === 'succeeded') return finishRefund(ctx, rf.id, r.refundRef);
  if (r.status === 'failed') {
    await tx(ctx.db, async (c) => {
      await c.query(`UPDATE refunds SET status = 'failed', gateway_ref = $2 WHERE id = $1`, [rf.id, r.refundRef || null]);
      await releaseRefundReserve(c, rf.id);
    });
    return { status: 'failed', refundId: rf.id };
  }
  await tx(ctx.db, async (c) => {
    await c.query('UPDATE refunds SET gateway_ref = $2 WHERE id = $1', [rf!.id, r.refundRef || null]);
    await c.query(`UPDATE payment_intents SET status = 'refund_pending' WHERE id = $1`, [intentId]);
    if (pi.trip_id) await setStatus(c, pi.trip_id, 'refund_pending', 'admin', { refundId: rf!.id, cents }, pi.hold_id, cents);
  });
  return { status: 'refund_pending', refundId: rf!.id };
}

/** Book a refund the gateway confirmed (or one from the wallet / a corporate invoice). Safe to call twice. */
export async function finishRefund(ctx: Ctx, refundId: string, gatewayRef: string | null) {
  return tx(ctx.db, async (c) => {
    const rf = await one(c, 'SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refundId]);
    if (!rf) throw notFound('Refund');
    const pi = await one(c, `SELECT p.*, t.driver_id, t.org_id, t.fare_cents, t.platform_fee_bps FROM payment_intents p LEFT JOIN trips t ON t.id = p.trip_id WHERE p.id = $1`, [rf.payment_intent_id]);
    if (rf.status === 'succeeded') return { status: 'succeeded', refundId, duplicate: true };
    const cents = Number(rf.amount_cents), total = Number(pi.amount_cents);
    const fare = Number(pi.fare_cents ?? 0);
    let platformPart = pi.driver_id && fare > 0 && pi.purpose === 'trip' ? Math.min(cents, Math.round((cents * splitFare(fare, pi.platform_fee_bps).platformFee) / total)) : cents;
    let driverPart = pi.driver_id ? cents - platformPart : 0;
    // A trip refund is shared in the proportion the trip's money was booked (fare share, waiting time, tolls), counted over
    // every refund of the trip: refunding the main payment, an extra payment or a later "Pay now" never takes FUO's share twice.
    if (pi.driver_id && pi.trip_id && ['trip', 'balance'].includes(pi.purpose)) {
      await lockScope(c, `refund-trip:${pi.trip_id}`);
      const s = await tripShare(c, pi.trip_id, `driver_payable:${pi.driver_id}`);
      if (s.total > 0) {
        const before = Number((await one(c, `SELECT coalesce(sum(rf.amount_cents),0) AS s FROM refunds rf JOIN payment_intents p ON p.id = rf.payment_intent_id
          WHERE p.trip_id = $1 AND p.purpose IN ('trip','balance') AND rf.status = 'succeeded'`, [pi.trip_id]))!.s);
        const share = (x: number) => Math.round((Math.min(x, s.total) * s.driver) / s.total);
        driverPart = Math.max(0, Math.min(cents, share(before + cents) - share(before)));
        platformPart = cents - driverPart;
      }
    }
    const src = pi.gateway === 'wallet' ? `rider_wallet:${pi.user_id}` : pi.gateway === 'corporate' ? `corporate_receivable:${pi.org_id}` : 'gateway_clearing';
    // A top-up refund left the wallet when it was asked for (wallet_hold); now it goes back to the card. FUO and drivers pay nothing.
    const reserved = pi.purpose === 'wallet_topup' && !!(await one(c, 'SELECT 1 FROM ledger_journals WHERE idempotency_key = $1', [`refund-reserve:${refundId}`]));
    if (reserved) { platformPart = 0; driverPart = 0; }
    const j = await post(c, { kind: 'refund', refType: 'refund', refId: refundId, memo: rf.reason, idempotencyKey: `refund:${refundId}`, lines: reserved
      ? [{ account: `wallet_hold:${pi.user_id}`, cents }, { account: src, cents: -cents }]
      : [
        { account: src, cents: -cents },
        { account: 'platform_revenue', cents: platformPart },
        ...(driverPart ? [{ account: `driver_payable:${pi.driver_id}`, cents: driverPart }] : []),
      ] });
    await c.query(`UPDATE refunds SET status = 'succeeded', journal_id = $2, gateway_ref = coalesce($3, gateway_ref) WHERE id = $1`, [refundId, j.journalId, gatewayRef]);
    const done = Number((await one(c, `SELECT coalesce(sum(amount_cents),0) AS s FROM refunds WHERE payment_intent_id = $1 AND status = 'succeeded'`, [pi.id]))!.s);
    const pending = await one(c, `SELECT 1 FROM refunds WHERE payment_intent_id = $1 AND status = 'pending'`, [pi.id]);
    const full = done >= total;
    await c.query('UPDATE payment_intents SET status = $2 WHERE id = $1', [pi.id, pending ? 'refund_pending' : full ? 'refunded' : 'partially_refunded']);
    if (pi.trip_id) {
      await setStatus(c, pi.trip_id, pending ? 'refund_pending' : full ? 'fully_refunded' : 'partially_refunded', 'system', { refundId, cents }, pi.hold_id, cents);
      // Founding Riders: a trip the rider no longer paid the minimum for themselves stops counting towards the reward.
      if (['trip', 'balance'].includes(pi.purpose)) await onTripRefunded(c, pi.trip_id);
      const rc = await issueReceipt(c, pi.trip_id, 'refund', refundId);
      const toCard = src === 'gateway_clearing';
      await notify(c, pi.user_id, { title: 'Refund processed', template: 'payment.refunded', data: { tripId: pi.trip_id, refundId, receipt: rc?.number },
        body: `We have refunded ${rands(cents)} ${toCard ? 'to your payment method' : pi.gateway === 'corporate' ? 'to your company account' : 'to your FUO Wallet'}. Your refund receipt is ready.${toCard ? ' ' + MSG.bankTimes : ''}` });
    }
    await audit(c, 'system', 'payment.refunded', 'payment_intent', pi.id, { cents, refundId, platformPart, driverPart });
    return { status: 'succeeded', refundId, platformPartCents: platformPart, driverPartCents: driverPart };
  });
}

/** What a trip's riders pay in total and the driver's part of it, from the trip's trip_payment journal. */
async function tripShare(c: Q, tripId: string, driverAccount: string) {
  const r = await one(c, `SELECT coalesce(sum(-e.amount_cents) FILTER (WHERE a.code = $2), 0)::bigint AS driver,
      coalesce(sum(-e.amount_cents) FILTER (WHERE a.code = 'platform_revenue'), 0)::bigint AS fuo,
      coalesce(sum(e.amount_cents) FILTER (WHERE a.code = 'promotions'), 0)::bigint AS promo
    FROM ledger_journals j JOIN ledger_entries e ON e.journal_id = j.id JOIN ledger_accounts a ON a.id = e.account_id
    WHERE j.kind = 'trip_payment' AND j.ref_id = $1`, [tripId, driverAccount]);
  return { driver: Number(r.driver), total: Number(r.driver) + Number(r.fuo) - Number(r.promo) };
}

/** A top-up refund that did not go through: the money set aside for it goes back into the wallet. */
export async function releaseRefundReserve(c: Q, refundId: string) {
  if (!(await one(c, 'SELECT 1 FROM ledger_journals WHERE idempotency_key = $1', [`refund-reserve:${refundId}`]))) return;
  const rf = await one(c, 'SELECT rf.amount_cents, p.user_id FROM refunds rf JOIN payment_intents p ON p.id = rf.payment_intent_id WHERE rf.id = $1', [refundId]);
  await post(c, { kind: 'refund_release', refType: 'refund', refId: refundId, idempotencyKey: `refund-release:${refundId}`, lines: [
    { account: `wallet_hold:${rf.user_id}`, cents: Number(rf.amount_cents) }, { account: `rider_wallet:${rf.user_id}`, cents: -Number(rf.amount_cents) }] });
}

/** Weekly payout run: every driver owed at least the minimum gets a payout row (bank transfer is outstanding work). */
export async function createPayouts(ctx: Ctx, admin: AuthUser, minCents = 10000, stepUpToken?: string | string[]) {
  return tx(ctx.db, async (c) => {
    // One payout run at a time on every API copy: a second run waits here, then finds the first run's payouts and skips those drivers.
    await lockScope(c, 'payout-run');
    // Only AVAILABLE earnings are paid: past the clearing period and not already in a payout.
    const drivers = await many(c, `SELECT DISTINCT a.owner_id FROM ledger_accounts a WHERE a.code LIKE 'driver_payable:%' AND a.owner_id IS NOT NULL`);
    const due: { owner_id: string; cents: number }[] = [];
    for (const d of drivers) {
      if (await one(c, `SELECT 1 FROM payouts WHERE driver_id = $1 AND status IN ('pending','processing')`, [d.owner_id])) continue;
      const a = await availableCents(c, d.owner_id);
      if (a.available >= minCents) due.push({ owner_id: d.owner_id, cents: a.available });
    }
    const total = due.reduce((s, d) => s + d.cents, 0);
    if (total > Number(await getSetting(c, 'payout_step_up_cents', 500000))) await requireStepUp(ctx, admin, 'payout', stepUpToken);
    const out = [];
    for (const r of due) out.push(await one(c, `INSERT INTO payouts (driver_id, amount_cents, period_end) VALUES ($1,$2,now()) RETURNING *`, [r.owner_id, r.cents]));
    await audit(c, admin, 'payouts.created', 'payouts', undefined, { count: out.length, totalCents: total });
    return out;
  });
}

export async function markPayoutPaid(ctx: Ctx, admin: AuthUser, payoutId: string, providerRef: string) {
  return tx(ctx.db, async (c) => {
    const p = await one(c, 'SELECT * FROM payouts WHERE id = $1 FOR UPDATE', [payoutId]);
    if (!p) throw notFound('Payout');
    if (p.status === 'paid') return p;
    const block = await payoutBlock(c, p.driver_id);
    if (block) throw badRequest(block, block === 'bank_not_verified' ? 'Verify the driver’s bank account before paying out' : block === 'no_bank_details' ? 'The driver has no bank details' : 'The driver is not approved');
    const j = await post(c, { kind: 'payout', refType: 'payout', refId: p.id, idempotencyKey: `payout:${p.id}`, lines: [
      { account: `driver_payable:${p.driver_id}`, cents: p.amount_cents }, { account: 'bank', cents: -p.amount_cents },
    ] });
    const r = await one(c, `UPDATE payouts SET status = 'paid', provider_ref = $2, journal_id = $3, paid_at = now() WHERE id = $1 RETURNING *`, [p.id, providerRef, j.journalId]);
    await audit(c, admin, 'payout.paid', 'payout', p.id, { cents: p.amount_cents, providerRef });
    return r;
  });
}

export async function financeSummary(q: Q) {
  const b = await many(q, `SELECT split_part(code, ':', 1) AS acct, sum(balance_cents)::bigint AS cents FROM ledger_balances GROUP BY 1`);
  const m = Object.fromEntries(b.map((r) => [r.acct, Number(r.cents)]));
  return {
    platformRevenueCents: -(m.platform_revenue ?? 0),
    gatewayFeesCents: m.gateway_fees ?? 0,
    owedToDriversCents: -(m.driver_payable ?? 0),
    riderWalletsCents: -(m.rider_wallet ?? 0),
    corporateReceivableCents: m.corporate_receivable ?? 0,
    gatewayClearingCents: m.gateway_clearing ?? 0,
    promotionsCents: m.promotions ?? 0,
    ledgerBalanced: (Object.values(m) as number[]).reduce((s, v) => s + v, 0) === 0,
  };
}

/**
 * Charge the rider an amount owed to a driver: delivering a lost item, or a cancellation fee on a trip without a card hold
 * (tripId given). FUO keeps platformFeeBps of it. Card first, wallet if there is no card.
 * Like every card payment, the attempt is written down before the bank is called, under this payment's lock: a double tap
 * or a retry charges once. An attempt after a decline gets the next key (key, key:2, ...).
 */
export async function chargeRiderForDriver(ctx: Ctx, riderId: string, driverId: string, cents: number, key: string, reference: string, kind: string, platformFeeBps = 0, tripId: string | null = null) {
  const purpose = kind === 'lost_item_delivery' ? 'lost_item' : 'cancellation_fee';
  const book = (c: Q, pi: any, fee: number) => {
    const amount = Number(pi.amount_cents), fuo = Math.round((amount * platformFeeBps) / 10000);
    return post(c, { kind, refType: 'user', refId: riderId, idempotencyKey: pi.idempotency_key, lines: [
      { account: pi.gateway === 'wallet' ? `rider_wallet:${riderId}` : 'gateway_clearing', cents: amount },
      { account: `driver_payable:${driverId}`, cents: -(amount - fuo) },
      ...(fuo ? [{ account: 'platform_revenue', cents: -fuo }] : []),
      ...(fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : []),
    ] });
  };
  const pm = await defaultMethod(ctx.db, riderId);
  const lock = (c: Q) => lockScope(c, `charge:${key}`);
  const claim = await tx(ctx.db, async (c) => {
    await lock(c);
    // Paid already: by an earlier attempt, or before attempts were written down (one journal under the first key).
    if (await one(c, 'SELECT 1 FROM ledger_journals WHERE idempotency_key = $1', [key])) return 'paid';
    if (pm?.kind === 'card') {
      const a = await claimAttempt(c, key, { userId: riderId, tripId, pmId: pm.id, purpose, gateway: ctx.gateway.name, cents }, () => true);
      if (a.done) return 'paid';
      if (!a.intent) throw inProgress();
      return a.intent;
    }
    const s = await attemptState(c, key);
    if (s.done) return 'paid';
    if (s.open) throw inProgress();
    // FUO Wallet: no network call, so the whole payment is this one transaction.
    await lockWallet(c, riderId);
    if ((await walletBalance(c, riderId)) < cents) throw badRequest('insufficient_wallet_balance', 'Add a card or top up your wallet');
    const pi = await one(c, `INSERT INTO payment_intents (trip_id, user_id, purpose, gateway, amount_cents, status, idempotency_key)
      VALUES ($1,$2,$3,'wallet',$4,'succeeded',$5) RETURNING *`, [tripId, riderId, purpose, cents, s.nextKey]);
    await book(c, pi, 0);
    return 'wallet';
  });
  if (claim === 'paid') return { status: 'succeeded', duplicate: true };
  if (claim === 'wallet') return { status: 'succeeded', source: 'wallet' };
  const card = claim.payment_method_id === pm.id ? pm : (await cardOf(ctx.db, claim)) ?? pm;
  const r = await sendIntent(ctx, claim, card.token, reference);
  if (!r) throw unconfirmed();
  const ok = await tx(ctx.db, async (c) => {
    await lock(c);
    const cur = await one(c, 'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [claim.id]);
    if (cur.status !== 'pending') return cur.status !== 'failed';
    if (r.status !== 'succeeded') {
      await c.query(`UPDATE payment_intents SET status = 'failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.failureReason ?? 'declined']);
      return false;
    }
    await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.feeCents]);
    await book(c, cur, r.feeCents);
    return true;
  });
  if (!ok) throw badRequest('payment_failed', r.failureReason ?? 'Card declined');
  return { status: 'succeeded', source: 'card' };
}
