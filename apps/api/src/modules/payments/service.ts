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
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { splitFare, rands } from '../../lib/money.js';
import { post, owed, tripPaymentLines, FundingSource } from './ledger.js';
import { audit } from '../../lib/audit.js';
import { finaliseShares, sendRequests } from './splits.js';
import { onTripPaid } from './promos.js';
import { getSetting } from '../../lib/settings.js';
import { notify } from '../../lib/notify.js';
import { requireStepUp } from '../../lib/stepup.js';
import { MSG, setStatus } from './holds.js';
import { issueReceipt } from './receipts.js';
import { availableCents, payoutBlock } from './earnings.js';

export async function defaultMethod(q: Q, userId: string) {
  return one(q, `SELECT * FROM payment_methods WHERE user_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at DESC LIMIT 1`, [userId]);
}

export async function walletBalance(q: Q, userId: string) {
  return owed(q, `rider_wallet:${userId}`);
}

/** Build the receipt shown to the rider and stored on the invoice. Every deduction is visible. */
export function receipt(trip: any, extra: { method: string }) {
  const s = splitFare(trip.fare_cents, trip.platform_fee_bps, trip.waiting_fee_cents + trip.tip_cents);
  return {
    tripRef: trip.ref, rideClass: trip.ride_class, from: trip.pickup_address, to: trip.dropoff_address,
    distanceKm: +(trip.distance_m / 1000).toFixed(1), paidWith: extra.method,
    fareCents: trip.fare_cents, waitingFeeCents: trip.waiting_fee_cents, tipCents: trip.tip_cents,
    discountCents: trip.discount_cents ?? 0, promoCode: trip.promo_code ?? null,
    totalCents: trip.fare_cents + trip.waiting_fee_cents + trip.tip_cents - (trip.discount_cents ?? 0),
    breakdown: {
      platformFeeBps: trip.platform_fee_bps,
      platformFeeCents: s.platformFee,
      driverFareShareCents: s.driverFromFare,
      driverExtrasCents: s.extrasToDriver,
      driverTotalCents: s.driverTotal,
      note: `FUO keeps ${trip.platform_fee_bps / 100}% of the fare (${rands(s.platformFee)}). The driver gets ${rands(s.driverTotal)}, including 100% of tips and waiting fees. Card fees are paid by FUO. There are no other deductions.${trip.discount_cents ? ` Your ${rands(trip.discount_cents)} promo discount is paid by FUO, not the driver.` : ''}`,
    },
  };
}

/** Charge a completed trip. Idempotent: calling twice charges once. */
export async function chargeTrip(ctx: Ctx, tripId: string, keyOverride?: string) {
  const trip = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (!trip) throw notFound('Trip');
  if (trip.status !== 'completed') throw badRequest('not_completed', 'Only completed trips are charged');
  const amount = trip.fare_cents + trip.waiting_fee_cents;
  const key = keyOverride ?? `trip:${trip.id}`;   // a new key when the rider pays again after a failed payment
  // Split fare: the booker pays their own share now; the rest is requested from the others.
  const bookerShare = await tx(ctx.db, (c) => finaliseShares(c, trip, amount));
  const split = bookerShare === null ? undefined : { tripId: trip.id, othersCents: amount - bookerShare };
  const res = await chargeTripInner(ctx, trip, amount, key, split);
  if (split && res.status === 'succeeded' && !(res as any).duplicate) await sendRequests(ctx, trip.id);
  return res;
}

