/**
 * Driver earnings, in the stages a driver sees them:
 *
 *   pending      trip finished, the rider's payment is not captured yet (estimate; nothing booked to the driver)
 *   confirmed    booked to the driver in the ledger, still inside the clearing period (earnings_clear_hours)
 *   available    confirmed earnings past the clearing period, not yet in a payout  -> this is what a payout pays
 *   processing   in a payout that the bank has not confirmed yet
 *   completed    paid out (bank confirmed)
 *   adjustments  refunds shared with the driver, chargebacks, manual bonuses or corrections - each with a reason
 *
 * The ledger (driver_payable:<driver>) stays the single source of truth; these stages are views over it.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { getSetting } from '../../lib/settings.js';
import { splitFare } from '../../lib/money.js';
import { audit } from '../../lib/audit.js';
import { notify } from '../../lib/notify.js';
import { requireStepUp, stepUpForTotal } from '../../lib/stepup.js';
import { post, owed } from './ledger.js';

const ADJUSTMENT_KINDS = ['refund', 'chargeback', 'driver_adjustment', 'getaway_allowance_reversal'];

/** Driver credits still inside the clearing period (not yet payable). */
async function clearingCents(q: Q, driverId: string, hours: number) {
  if (hours <= 0) return 0;
  const r = await one(q, `SELECT coalesce(-sum(e.amount_cents),0)::bigint AS c FROM ledger_entries e
      JOIN ledger_accounts a ON a.id = e.account_id JOIN ledger_journals j ON j.id = e.journal_id
    WHERE a.code = $1 AND e.amount_cents < 0 AND j.kind NOT IN ('payout') AND e.created_at > now() - $2 * interval '1 hour'`, [`driver_payable:${driverId}`, hours]);
  return Number(r!.c);
}

export async function availableCents(q: Q, driverId: string) {
  const hours = Number(await getSetting(q, 'earnings_clear_hours', 48));
  const total = await owed(q, `driver_payable:${driverId}`);
  const processing = Number((await one(q, `SELECT coalesce(sum(amount_cents),0)::bigint AS c FROM payouts WHERE driver_id = $1 AND status IN ('pending','processing')`, [driverId]))!.c);
  // Refunds or corrections after a credit reduce what is still clearing first.
  const clearing = Math.max(0, Math.min(await clearingCents(q, driverId, hours), total - processing));
  return { total, processing, clearing, available: Math.max(0, total - processing - clearing), hours };
}

export async function driverEarnings(ctx: Ctx, user: AuthUser) {
  const id = user.id;
  const a = await availableCents(ctx.db, id);
  // Pending: completed trips whose capture is still being retried or that are waiting on the rider.
  const pendingTrips = await many(ctx.db, `SELECT id, ref, fare_cents, waiting_fee_cents, tip_cents, toll_cents, platform_fee_bps, final_cents, completed_at, payment_status
    FROM trips WHERE driver_id = $1 AND status = 'completed' AND payment_status IN ('capture_pending','authorised','awaiting_authorisation')
    ORDER BY completed_at DESC LIMIT 50`, [id]);
  const pending = pendingTrips.map((t) => ({
    tripId: t.id, ref: t.ref, completedAt: t.completed_at, status: t.payment_status,
    estimateCents: splitFare(Number(t.fare_cents), Number(t.platform_fee_bps), Number(t.waiting_fee_cents) + Number(t.tip_cents) + Number(t.toll_cents ?? 0)).driverTotal,
  }));
  const payouts = await many(ctx.db, `SELECT id, amount_cents, status, batch_ref, failure_reason, created_at, paid_at FROM payouts WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]);
  const completed = Number((await one(ctx.db, `SELECT coalesce(sum(amount_cents),0)::bigint AS c FROM payouts WHERE driver_id = $1 AND status = 'paid'`, [id]))!.c);
  const adjustments = await many(ctx.db, `SELECT j.kind, j.memo, j.ref_type, j.ref_id, -e.amount_cents AS cents, e.created_at FROM ledger_entries e
      JOIN ledger_accounts a ON a.id = e.account_id JOIN ledger_journals j ON j.id = e.journal_id
    WHERE a.code = $1 AND j.kind = ANY($2) ORDER BY e.created_at DESC LIMIT 30`, [`driver_payable:${id}`, ADJUSTMENT_KINDS]);
  const bank = await one(ctx.db, 'SELECT verified FROM driver_bank_accounts WHERE driver_id = $1', [id]);
  const prof = await one(ctx.db, 'SELECT approval_status FROM driver_profiles WHERE user_id = $1', [id]);
  return {
    stages: {
      pendingCents: pending.reduce((s, p) => s + p.estimateCents, 0),
      confirmedCents: a.clearing,
      availableCents: a.available,
      processingCents: a.processing,
      completedCents: completed,
      adjustmentsCents: adjustments.reduce((s, x) => s + Number(x.cents), 0),
    },
    clearingHours: a.hours,
    pending, payouts, adjustments: adjustments.map((x) => ({ ...x, cents: Number(x.cents) })),
    payoutReady: { bankOnFile: !!bank, bankVerified: !!bank?.verified, driverApproved: prof?.approval_status === 'approved' },
    note: `Earnings become available ${a.hours} hours after the rider's payment is confirmed. FUO keeps its commission only; tips, waiting fees and tolls go to you in full.`,
  };
}

