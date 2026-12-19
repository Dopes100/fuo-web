/**
 * Split fares. The booker chooses up to 4 people by phone number. When the trip is charged:
 *   - the booker pays their share at once (card or wallet);
 *   - the other shares are booked to `split_receivable:<trip>` and each person gets an SMS and,
 *     if they use FUO, a request in the app;
 *   - each person pays their share with their own card, or declines;
 *   - a declined share, or one unpaid after `split_pay_window_hours` (24 h), is charged to the booker.
 * The driver is credited the full amount when the trip completes, whatever happens to the shares.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { allocate, rands } from '../../lib/money.js';
import { post, owed, lockWallet } from './ledger.js';
import { defaultMethod, walletBalance, attemptState, claimAttempt, sendIntent, unconfirmed, inProgress, cardOf } from './service.js';
import { smsTo, notify } from '../../lib/notify.js';
import { getSetting } from '../../lib/settings.js';
import { audit } from '../../lib/audit.js';

export const receivable = (tripId: string) => `split_receivable:${tripId}`;

/** Called by chargeTrip: fixes each person's exact share of the final amount. Returns the booker's share. */
export async function finaliseShares(c: any, trip: any, amount: number): Promise<number | null> {
  const rows = await many(c, 'SELECT * FROM fare_splits WHERE trip_id = $1 ORDER BY (payer_id = $2) DESC, id', [trip.id, trip.rider_id]);
  if (rows.length < 2) return null;
  const shares = allocate(amount, rows.length);
  for (const [i, r] of rows.entries()) {
    await c.query('UPDATE fare_splits SET share_cents = $2, requested_at = CASE WHEN status = $3 THEN now() ELSE requested_at END WHERE id = $1', [r.id, shares[i], 'pending']);
  }
  return shares[0];
}

/** At booking: invite each person to accept and authorise their own share (nobody is charged without doing so). */
export async function inviteSplits(ctx: Ctx, tripId: string) {
  const t = await one(ctx.db, 'SELECT t.ref, u.full_name FROM trips t JOIN users u ON u.id = t.rider_id WHERE t.id = $1', [tripId]);
  const rows = await many(ctx.db, `SELECT s.*, u.id AS uid FROM fare_splits s LEFT JOIN users u ON u.phone = s.payer_phone AND u.deleted_at IS NULL
    WHERE s.trip_id = $1 AND s.status = 'pending' AND s.invited_at IS NULL`, [tripId]);
  for (const r of rows) {
    const msg = `${(t!.full_name || 'A friend').split(' ')[0]} wants to split FUO trip ${t!.ref} with you. Your share is about ${rands(Number(r.share_cents))}. Accept and authorise it in the FUO app before the trip ends, or ${(t!.full_name || 'they').split(' ')[0]} pays it. Nothing is charged unless you accept.`;
    if (r.uid) await notify(ctx.db, r.uid, { template: 'split_invite', title: 'Split fare invitation', body: msg, data: { splitId: r.id }, sms: 'always' });
    else await smsTo(ctx.db, r.payer_phone, 'split_invite', `FUO: ${msg} Get the app: fuo.africa`);
    await ctx.db.query('UPDATE fare_splits SET invited_at = now() WHERE id = $1', [r.id]);
  }
}

/** After the trip is charged: tell everyone who owes a share. */
export async function sendRequests(ctx: Ctx, tripId: string) {
  const t = await one(ctx.db, 'SELECT t.ref, u.full_name FROM trips t JOIN users u ON u.id = t.rider_id WHERE t.id = $1', [tripId]);
  const rows = await many(ctx.db, `SELECT s.*, u.id AS uid FROM fare_splits s LEFT JOIN users u ON u.phone = s.payer_phone AND u.deleted_at IS NULL
    WHERE s.trip_id = $1 AND s.status = 'pending'`, [tripId]);
  const hours = await getSetting<number>(ctx.db, 'split_pay_window_hours', 24);
  for (const r of rows) {
    const msg = `${(t!.full_name || 'A friend').split(' ')[0]} split FUO trip ${t!.ref} with you. Your share is ${rands(Number(r.share_cents))}. Pay in the FUO app within ${hours} hours, or it goes back to them.`;
    if (r.uid) await notify(ctx.db, r.uid, { template: 'split_request', title: 'Split fare request', body: msg, data: { splitId: r.id }, sms: 'always' });
    else await smsTo(ctx.db, r.payer_phone, 'split_request', `FUO: ${msg} Get the app: fuo.africa`);
  }
}