async function chargeTripInner(ctx: Ctx, trip: any, amount: number, key: string, split?: { tripId: string; othersCents: number }) {
  const due = amount - (split?.othersCents ?? 0) - (trip.discount_cents ?? 0);

  // Corporate and wallet: no network call, one transaction.
  if (trip.org_id || !trip.payment_method_id) {
    const pm = trip.payment_method_id ? await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1', [trip.payment_method_id]) : null;
    const source: FundingSource = trip.org_id ? { kind: 'corporate', orgId: trip.org_id } : { kind: 'wallet', riderId: trip.rider_id };
    if (pm && pm.kind === 'card') return chargeCard(ctx, trip, pm, due, key, split);
    return tx(ctx.db, async (c) => {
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
        lines: tripPaymentLines({ fareCents: trip.fare_cents, waitingFeeCents: trip.waiting_fee_cents, platformFeeBps: trip.platform_fee_bps, driverId: trip.driver_id, source, split, discountCents: trip.discount_cents ?? 0 }) });
      await onTripPaid(c, trip);
      await c.query('INSERT INTO invoices (trip_id, rider_id, data) VALUES ($1,$2,$3) ON CONFLICT (trip_id) DO NOTHING',
        [trip.id, trip.rider_id, receipt(trip, { method: source.kind === 'corporate' ? 'Company account' : 'FUO Wallet' })]);
      return { status: 'succeeded', intentId: pi!.id };
    });
  }
  const pm = await one(ctx.db, 'SELECT * FROM payment_methods WHERE id = $1', [trip.payment_method_id]);
  return chargeCard(ctx, trip, pm, due, key, split);
}

