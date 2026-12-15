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
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { allocate, rands } from '../../lib/money.js';
import { post, owed } from './ledger.js';
import { defaultMethod, walletBalance } from './service.js';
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

/** Collect one share from `payerId` (their card, else wallet). Moves it out of the trip's split receivable. */
async function collect(ctx: Ctx, split: any, payerId: string, newStatus: 'paid' | 'booker_charged') {
  const key = `split:${split.id}:${payerId}`;   // per payer, so a gateway never replays someone else's decline
  const pm = await defaultMethod(ctx.db, payerId);
  const cents = Number(split.share_cents);
  let fee = 0, source = 'wallet', gatewayRef: string | null = null;
  if (pm?.kind === 'card') {
    const r = await ctx.gateway.charge({ amountCents: cents, token: pm.token, reference: `split-${split.id.slice(0, 8)}`, idempotencyKey: key });
    if (r.status !== 'succeeded') return { ok: false, reason: r.failureReason ?? 'card_declined' };
    fee = r.feeCents; source = 'card'; gatewayRef = r.gatewayRef;
  } else if ((await walletBalance(ctx.db, payerId)) < cents) return { ok: false, reason: 'no_payment_method' };
  await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT status FROM fare_splits WHERE id = $1 FOR UPDATE', [split.id]);
    if (!['pending', 'declined', 'failed'].includes(cur!.status)) return;
    const pi = await one(c, `INSERT INTO payment_intents (trip_id, user_id, payment_method_id, purpose, gateway, gateway_ref, amount_cents, gateway_fee_cents, status, idempotency_key)
      VALUES ($1,$2,$3,'trip',$4,$5,$6,$7,'succeeded',$8) ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now() RETURNING id`,
      [split.trip_id, payerId, pm?.id ?? null, source === 'card' ? ctx.gateway.name : 'wallet', gatewayRef, cents, fee, key]);
    await post(c, { kind: 'split_payment', refType: 'fare_split', refId: split.id, idempotencyKey: key, lines: [
      { account: source === 'card' ? 'gateway_clearing' : `rider_wallet:${payerId}`, cents },
      { account: receivable(split.trip_id), cents: -cents },
      ...(fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : []),
    ] });
    await c.query('UPDATE fare_splits SET status = $2, payer_id = coalesce(payer_id, $3), responded_at = now(), payment_intent_id = $4 WHERE id = $1', [split.id, newStatus, payerId, pi!.id]);
  });
  return { ok: true };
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
  await ctx.db.query(`UPDATE fare_splits SET status = 'declined', payer_id = $2, responded_at = now() WHERE id = $1`, [id, user.id]);
  await chargeBooker(ctx, { ...s, status: 'declined' });
  return { status: 'declined' };
}

async function chargeBooker(ctx: Ctx, s: any) {
  const r = await collect(ctx, s, s.rider_id, 'booker_charged');
  if (r.ok) {
    await notify(ctx.db, s.rider_id, { template: 'split_booker', title: 'Split fare', body: `A share of ${rands(Number(s.share_cents))} was not paid, so it was charged to you.` });
  } else {
    await ctx.db.query(`UPDATE fare_splits SET status = 'failed', responded_at = now() WHERE id = $1`, [s.id]);
    await audit(ctx.db, 'system', 'split.uncollectable', 'fare_split', s.id, { reason: r.reason, cents: Number(s.share_cents) });
  }
  return r;
}

/** Background job: shares unpaid after the window are charged to the booker. */
export async function expireSplits(ctx: Ctx) {
  const hours = await getSetting<number>(ctx.db, 'split_pay_window_hours', 24);
  const due = await many(ctx.db, `SELECT s.*, t.rider_id FROM fare_splits s JOIN trips t ON t.id = s.trip_id
    WHERE s.status = 'pending' AND s.requested_at < $1::timestamptz - $2 * interval '1 hour' LIMIT 100`, [ctx.now(), hours]);
  for (const s of due) await chargeBooker(ctx, s);
  return due.length;
}

export const outstanding = (ctx: Ctx, tripId: string) => owed(ctx.db, receivable(tripId)).then((v) => -v);