/** Why a driver cannot be paid out right now, or null. */
export async function payoutBlock(q: Q, driverId: string): Promise<string | null> {
  const prof = await one(q, 'SELECT approval_status FROM driver_profiles WHERE user_id = $1', [driverId]);
  if (prof && prof.approval_status !== 'approved') return 'driver_not_approved';
  const bank = await one(q, 'SELECT verified FROM driver_bank_accounts WHERE driver_id = $1', [driverId]);
  if (!bank) return 'no_bank_details';
  if (!bank.verified) return 'bank_not_verified';
  return null;
}

/** Admin confirmed the bank account belongs to the driver (bank account verification / proof of account). */
export async function verifyBank(ctx: Ctx, admin: AuthUser, driverId: string, verifyRef: string, stepUpToken?: string | string[]) {
  await requireStepUp(ctx, admin, 'bank_account', stepUpToken);
  const r = await ctx.db.query(`UPDATE driver_bank_accounts SET verified = true, verified_at = now(), verify_ref = $2 WHERE driver_id = $1`, [driverId, verifyRef]);
  if (!r.rowCount) throw notFound('Bank account');
  await audit(ctx.db, admin, 'driver.bank_verified', 'user', driverId, { verifyRef });
  await notify(ctx.db, driverId, { template: 'bank_verified', title: 'Bank account verified', body: 'Your bank account is verified. Your earnings will be paid into it.', sms: 'never' });
  return { verified: true };
}

/** A manual bonus (+) or correction (-) on a driver's earnings, with a reason the driver sees. */
export async function adjustDriver(ctx: Ctx, admin: AuthUser, driverId: string, cents: number, reason: string, stepUpToken?: string | string[]) {
  if (!cents) throw badRequest('zero', 'Enter an amount');
  const limit = Number(await getSetting(ctx.db, 'payout_step_up_cents', 500000));
  if (!(await one(ctx.db, 'SELECT 1 FROM driver_profiles WHERE user_id = $1', [driverId]))) throw notFound('Driver');
  return tx(ctx.db, async (c) => {
    // The limit counts this admin's adjustments of the last 24 hours, so a large bonus cannot be sent in slices.
    const stepUp = await stepUpForTotal(ctx, c, admin, { action: 'payout', kind: 'driver.adjustment', cents, limit, token: stepUpToken });
    const j = await post(c, { kind: 'driver_adjustment', refType: 'user', refId: driverId, memo: reason, lines: [
      { account: `driver_payable:${driverId}`, cents: -cents }, { account: 'driver_adjustments', cents },
    ] });
    await audit(c, admin, 'driver.adjustment', 'user', driverId, { cents, reason, journalId: j.journalId, stepUp });
    await notify(c, driverId, { template: 'earnings_adjusted', title: cents > 0 ? 'Earnings added' : 'Earnings corrected',
      body: `${cents > 0 ? 'Added' : 'Deducted'} R${(Math.abs(cents) / 100).toFixed(2)}: ${reason}`, sms: 'never' });
    return { journalId: j.journalId, cents };
  });
}