async function chargeCard(ctx: Ctx, trip: any, pm: any, amount: number, key: string, split?: { tripId: string; othersCents: number }) {
  let pi = await one(ctx.db, 'SELECT * FROM payment_intents WHERE idempotency_key = $1', [key]);
  if (pi && pi.status !== 'pending') return { status: pi.status, intentId: pi.id, duplicate: true };
  if (!pi) pi = await one(ctx.db, `INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, amount_cents, idempotency_key)
    VALUES ($1,$2,$3,'trip',$4,$5,$6) ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now() RETURNING *`,
    [trip.id, trip.rider_id, pm.id, ctx.gateway.name, amount, key]);
  const r = await ctx.gateway.charge({ amountCents: amount, token: pm.token, reference: trip.ref, idempotencyKey: key });
  return tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [pi!.id]);
    if (cur.status !== 'pending') return { status: cur.status, intentId: cur.id, duplicate: true };
    if (r.status === 'failed') {
      await c.query(`UPDATE payment_intents SET status = 'failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.failureReason ?? 'declined']);
      await audit(c, 'system', 'payment.failed', 'trip', trip.id, { reason: r.failureReason });
      return { status: 'failed', intentId: cur.id, reason: r.failureReason };
    }
    await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.feeCents]);
    await post(c, { kind: 'trip_payment', refType: 'trip', refId: trip.id, idempotencyKey: key,
      lines: tripPaymentLines({ fareCents: trip.fare_cents, waitingFeeCents: trip.waiting_fee_cents, platformFeeBps: trip.platform_fee_bps, driverId: trip.driver_id,
        source: { kind: 'card', gatewayFeeCents: r.feeCents }, split, discountCents: trip.discount_cents ?? 0 }) });
    await onTripPaid(c, trip);
    await c.query('INSERT INTO invoices (trip_id, rider_id, data) VALUES ($1,$2,$3) ON CONFLICT (trip_id) DO NOTHING',
      [trip.id, trip.rider_id, receipt(trip, { method: `${pm.brand ?? 'Card'} •••• ${pm.last4 ?? ''}` })]);
    return { status: 'succeeded', intentId: cur.id };
  });
}

export async function tip(ctx: Ctx, user: AuthUser, tripId: string, cents: number) {
  const trip = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (!trip) throw notFound('Trip');
  if (trip.rider_id !== user.id) throw forbidden();
  if (trip.status !== 'completed') throw badRequest('not_completed', 'You can tip after the trip');
  if (cents < 500 || cents > 100000) throw badRequest('tip_range', 'Tips are R5 to R1,000');
  const pm = await defaultMethod(ctx.db, user.id);
  const key = `tip:${trip.id}`;
  if (await one(ctx.db, 'SELECT 1 FROM tips WHERE trip_id = $1', [trip.id])) throw conflict('already_tipped', 'You already tipped on this trip');
  let fee = 0, source = 'wallet';
  if (pm?.kind === 'card') {
    const r = await ctx.gateway.charge({ amountCents: cents, token: pm.token, reference: `${trip.ref}-tip`, idempotencyKey: key });
    if (r.status !== 'succeeded') throw badRequest('payment_failed', r.failureReason ?? 'Card declined');
    fee = r.feeCents; source = 'card';
  } else if ((await walletBalance(ctx.db, user.id)) < cents) throw badRequest('insufficient_wallet_balance', 'Top up your wallet first');
  return tx(ctx.db, async (c) => {
    const lines = [
      { account: source === 'card' ? 'gateway_clearing' : `rider_wallet:${user.id}`, cents },
      { account: `driver_payable:${trip.driver_id}`, cents: -cents },       // 100% of the tip to the driver
      ...(fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : []),
    ];
    const j = await post(c, { kind: 'tip', refType: 'trip', refId: trip.id, idempotencyKey: key, lines });
    await c.query('INSERT INTO tips (trip_id, rider_id, driver_id, amount_cents, journal_id) VALUES ($1,$2,$3,$4,$5)', [trip.id, user.id, trip.driver_id, cents, j.journalId]);
    await c.query('UPDATE trips SET tip_cents = $2 WHERE id = $1', [trip.id, cents]);
    await c.query(`UPDATE invoices SET data = jsonb_set(jsonb_set(data, '{tipCents}', to_jsonb($2::bigint)), '{totalCents}', to_jsonb((data->>'totalCents')::bigint + $2)) WHERE trip_id = $1`, [trip.id, cents]);
    await ctx.publish(ch.user(trip.driver_id), { type: 'tip', tripId: trip.id, cents });
    return { tipCents: cents, toDriverCents: cents };
  });
}

export async function topUp(ctx: Ctx, user: AuthUser, cents: number, idempotencyKey: string) {
  if (cents < 2000 || cents > 500000) throw badRequest('topup_range', 'Top-ups are R20 to R5,000');
  const pm = await one(ctx.db, `SELECT * FROM payment_methods WHERE user_id = $1 AND kind = 'card' AND deleted_at IS NULL ORDER BY is_default DESC LIMIT 1`, [user.id]);
  if (!pm) throw badRequest('no_card', 'Add a card first');
  const key = `topup:${user.id}:${idempotencyKey}`;
  const ex = await one(ctx.db, 'SELECT * FROM payment_intents WHERE idempotency_key = $1', [key]);
  if (ex) return { status: ex.status, balanceCents: await walletBalance(ctx.db, user.id), duplicate: true };
  const r = await ctx.gateway.charge({ amountCents: cents, token: pm.token, reference: `topup-${idempotencyKey}`, idempotencyKey: key });
  return tx(ctx.db, async (c) => {
    await c.query(`INSERT INTO payment_intents (user_id, payment_method_id, purpose, gateway, gateway_ref, amount_cents, gateway_fee_cents, status, idempotency_key, failure_reason)
      VALUES ($1,$2,'wallet_topup',$3,$4,$5,$6,$7,$8,$9)`, [user.id, pm.id, ctx.gateway.name, r.gatewayRef, cents, r.feeCents, r.status, key, r.failureReason ?? null]);
    if (r.status !== 'succeeded') throw badRequest('payment_failed', r.failureReason ?? 'Card declined');
    await post(c, { kind: 'wallet_topup', refType: 'user', refId: user.id, idempotencyKey: key, lines: [
      { account: 'gateway_clearing', cents }, { account: `rider_wallet:${user.id}`, cents: -cents },
      ...(r.feeCents ? [{ account: 'gateway_fees', cents: r.feeCents }, { account: 'gateway_clearing', cents: -r.feeCents }] : []),
    ] });
    return { status: 'succeeded', balanceCents: await walletBalance(c, user.id) };
  });
}

/** Refund part or all of a trip payment. The fare refund is shared by FUO and the driver in the same 20/80 proportion. */
/**
 * Refund all or part of a payment. Steps: refund row 'pending' (committed) -> gateway refund with the
 * refund's id as idempotency key -> finishRefund (ledger, statuses, refund receipt, notice to the rider).
 * When the gateway answers 'pending' the trip shows refund_pending until the gateway webhook confirms it.
 * Refunds above the refund_step_up_cents setting need a fresh step-up code (x-fuo-step-up header).
 */
export async function refund(ctx: Ctx, admin: AuthUser, intentId: string, cents: number, reason: string, stepUpToken?: string | string[]) {
  const pi = await one(ctx.db, 'SELECT p.* FROM payment_intents p WHERE p.id = $1', [intentId]);
  if (!pi) throw notFound('Payment');
  if (!['succeeded', 'partially_refunded', 'refund_pending'].includes(pi.status)) throw badRequest('not_refundable', 'Only successful payments can be refunded');
  const already = Number((await one(ctx.db, `SELECT coalesce(sum(amount_cents),0) AS s FROM refunds WHERE payment_intent_id = $1 AND status IN ('succeeded','pending')`, [intentId]))!.s);
  if (cents < 1 || already + cents > Number(pi.amount_cents)) throw badRequest('refund_too_large', `At most ${rands(Number(pi.amount_cents) - already)} can still be refunded`);
  const limit = Number(await getSetting(ctx.db, 'refund_step_up_cents', 100000));
  const stepUp = cents > limit;
  if (stepUp) await requireStepUp(ctx, admin, 'refund', stepUpToken);
  const rf = await one(ctx.db, `INSERT INTO refunds (payment_intent_id, amount_cents, reason, status, created_by, step_up) VALUES ($1,$2,$3,'pending',$4,$5) RETURNING id`,
    [intentId, cents, reason, admin.id, stepUp]);
  await audit(ctx.db, admin, 'payment.refund_requested', 'payment_intent', intentId, { cents, reason, refundId: rf!.id, stepUp });
  if (['wallet', 'corporate', 'cash'].includes(pi.gateway)) return finishRefund(ctx, rf!.id, null);
  let r: { status: 'succeeded' | 'pending' | 'failed'; refundRef: string };
  try {
    r = await ctx.gateway.refund(pi.gateway_ref, cents, `refund:${rf!.id}`);
  } catch (e) {
    ctx.log.error({ err: (e as Error).message, refundId: rf!.id }, 'gateway refund call failed');
    r = { status: 'pending', refundRef: '' };   // unknown outcome: keep it pending; the webhook or an admin settles it
  }
  if (r.status === 'succeeded') return finishRefund(ctx, rf!.id, r.refundRef);
  if (r.status === 'failed') {
    await ctx.db.query(`UPDATE refunds SET status = 'failed', gateway_ref = $2 WHERE id = $1`, [rf!.id, r.refundRef || null]);
    return { status: 'failed', refundId: rf!.id };
  }
  await tx(ctx.db, async (c) => {
    await c.query('UPDATE refunds SET gateway_ref = $2 WHERE id = $1', [rf!.id, r.refundRef || null]);
    await c.query(`UPDATE payment_intents SET status = 'refund_pending' WHERE id = $1`, [intentId]);
    if (pi.trip_id) await setStatus(c, pi.trip_id, 'refund_pending', 'admin', { refundId: rf!.id, cents }, pi.hold_id, cents);
  });
  return { status: 'refund_pending', refundId: rf!.id };
}

/** Book a refund the gateway confirmed (or one from the wallet / a corporate invoice / cash). Safe to call twice. */
export async function finishRefund(ctx: Ctx, refundId: string, gatewayRef: string | null) {
  return tx(ctx.db, async (c) => {
    const rf = await one(c, 'SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refundId]);
    if (!rf) throw notFound('Refund');
    const pi = await one(c, `SELECT p.*, t.driver_id, t.org_id, t.fare_cents, t.platform_fee_bps FROM payment_intents p LEFT JOIN trips t ON t.id = p.trip_id WHERE p.id = $1`, [rf.payment_intent_id]);
    if (rf.status === 'succeeded') return { status: 'succeeded', refundId, duplicate: true };
    const cents = Number(rf.amount_cents), total = Number(pi.amount_cents);
    const fare = Number(pi.fare_cents ?? 0);
    const platformPart = pi.driver_id && fare > 0 && pi.purpose === 'trip' ? Math.min(cents, Math.round((cents * splitFare(fare, pi.platform_fee_bps).platformFee) / total)) : cents;
    const driverPart = pi.driver_id ? cents - platformPart : 0;
    const src = pi.gateway === 'wallet' || pi.gateway === 'cash' ? `rider_wallet:${pi.user_id}` : pi.gateway === 'corporate' ? `corporate_receivable:${pi.org_id}` : 'gateway_clearing';
    const j = await post(c, { kind: 'refund', refType: 'refund', refId: refundId, memo: rf.reason, idempotencyKey: `refund:${refundId}`, lines: [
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
      const rc = await issueReceipt(c, pi.trip_id, 'refund', refundId);
      const toCard = src === 'gateway_clearing';
      await notify(c, pi.user_id, { title: 'Refund processed', template: 'payment.refunded', data: { tripId: pi.trip_id, refundId, receipt: rc?.number },
        body: `We have refunded ${rands(cents)} ${toCard ? 'to your payment method' : pi.gateway === 'corporate' ? 'to your company account' : 'to your FUO Wallet'}. Your refund receipt is ready.${toCard ? ' ' + MSG.bankTimes : ''}` });
    }
    await audit(c, 'system', 'payment.refunded', 'payment_intent', pi.id, { cents, refundId, platformPart, driverPart });
    return { status: 'succeeded', refundId, platformPartCents: platformPart, driverPartCents: driverPart };
  });
}

/** Weekly payout run: every driver owed at least the minimum gets a payout row (bank transfer is outstanding work). */
export async function createPayouts(ctx: Ctx, admin: AuthUser, minCents = 10000, stepUpToken?: string | string[]) {
  // Only AVAILABLE earnings are paid: past the clearing period and not already in a payout.
  const drivers = await many(ctx.db, `SELECT DISTINCT a.owner_id FROM ledger_accounts a WHERE a.code LIKE 'driver_payable:%' AND a.owner_id IS NOT NULL`);
  const due: { owner_id: string; cents: number }[] = [];
  for (const d of drivers) {
    if (await one(ctx.db, `SELECT 1 FROM payouts WHERE driver_id = $1 AND status IN ('pending','processing')`, [d.owner_id])) continue;
    const a = await availableCents(ctx.db, d.owner_id);
    if (a.available >= minCents) due.push({ owner_id: d.owner_id, cents: a.available });
  }
  const total = due.reduce((s, d) => s + d.cents, 0);
  if (total > Number(await getSetting(ctx.db, 'payout_step_up_cents', 500000))) await requireStepUp(ctx, admin, 'payout', stepUpToken);
  return tx(ctx.db, async (c) => {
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
 * Charge a rider a small amount that goes 100% to a driver (e.g. delivering a lost item).
 * Card first, wallet if there is no card. Safe to retry with the same key.
 */
/** Charge the rider an amount owed to a driver (lost-item delivery, late cancellation, no-show). FUO keeps platformFeeBps of it. */
export async function chargeRiderForDriver(ctx: Ctx, riderId: string, driverId: string, cents: number, key: string, reference: string, kind: string, platformFeeBps = 0) {
  const ex = await one(ctx.db, `SELECT 1 FROM ledger_journals WHERE idempotency_key = $1`, [key]);
  if (ex) return { status: 'succeeded', duplicate: true };
  const pm = await defaultMethod(ctx.db, riderId);
  let fee = 0, source = 'wallet';
  if (pm?.kind === 'card') {
    const r = await ctx.gateway.charge({ amountCents: cents, token: pm.token, reference, idempotencyKey: key });
    if (r.status !== 'succeeded') throw badRequest('payment_failed', r.failureReason ?? 'Card declined');
    fee = r.feeCents; source = 'card';
  } else if ((await walletBalance(ctx.db, riderId)) < cents) throw badRequest('insufficient_wallet_balance', 'Add a card or top up your wallet');
  await tx(ctx.db, (c) => post(c, { kind, refType: 'user', refId: riderId, idempotencyKey: key, lines: [
    { account: source === 'card' ? 'gateway_clearing' : `rider_wallet:${riderId}`, cents },
    { account: `driver_payable:${driverId}`, cents: -(cents - Math.round((cents * platformFeeBps) / 10000)) },
    ...(platformFeeBps ? [{ account: 'platform_revenue', cents: -Math.round((cents * platformFeeBps) / 10000) }] : []),
    ...(fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : []),
  ] }));
  return { status: 'succeeded', source };
}