async function phoneOf(ctx: Ctx, userId: string) { return (await one(ctx.db, 'SELECT phone FROM users WHERE id = $1', [userId]))?.phone; }

export async function mySplits(ctx: Ctx, user: AuthUser) {
  const requests = await many(ctx.db, `SELECT s.id, s.share_cents, s.status, s.requested_at, t.ref, t.pickup_address, t.dropoff_address, u.full_name AS booker
    FROM fare_splits s JOIN trips t ON t.id = s.trip_id JOIN users u ON u.id = t.rider_id
    WHERE s.payer_phone = $1 AND s.payer_id IS DISTINCT FROM t.rider_id ORDER BY s.requested_at DESC NULLS LAST LIMIT 30`, [await phoneOf(ctx, user.id)]);
  const sent = await many(ctx.db, `SELECT s.id, s.trip_id, t.ref, s.payer_phone, s.share_cents, s.status, s.requested_at, s.responded_at
    FROM fare_splits s JOIN trips t ON t.id = s.trip_id WHERE t.rider_id = $1 AND s.payer_id IS DISTINCT FROM $1 ORDER BY t.requested_at DESC LIMIT 60`, [user.id]);
  return { requests, sent };
}

type Collected = { ok: true } | { ok: false; reason: 'declined' | 'no_payment_method' | 'in_progress' | 'closed' };

/**
 * Collect one share from `payerId` (their card, else wallet). Moves it out of the trip's split receivable.
 * The share is locked while the attempt is written down, before the bank is called: a double tap, or the friend paying
 * while the booker is charged, takes the share once. Attempts are numbered (split:<id>, split:<id>:2, ...), so the bank
 * never answers one with someone else's decline, and only the person who started an attempt sends it again.
 */
async function collect(ctx: Ctx, split: any, payerId: string, newStatus: 'paid' | 'booker_charged'): Promise<Collected> {
  const base = `split:${split.id}`;
  const pm = await defaultMethod(ctx.db, payerId);
  const may = newStatus === 'paid' ? ['pending'] : ['pending', 'declined', 'failed'];
  const claim = await tx(ctx.db, async (c): Promise<Collected | { intent: any }> => {
    const cur = await one(c, 'SELECT * FROM fare_splits WHERE id = $1 FOR UPDATE', [split.id]);
    if (!may.includes(cur.status)) return { ok: false, reason: 'closed' };
    const cents = Number(cur.share_cents);
    if (pm?.kind === 'card') {
      const a = await claimAttempt(c, base, { userId: payerId, tripId: split.trip_id, pmId: pm.id, purpose: 'trip', gateway: ctx.gateway.name, cents }, (o) => o.user_id === payerId);
      if (a.done) return { ok: false, reason: 'closed' };
      if (!a.intent) return { ok: false, reason: 'in_progress' };
      return { intent: a.intent };
    }
    const s = await attemptState(c, base);
    if (s.done) return { ok: false, reason: 'closed' };
    if (s.open) return { ok: false, reason: 'in_progress' };
    // FUO Wallet: no network call, so the whole payment is this one transaction.
    await lockWallet(c, payerId);
    if ((await walletBalance(c, payerId)) < cents) return { ok: false, reason: 'no_payment_method' };
    const pi = await one(c, `INSERT INTO payment_intents (trip_id, user_id, purpose, gateway, amount_cents, status, idempotency_key)
      VALUES ($1,$2,'trip','wallet',$3,'succeeded',$4) RETURNING *`, [split.trip_id, payerId, cents, s.nextKey]);
    await bookSplit(c, cur, pi, 0, newStatus);
    return { ok: true };
  });
  if (!('intent' in claim)) return claim;
  const pi = claim.intent;
  const card = pi.payment_method_id === pm?.id ? pm : (await cardOf(ctx.db, pi)) ?? pm;
  const r = await sendIntent(ctx, pi, card.token, `split-${split.id.slice(0, 8)}`);
  if (!r) throw unconfirmed();
  return tx(ctx.db, async (c): Promise<Collected> => {
    const cur = await one(c, 'SELECT * FROM fare_splits WHERE id = $1 FOR UPDATE', [split.id]);   // same lock order as above
    const p = await one(c, 'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [pi.id]);
    if (p.status !== 'pending') return p.status === 'failed' ? { ok: false, reason: 'declined' } : { ok: true };
    if (r.status !== 'succeeded') {
      await c.query(`UPDATE payment_intents SET status = 'failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [p.id, r.gatewayRef, r.failureReason ?? 'declined']);
      return { ok: false, reason: 'declined' };
    }
    await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3 WHERE id = $1`, [p.id, r.gatewayRef, r.feeCents]);
    await bookSplit(c, cur, p, r.feeCents, newStatus);
    return { ok: true };
  });
}

/** Book a collected share. Runs inside the payment's transaction. */
async function bookSplit(c: any, split: any, pi: any, fee: number, newStatus: 'paid' | 'booker_charged') {
  const cents = Number(pi.amount_cents), payerId = pi.user_id;
  const src = pi.gateway === 'wallet' ? `rider_wallet:${payerId}` : 'gateway_clearing';
  const gatewayFee = fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : [];
  // Cannot normally happen (one attempt at a time, under the share's lock): the share was settled another way while the
  // bank answered. The money goes into the payer's FUO Wallet, never lost, and staff are told.
  if (!['pending', 'declined', 'failed'].includes(split.status)) {
    await post(c, { kind: 'split_overpaid', refType: 'fare_split', refId: split.id, idempotencyKey: pi.idempotency_key, lines: [
      { account: src, cents }, { account: `rider_wallet:${payerId}`, cents: -cents }, ...gatewayFee] });
    await audit(c, 'system', 'split.overpaid', 'fare_split', split.id, { cents, intentId: pi.id, splitStatus: split.status });
    return;
  }
  await post(c, { kind: 'split_payment', refType: 'fare_split', refId: split.id, idempotencyKey: pi.idempotency_key, lines: [
    { account: src, cents }, { account: receivable(split.trip_id), cents: -cents }, ...gatewayFee] });
  await c.query('UPDATE fare_splits SET status = $2, payer_id = coalesce(payer_id, $3), responded_at = now(), payment_intent_id = $4 WHERE id = $1', [split.id, newStatus, payerId, pi.id]);
}

async function loadMine(ctx: Ctx, user: AuthUser, id: string) {
  const s = await one(ctx.db, 'SELECT s.*, t.rider_id FROM fare_splits s JOIN trips t ON t.id = s.trip_id WHERE s.id = $1', [id]);
  if (!s) throw notFound('Split');
  if (s.payer_phone !== (await phoneOf(ctx, user.id))) throw forbidden();
  if (s.status !== 'pending') throw conflict('split_closed', 'This share is already settled');
  if (!s.requested_at) throw badRequest('not_yet', 'You can pay once the trip has finished');
  return s;
}

export async function payShare(ctx: Ctx, user: AuthUser, id: string) {
  const s = await loadMine(ctx, user, id);
  const r = await collect(ctx, s, user.id, 'paid');
  if (!r.ok && r.reason === 'in_progress') throw inProgress();
  if (!r.ok && r.reason === 'closed') throw conflict('split_closed', 'This share is already settled');
  if (!r.ok) throw badRequest('payment_failed', r.reason === 'no_payment_method' ? 'Add a card or top up your wallet first' : 'Your card was declined');
  await notify(ctx.db, s.rider_id, { template: 'split_paid', title: 'Split fare paid', body: `A friend paid their ${rands(Number(s.share_cents))} share.`, sms: 'never' });
  return { status: 'paid', shareCents: Number(s.share_cents) };
}

export async function declineShare(ctx: Ctx, user: AuthUser, id: string) {
  // Trips with a payment hold: a share can be declined (or an accepted one withdrawn) until the trip ends.
  // The booker's own hold already covers the whole fare, so nothing is charged now; any hold on the friend's card is released.
  const pre = await one(ctx.db, `SELECT s.*, t.rider_id, t.status AS trip_status, t.hold_cents FROM fare_splits s JOIN trips t ON t.id = s.trip_id WHERE s.id = $1`, [id]);
  if (!pre) throw notFound('Split');
  if (pre.payer_phone !== (await phoneOf(ctx, user.id))) throw forbidden();
  if (pre.hold_cents && !pre.requested_at) {
    if (!['pending', 'accepted'].includes(pre.status) || ['completed', 'cancelled', 'no_driver'].includes(pre.trip_status)) throw conflict('split_closed', 'This share is already settled');
    const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE split_id = $1 AND status IN ('authorised','requires_action','awaiting_authorisation')`, [id]);
    if (h) {
      if (h.gateway_ref) await ctx.gateway.release(h.gateway_ref, `release:${h.id}`);
      await ctx.db.query(`UPDATE payment_holds SET status = 'authorisation_released', released_cents = amount_cents WHERE id = $1`, [h.id]);
      await ctx.db.query('INSERT INTO payment_events (trip_id, hold_id, status, cents, source, data) VALUES ($1,$2,$3,$4,$5,$6)', [pre.trip_id, h.id, 'authorisation_released', h.amount_cents, 'system', { split: id, declined: true }]);
    }
    await ctx.db.query(`UPDATE fare_splits SET status = 'declined', payer_id = $2, responded_at = now() WHERE id = $1`, [id, user.id]);
    await notify(ctx.db, pre.rider_id, { template: 'split_declined', title: 'Split fare', body: `A friend declined their ${rands(Number(pre.share_cents))} share. It stays on your payment method; you are charged only the final fare.`, sms: 'never' });
    return { status: 'declined', ...(h ? { note: 'The hold on your card has been released. ' + 'Your bank may take additional time to update your available balance.' } : {}) };
  }
  const s = await loadMine(ctx, user, id);
  // Not while this share is being paid (that payment decides it), and only once.
  await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT status FROM fare_splits WHERE id = $1 FOR UPDATE', [id]);
    if (cur.status !== 'pending') throw conflict('split_closed', 'This share is already settled');
    if ((await attemptState(c, `split:${id}`)).open) throw inProgress();
    await c.query(`UPDATE fare_splits SET status = 'declined', payer_id = $2, responded_at = now() WHERE id = $1`, [id, user.id]);
  });
  await chargeBooker(ctx, { ...s, status: 'declined' });
  return { status: 'declined' };
}

async function chargeBooker(ctx: Ctx, s: any) {
  // No answer from the bank: the attempt stays written down, and the job below sends it again (same key, so once).
  const r = await collect(ctx, s, s.rider_id, 'booker_charged')
    .catch((e): Collected => { if (e instanceof AppError && e.code === 'payment_unconfirmed') return { ok: false, reason: 'in_progress' }; throw e; });
  if (r.ok) {
    await notify(ctx.db, s.rider_id, { template: 'split_booker', title: 'Split fare', body: `A share of ${rands(Number(s.share_cents))} was not paid, so it was charged to you.` });
  } else if (r.reason === 'in_progress' || r.reason === 'closed') {
    // Someone is paying this share right now, or it was paid: nothing to charge.
  } else {
    await ctx.db.query(`UPDATE fare_splits SET status = 'failed', responded_at = now() WHERE id = $1`, [s.id]);
    await audit(ctx.db, 'system', 'split.uncollectable', 'fare_split', s.id, { reason: r.reason, cents: Number(s.share_cents) });
  }
  return r;
}

/**
 * Background job: shares unpaid after the window are charged to the booker. So are shares declined after the trip whose
 * charge to the booker got no answer from the bank (declined before the trip, a share has no request time: nothing to charge).
 */
export async function expireSplits(ctx: Ctx) {
  const hours = await getSetting<number>(ctx.db, 'split_pay_window_hours', 24);
  const due = await many(ctx.db, `SELECT s.*, t.rider_id FROM fare_splits s JOIN trips t ON t.id = s.trip_id
    WHERE (s.status = 'pending' AND s.requested_at < $1::timestamptz - $2 * interval '1 hour')
       OR (s.status = 'declined' AND s.requested_at IS NOT NULL AND s.responded_at < $1::timestamptz - interval '10 minutes')
    ORDER BY s.requested_at DESC LIMIT 100`, [ctx.now(), hours]);   // newest first: a share someone is still paying never holds up the rest
  for (const s of due) await chargeBooker(ctx, s);
  return due.length;
}

export const outstanding = (ctx: Ctx, tripId: string) => owed(ctx.db, receivable(tripId)).then((v) => -v);
